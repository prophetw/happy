import { db } from "@/storage/db";
import { log } from "@/utils/log";
import { sessionCacheCounter, databaseUpdatesSkippedCounter } from "@/app/monitoring/metrics2";

interface SessionCacheEntry {
    validUntil: number;
    lastUpdateSent: number;
    lastSeenAt: number;
    pendingUpdate: number | null;
    userId: string;
    active: boolean;
}

interface MachineCacheEntry {
    validUntil: number;
    lastUpdateSent: number;
    lastSeenAt: number;
    pendingUpdate: number | null;
    userId: string;
    active: boolean;
}

type SessionPresenceFence = { expiresAt: number } & (
    | { state: 'stopped'; wakeable: boolean; metadataVersion?: number }
    | { state: 'awake'; metadataVersion: number }
);

class ActivityCache {
    private sessionCache = new Map<string, SessionCacheEntry>();
    private machineCache = new Map<string, MachineCacheEntry>();
    // Suppress stopped heartbeats and remember recent wakes until delayed exits expire.
    private sessionPresenceFences = new Map<string, SessionPresenceFence>();
    private batchTimer: ReturnType<typeof setInterval> | null = null;
    
    // Cache TTL (30 seconds)
    private readonly CACHE_TTL = 30 * 1000;
    
    // Only update DB if time difference is significant (30 seconds)
    private readonly UPDATE_THRESHOLD = 30 * 1000;
    
    // Batch update interval (5 seconds)
    private readonly BATCH_INTERVAL = 5 * 1000;

    // How long heartbeats are ignored after a session is stopped (60 seconds).
    // Longer than CACHE_TTL + BATCH_INTERVAL so that every in-flight heartbeat and
    // every pending flush from before the stop is gone by the time it expires.
    private readonly STOPPED_TTL = 60 * 1000;

    constructor() {
        this.startBatchTimer();
    }

    private startBatchTimer(): void {
        if (this.batchTimer) {
            clearInterval(this.batchTimer);
        }
        
        this.batchTimer = setInterval(() => {
            this.flushPendingUpdates().catch(error => {
                log({ module: 'session-cache', level: 'error' }, `Error flushing updates: ${error}`);
            });
        }, this.BATCH_INTERVAL);
    }

    async isSessionValid(sessionId: string, userId: string): Promise<boolean> {
        const now = Date.now();

        // Session was just stopped, archived or deleted - ignore heartbeats for a while
        // instead of caching it again and letting a batch flush revive it
        if (this.isSessionStopped(sessionId, now)) {
            sessionCacheCounter.inc({ operation: 'session_validation', result: 'stopped' });
            return false;
        }

        const cached = this.sessionCache.get(sessionId);
        
        // Check cache first
        if (cached && cached.validUntil > now && cached.userId === userId) {
            sessionCacheCounter.inc({ operation: 'session_validation', result: 'hit' });
            return true;
        }
        
        sessionCacheCounter.inc({ operation: 'session_validation', result: 'miss' });
        
        // Cache miss - check database
        try {
            const session = await db.session.findUnique({
                where: { id: sessionId, accountId: userId }
            });
            
            if (session) {
                // Session could have been stopped while we were reading the database
                if (this.isSessionStopped(sessionId, Date.now())) {
                    sessionCacheCounter.inc({ operation: 'session_validation', result: 'stopped' });
                    return false;
                }

                // Cache the result
                const lastActiveMs = session.lastActiveAt.getTime();
                this.sessionCache.set(sessionId, {
                    validUntil: now + this.CACHE_TTL,
                    lastUpdateSent: lastActiveMs,
                    lastSeenAt: lastActiveMs,
                    pendingUpdate: null,
                    userId,
                    active: session.active ?? true
                });
                return true;
            }
            
            return false;
        } catch (error) {
            log({ module: 'session-cache', level: 'error' }, `Error validating session ${sessionId}: ${error}`);
            return false;
        }
    }

    async isMachineValid(machineId: string, userId: string): Promise<boolean> {
        const now = Date.now();
        const cached = this.machineCache.get(machineId);
        
        // Check cache first
        if (cached && cached.validUntil > now && cached.userId === userId) {
            sessionCacheCounter.inc({ operation: 'machine_validation', result: 'hit' });
            return true;
        }
        
        sessionCacheCounter.inc({ operation: 'machine_validation', result: 'miss' });
        
        // Cache miss - check database
        try {
            const machine = await db.machine.findUnique({
                where: {
                    accountId_id: {
                        accountId: userId,
                        id: machineId
                    }
                }
            });
            
            if (machine) {
                // Cache the result
                const lastActiveMs = machine.lastActiveAt?.getTime() || 0;
                this.machineCache.set(machineId, {
                    validUntil: now + this.CACHE_TTL,
                    lastUpdateSent: lastActiveMs,
                    lastSeenAt: lastActiveMs,
                    pendingUpdate: null,
                    userId,
                    active: machine.active
                });
                return true;
            }
            
            return false;
        } catch (error) {
            log({ module: 'session-cache', level: 'error' }, `Error validating machine ${machineId}: ${error}`);
            return false;
        }
    }

    queueSessionUpdate(sessionId: string, timestamp: number): boolean {
        // Heartbeat that was already in flight when the session was stopped
        if (this.isSessionStopped(sessionId, Date.now())) {
            databaseUpdatesSkippedCounter.inc({ type: 'session' });
            return false;
        }

        const cached = this.sessionCache.get(sessionId);
        if (!cached) {
            return false; // Should validate first
        }
        if (timestamp > cached.lastSeenAt) {
            cached.lastSeenAt = timestamp;
        }
        
        // Always persist a heartbeat that flips an inactive session online (e.g. reconnect
        // after timeout or disconnect grace), or when time difference exceeds threshold.
        const timeDiff = Math.abs(timestamp - cached.lastUpdateSent);
        if (!cached.active || timeDiff > this.UPDATE_THRESHOLD) {
            cached.pendingUpdate = timestamp;
            return true;
        }
        
        databaseUpdatesSkippedCounter.inc({ type: 'session' });
        return false; // No update needed
    }

    /**
     * Forget queued heartbeats and ignore new ones before a session is stopped,
     * archived, or deleted. Call this before the deactivating write: dropping the cache
     * entry alone leaves a window where a heartbeat re-validates the session, caches it
     * again and queues an update, and the next batch flush overwrites active=false with
     * stale activity (or updates an already deleted row). Suppression expires by itself
     * after STOPPED_TTL and is lifted early by resumeSessionUpdates.
     */
    clearSessionUpdates(sessionId: string, wakeable = false): void {
        const previous = this.sessionWakeFence(sessionId);
        this.sessionCache.delete(sessionId);
        this.sessionPresenceFences.set(sessionId, {
            state: 'stopped',
            expiresAt: Date.now() + this.STOPPED_TTL,
            wakeable: wakeable && !(previous?.state === 'stopped' && !previous.wakeable),
        });
    }

    sessionWakeFence(sessionId: string, now = Date.now()): SessionPresenceFence | undefined {
        const fence = this.sessionPresenceFences.get(sessionId);
        if (fence && fence.expiresAt <= now) {
            this.sessionPresenceFences.delete(sessionId);
            return undefined;
        }
        return fence;
    }

    resumeSessionWake(sessionId: string, expected: SessionPresenceFence | undefined, metadataVersion: number): boolean {
        const current = this.sessionWakeFence(sessionId);
        if (current?.state === 'awake' && current.metadataVersion > metadataVersion) return false;
        if (current?.state === 'stopped' && !current.wakeable) return false;
        // A valid exit may have committed while the wake transaction was in flight.
        if (current !== expected && !(current?.state === 'stopped'
            && current.metadataVersion !== undefined && current.metadataVersion < metadataVersion)) return false;
        this.sessionPresenceFences.set(sessionId, { state: 'awake', metadataVersion, expiresAt: Date.now() + this.STOPPED_TTL });
        return true;
    }

    stopSessionAfterSleep(sessionId: string, metadataVersion: number): boolean {
        const current = this.sessionWakeFence(sessionId);
        if (current?.state === 'awake' && current.metadataVersion >= metadataVersion) return false;
        if (current?.state === 'stopped' && (!current.wakeable || (current.metadataVersion ?? -1) > metadataVersion)) return false;
        this.sessionCache.delete(sessionId);
        this.sessionPresenceFences.set(sessionId, {
            state: 'stopped', wakeable: true, metadataVersion, expiresAt: Date.now() + this.STOPPED_TTL,
        });
        return true;
    }

    /**
     * Accept heartbeats again when the existing session is explicitly restarted.
     */
    resumeSessionUpdates(sessionId: string): void {
        this.sessionPresenceFences.delete(sessionId);
    }

    private isSessionStopped(sessionId: string, now: number): boolean {
        return this.sessionWakeFence(sessionId, now)?.state === 'stopped';
    }

    /**
     * Drop cached session activity without installing a stop fence (used by timeout /
     * disconnect-grace offline transitions so a reconnecting live session revives immediately).
     */
    clearSessionCache(sessionId: string): void {
        this.sessionCache.delete(sessionId);
    }

    getSessionLastSeen(sessionId: string): number | undefined {
        return this.sessionCache.get(sessionId)?.lastSeenAt;
    }

    clearMachineCache(machineId: string): void {
        this.machineCache.delete(machineId);
    }

    getMachineLastSeen(machineId: string): number | undefined {
        return this.machineCache.get(machineId)?.lastSeenAt;
    }

    queueMachineUpdate(machineId: string, timestamp: number): boolean {
        const cached = this.machineCache.get(machineId);
        if (!cached) {
            return false; // Should validate first
        }
        if (timestamp > cached.lastSeenAt) {
            cached.lastSeenAt = timestamp;
        }
        
        // Always persist a heartbeat that flips an inactive machine online.
        // New machines start inactive with lastActiveAt defaulting to "now", so
        // the timestamp threshold alone would skip the first onboarding ping.
        const timeDiff = Math.abs(timestamp - cached.lastUpdateSent);
        if (!cached.active || timeDiff > this.UPDATE_THRESHOLD) {
            cached.pendingUpdate = timestamp;
            return true;
        }
        
        databaseUpdatesSkippedCounter.inc({ type: 'machine' });
        return false; // No update needed
    }

    private async flushPendingUpdates(): Promise<void> {
        const sessionUpdates: { id: string, timestamp: number }[] = [];
        const machineUpdates: { id: string, timestamp: number, userId: string }[] = [];
        
        // Collect session updates
        for (const [sessionId, entry] of this.sessionCache.entries()) {
            if (entry.pendingUpdate) {
                sessionUpdates.push({ id: sessionId, timestamp: entry.pendingUpdate });
                entry.lastUpdateSent = entry.pendingUpdate;
                entry.active = true;
                entry.pendingUpdate = null;
            }
        }
        
        // Collect machine updates
        for (const [machineId, entry] of this.machineCache.entries()) {
            if (entry.pendingUpdate) {
                machineUpdates.push({ 
                    id: machineId, 
                    timestamp: entry.pendingUpdate, 
                    userId: entry.userId 
                });
                entry.lastUpdateSent = entry.pendingUpdate;
                entry.active = true;
                entry.pendingUpdate = null;
            }
        }
        
        // Batch update sessions
        if (sessionUpdates.length > 0) {
            try {
                await Promise.all(sessionUpdates.map(update =>
                    db.session.update({
                        where: { id: update.id },
                        data: { lastActiveAt: new Date(update.timestamp), active: true }
                    })
                ));
                
                log({ module: 'session-cache' }, `Flushed ${sessionUpdates.length} session updates`);
            } catch (error) {
                log({ module: 'session-cache', level: 'error' }, `Error updating sessions: ${error}`);
            }
        }
        
        // Batch update machines
        if (machineUpdates.length > 0) {
            try {
                await Promise.all(machineUpdates.map(update =>
                    db.machine.update({
                        where: {
                            accountId_id: {
                                accountId: update.userId,
                                id: update.id
                            }
                        },
                        data: { lastActiveAt: new Date(update.timestamp), active: true }
                    })
                ));
                
                log({ module: 'session-cache' }, `Flushed ${machineUpdates.length} machine updates`);
            } catch (error) {
                log({ module: 'session-cache', level: 'error' }, `Error updating machines: ${error}`);
            }
        }
    }

    // Cleanup old cache entries periodically
    cleanup(): void {
        const now = Date.now();
        
        for (const [sessionId, entry] of this.sessionCache.entries()) {
            if (entry.validUntil < now) {
                this.sessionCache.delete(sessionId);
            }
        }
        
        for (const [machineId, entry] of this.machineCache.entries()) {
            if (entry.validUntil < now) {
                this.machineCache.delete(machineId);
            }
        }

        for (const [sessionId, fence] of this.sessionPresenceFences.entries()) {
            if (fence.expiresAt <= now) {
                this.sessionPresenceFences.delete(sessionId);
            }
        }
    }

    shutdown(): void {
        if (this.batchTimer) {
            clearInterval(this.batchTimer);
            this.batchTimer = null;
        }
        
        // Flush any remaining updates
        this.flushPendingUpdates().catch(error => {
            log({ module: 'session-cache', level: 'error' }, `Error flushing final updates: ${error}`);
        });
    }
}

// Global instance
export const activityCache = new ActivityCache();

// Cleanup every 5 minutes
setInterval(() => {
    activityCache.cleanup();
}, 5 * 60 * 1000);

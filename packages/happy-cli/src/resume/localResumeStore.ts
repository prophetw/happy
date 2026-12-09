import axios, { AxiosError } from 'axios';

import { decodeBase64, decrypt } from '@/api/encryption';
import type { Metadata } from '@/api/types';
import { configuration } from '@/configuration';
import { readCodexSleepPage } from '@/daemon/codexSleep';
import { savedAgyEngine } from '@/agyStream/engine';
import { readCredentials, readPersistedSessions, type PersistedSession } from '@/persistence';

import {
    parseResumableMetadata,
    resolveSessionRecordByPrefix,
    type ReconnectableHappySession,
} from './resolveHappySession';

type PersistedSessionRecord = PersistedSession & {
    id: string;
};

export class LocalResumeSessionError extends Error {
    constructor(
        message: string,
        public readonly code: 'not_found' | 'ambiguous' | 'unavailable' | 'sleeping' | 'registry_unavailable' | 'codebuddy_configuration_unavailable',
    ) {
        super(message);
        this.name = 'LocalResumeSessionError';
    }
}

function needsFreshMetadata(metadata: Metadata): boolean {
    if (metadata.flavor === 'codex') {
        return !metadata.codexThreadId;
    }
    if (metadata.flavor === 'agy') {
        return savedAgyEngine(metadata) === 'acp' ? !metadata.agyAcpSessionId : !metadata.agyConversationId;
    }
    if (metadata.flavor === 'codebuddy') {
        return !metadata.codebuddySessionId;
    }
    if (metadata.flavor === 'claude' || !metadata.flavor) {
        return !metadata.claudeSessionId;
    }
    return false;
}

async function fetchServerMetadata(
    sessionId: string,
    encryptionKey: Uint8Array,
    encryptionVariant: 'legacy' | 'dataKey',
): Promise<Metadata | null> {
    const credentials = await readCredentials();
    if (!credentials) {
        return null;
    }

    try {
        const response = await axios.get(`${configuration.serverUrl}/v1/sessions`, {
            headers: {
                Authorization: `Bearer ${credentials.token}`,
                'X-Happy-Client': `cli-coding-session/${configuration.currentCliVersion}`,
            },
            timeout: 10_000,
        });
        const sessions = (response.data as { sessions?: Array<{ id: string; metadata: string }> }).sessions ?? [];
        const matched = sessions.find((session) => session.id === sessionId);
        if (!matched) {
            return null;
        }

        const decrypted = decrypt(encryptionKey, encryptionVariant, decodeBase64(matched.metadata));
        return parseResumableMetadata(sessionId, decrypted);
    } catch (error) {
        if (error instanceof AxiosError && error.response?.status === 401) {
            throw new LocalResumeSessionError(
                'Happy session lookup authentication expired. Run `happy auth login --force` in this environment.',
                'unavailable',
            );
        }
        return null;
    }
}

export async function resolveLocalReconnectableSession(sessionId: string): Promise<ReconnectableHappySession> {
    let sessions: Record<string, PersistedSession>;
    try {
        sessions = readPersistedSessions({ strict: true });
    } catch {
        throw new LocalResumeSessionError('Could not read the local Happy session registry safely.', 'registry_unavailable');
    }
    const records = Object.entries(sessions).map(([id, session]) => ({
        id,
        ...session,
    }));

    if (records.length === 0) {
        throw new LocalResumeSessionError(
            `Cannot resume Happy session "${sessionId}" on this machine: no local session encryption data found at ${configuration.sessionsFile}. Start a new Happy session on this machine to enable future resumes.`,
            'not_found',
        );
    }

    let matched: PersistedSessionRecord;
    try {
        matched = resolveSessionRecordByPrefix(records, sessionId);
    } catch (error) {
        const message = error instanceof Error ? error.message : `No Happy session found matching "${sessionId}"`;
        throw new LocalResumeSessionError(
            `${message}. Only sessions stored in ${configuration.sessionsFile} can be resumed without legacy account credentials.`,
            message.startsWith('Ambiguous') ? 'ambiguous' : 'not_found',
        );
    }

    if (matched.codexSleep) {
        throw new LocalResumeSessionError(
            'This Codex session has a pending daemon handoff. Resume it from its Happy conversation.',
            'sleeping',
        );
    }

    const encryptionKey = decodeBase64(matched.encryptionKey);
    let metadata = parseResumableMetadata(matched.id, matched.metadata);
    const encryption = { encryptionKey, encryptionVariant: matched.encryptionVariant };
    let { seq, metadataVersion, agentStateVersion } = matched;
    if (metadata.flavor === 'codebuddy') {
        const credentials = await readCredentials();
        const page = credentials && await readCodexSleepPage(configuration.serverUrl, credentials.token, matched.id, 0, 1, {
            ...encryption, seq, metadataVersion, agentStateVersion,
        }).catch(() => null);
        if (page?.kind === 'page' && page.metadata.flavor === 'codebuddy' && page.metadata.path === metadata.path
            && page.metadata.machineId === metadata.machineId
            && (!metadata.codebuddySessionId || metadata.codebuddySessionId === page.metadata.codebuddySessionId)) {
            metadata = page.metadata;
            ({ seq, metadataVersion, agentStateVersion } = page.sleepState);
        } else if (metadata.codebuddyConfirmedEffort) {
            throw new LocalResumeSessionError('The latest CodeBuddy reasoning level could not be confirmed on Relay.',
                'codebuddy_configuration_unavailable');
        }
    }
    if (needsFreshMetadata(metadata)) {
        metadata = await fetchServerMetadata(matched.id, encryptionKey, matched.encryptionVariant) ?? metadata;
    }

    return { id: matched.id, active: false, metadata, seq, metadataVersion, agentStateVersion, ...encryption };
}

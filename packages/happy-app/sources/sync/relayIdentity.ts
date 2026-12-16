import { getRandomBytes } from 'expo-crypto';
import { normalizeServerUrl } from '@slopus/happy-wire/serverUrl';
import sodium from '@/encryption/libsodium.lib';
import { decodeBase64, encodeBase64 } from '@/encryption/base64';
import { decodeUTF8, encodeUTF8 } from '@/encryption/text';
import { parseToken } from '@/utils/parseToken';
import { getHappyClientId } from './apiSocket';
import {
    getVerifiedRelayIdentity,
    setVerifiedRelayIdentity,
    type VerifiedRelayIdentity,
} from './serverConfig';

export type { VerifiedRelayIdentity };

const RELAY_IDENTITY_ISSUER = 'happy-relay-identity';

export class RelayIdentityError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'RelayIdentityError';
    }
}

export interface RelayProbeResult {
    liveSwitch: number;
    identity: VerifiedRelayIdentity | null;
}

function decodeJwtPart(part: string): Record<string, unknown> {
    const raw = decodeUTF8(decodeBase64(part, 'base64url'));
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new RelayIdentityError('Target server identity proof is malformed.');
    }
    return parsed as Record<string, unknown>;
}

/**
 * Cryptographically verify a Relay's challenge-bound Ed25519 identity proof.
 *
 * - Returns `null` ONLY when `rawIdentity === undefined` (legacy Relay without
 *   instance identity support).
 * - Throws `RelayIdentityError` whenever `rawIdentity` is present but malformed,
 *   unsigned, forged, replayed, or bound to a different account/relayId.
 */
export function verifyRelayIdentityProof(
    rawIdentity: unknown,
    expectedChallenge: string,
    expectedAccountId: string,
): VerifiedRelayIdentity | null {
    if (rawIdentity === undefined) {
        return null;
    }
    if (!rawIdentity || typeof rawIdentity !== 'object' || Array.isArray(rawIdentity)) {
        throw new RelayIdentityError('Could not verify target server identity.');
    }
    const candidate = rawIdentity as Record<string, unknown>;
    if (candidate.version !== 1) {
        throw new RelayIdentityError('Target server returned an unsupported identity version.');
    }
    const relayId = candidate.relayId;
    const publicKey = candidate.publicKey;
    const accountId = candidate.accountId;
    const proof = candidate.proof;
    if (
        typeof relayId !== 'string' || relayId.length < 8 || relayId.length > 128 ||
        typeof publicKey !== 'string' || !publicKey ||
        typeof accountId !== 'string' || accountId !== expectedAccountId ||
        typeof proof !== 'string' || !proof
    ) {
        throw new RelayIdentityError('Target server identity proof is incomplete or mismatched.');
    }

    let publicKeyBytes: Uint8Array;
    try {
        publicKeyBytes = decodeBase64(publicKey, 'base64url');
    } catch {
        throw new RelayIdentityError('Target server identity public key is invalid.');
    }
    if (publicKeyBytes.length !== 32) {
        throw new RelayIdentityError('Target server identity public key length is invalid.');
    }

    const parts = proof.split('.');
    if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
        throw new RelayIdentityError('Target server identity proof format is invalid.');
    }
    const [headerPart, payloadPart, signaturePart] = parts;

    let header: Record<string, unknown>;
    let payload: Record<string, unknown>;
    let signatureBytes: Uint8Array;
    try {
        header = decodeJwtPart(headerPart);
        payload = decodeJwtPart(payloadPart);
        signatureBytes = decodeBase64(signaturePart, 'base64url');
    } catch (error) {
        if (error instanceof RelayIdentityError) throw error;
        throw new RelayIdentityError('Target server identity proof could not be decoded.');
    }

    if (header.alg !== 'EdDSA' || signatureBytes.length !== 64) {
        throw new RelayIdentityError('Target server identity proof uses an invalid signature algorithm.');
    }

    const signingInput = encodeUTF8(`${headerPart}.${payloadPart}`);
    let validSignature = false;
    try {
        validSignature = sodium.crypto_sign_verify_detached(signatureBytes, signingInput, publicKeyBytes);
    } catch {
        validSignature = false;
    }
    if (!validSignature) {
        throw new RelayIdentityError('Target server identity signature verification failed.');
    }

    if (
        payload.iss !== RELAY_IDENTITY_ISSUER ||
        payload.sub !== expectedAccountId ||
        payload.relayId !== relayId ||
        payload.challenge !== expectedChallenge ||
        typeof payload.iat !== 'number' ||
        typeof payload.exp !== 'number' ||
        payload.exp <= payload.iat
    ) {
        throw new RelayIdentityError('Target server identity proof claims do not match.');
    }

    return { relayId, publicKey, accountId };
}

/** Two endpoints are the same Relay ONLY when both have verified matching DB relayId, Ed25519 key, and accountId. */
export function isSameVerifiedRelay(
    current: VerifiedRelayIdentity | null,
    target: VerifiedRelayIdentity | null,
): boolean {
    if (!current || !target) return false;
    return (
        current.relayId === target.relayId &&
        current.publicKey === target.publicKey &&
        current.accountId === target.accountId
    );
}

/**
 * Authenticated `/v1/relay` capability + cryptographic challenge-response probe.
 * Never sends credentials belonging to another server.
 */
export async function probeRelayEndpoint(
    serverUrl: string,
    token: string,
    options?: { timeoutMs?: number },
): Promise<RelayProbeResult> {
    await sodium.ready;
    const normalized = normalizeServerUrl(serverUrl);
    const expectedAccountId = parseToken(token);
    const challenge = encodeBase64(getRandomBytes(32), 'base64url');

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), options?.timeoutMs ?? 15_000);
    let response: Response;
    try {
        response = await fetch(`${normalized}/v1/relay?challenge=${encodeURIComponent(challenge)}`, {
            headers: {
                Authorization: `Bearer ${token}`,
                'X-Happy-Client': getHappyClientId(),
            },
            signal: controller.signal,
            redirect: 'error',
            cache: 'no-store',
        });
    } finally {
        clearTimeout(timeout);
    }

    if (!response.ok) {
        throw new Error(
            response.status === 401 || response.status === 403
                ? `Target server rejected authentication (HTTP ${response.status}).`
                : 'This server does not support switching without pairing again.',
        );
    }

    const body = await response.json() as { liveSwitch?: unknown; identity?: unknown } | null;
    if (!body || body.liveSwitch !== 1) {
        throw new Error('This server does not support switching without pairing again.');
    }

    const identity = verifyRelayIdentityProof(body.identity, challenge, expectedAccountId);
    if (identity) {
        setVerifiedRelayIdentity(normalized, identity);
    }
    return { liveSwitch: 1, identity };
}

/**
 * Resolve the verified identity of the current Relay before switching.
 * Prefers a live challenge-response probe; falls back to the previously
 * cryptographically-verified cached identity ONLY if the old URL is unreachable.
 */
export async function resolveCurrentRelayIdentity(
    serverUrl: string,
    token: string,
    timeoutMs = 5_000,
): Promise<VerifiedRelayIdentity | null> {
    const normalized = normalizeServerUrl(serverUrl);
    let expectedAccountId: string;
    try {
        expectedAccountId = parseToken(token);
    } catch {
        return null;
    }

    try {
        const probe = await probeRelayEndpoint(normalized, token, { timeoutMs });
        return probe.identity;
    } catch (error) {
        if (error instanceof RelayIdentityError) {
            throw error;
        }
        return getVerifiedRelayIdentity(normalized, expectedAccountId);
    }
}

/** Best-effort background identity capture after connecting so offline switches still know the old Relay. */
export async function captureCurrentRelayIdentity(serverUrl: string, token: string): Promise<void> {
    try {
        await probeRelayEndpoint(serverUrl, token, { timeoutMs: 8_000 });
    } catch {
        // Non-fatal on startup; switchServer probes live again if needed.
    }
}

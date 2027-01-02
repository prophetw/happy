import * as Crypto from 'expo-crypto';
import type { DotKvOpenCrypto, DotKvReadOptions, DotKvSealCrypto } from '@slopus/happy-wire';
import { deriveKey } from '@/encryption/deriveKey';
import { decryptBlob, encryptBlob } from '@/encryption/blob';
import { encryptBox } from '@/encryption/libsodium';
import type { Encryption } from '@/sync/encryption/encryption';
import { isDotSetupWeb } from '@/sync/serverConfig';
import { storage } from '@/sync/storage';
import { readTestloopDotsMetadata } from '@/sync/testloopDots';

export async function sha256Bytes(data: Uint8Array): Promise<Uint8Array> {
    const standalone = new Uint8Array(data.length);
    standalone.set(data);
    const digest = await Crypto.digest(Crypto.CryptoDigestAlgorithm.SHA256, standalone);
    return new Uint8Array(digest);
}

export function createAppDotKvSealCrypto(): DotKvSealCrypto {
    return {
        randomBytes: length => Crypto.getRandomBytes(length),
        sha256: sha256Bytes,
        deriveKey,
        encryptBox,
        encryptSecretBox: encryptBlob,
    };
}

export function createAppDotKvOpenCrypto(
    encryption: Pick<Encryption, 'decryptOwnerBox' | 'getAllMachineDataKeys' | 'getAllSessionDataKeys'> | null | undefined,
    extraRecipientKeys?: readonly Uint8Array[],
): DotKvOpenCrypto | undefined {
    if (!encryption && !extraRecipientKeys?.length) return undefined;
    return {
        sha256: sha256Bytes,
        deriveKey,
        decryptOwnerBox: encryption ? bundle => encryption.decryptOwnerBox(bundle) : undefined,
        recipientKeys: extraRecipientKeys,
        decryptSecretBox: decryptBlob,
    };
}

/**
 * Collect authorized 32-byte recipient keys for offline Dot Host / Worker reads:
 * - Workspace session keys (allows Dot Host to read global/worker instructions & account dispatch picks offline)
 * - Machine data keys (allows paired Workers to read dispatch policy offline)
 * - Active Dot session keys (allows hosted Dot producers to read global instructions offline)
 */
export function collectAuthorizedDotKvRecipientKeys(
    encryption: Pick<Encryption, 'getMachineDataKey' | 'getAllMachineDataKeys' | 'getAllSessionDataKeys'> | null | undefined,
    options?: { machineId?: string; includeDotSessions?: boolean },
): Uint8Array[] {
    if (!encryption) return [];
    const keys: Uint8Array[] = [];
    const sessions = storage.getState().sessions;
    const sessionKeys = encryption.getAllSessionDataKeys();

    // 1. Authorized Dot workspace sessions first (used by TestLoop Host & Dot producers).
    for (const [sessionId, sessionKey] of sessionKeys.entries()) {
        const meta = readTestloopDotsMetadata(sessions[sessionId]?.metadata);
        if (meta?.kind === 'workspace') {
            keys.push(sessionKey);
        }
    }

    // 2. Authorized machine keys (single machine when scoped, or all paired machines).
    if (options?.machineId) {
        const machineKey = encryption.getMachineDataKey(options.machineId);
        if (machineKey) keys.push(machineKey.slice());
    } else {
        keys.push(...encryption.getAllMachineDataKeys());
    }

    // 3. Active Dot sessions (used by hosted Dot producers reading global instructions).
    if (options?.includeDotSessions) {
        for (const [sessionId, sessionKey] of sessionKeys.entries()) {
            const meta = readTestloopDotsMetadata(sessions[sessionId]?.metadata);
            if (meta?.kind === 'dot') {
                keys.push(sessionKey);
            }
        }
    }

    return keys;
}

export function shouldRequireStrictDotKvEncryption(): boolean {
    if (process.env.EXPO_PUBLIC_STRICT_KV_E2EE === '1') return true;
    return isDotSetupWeb();
}

export function getAppDotKvReadOptions(
    encryption: Pick<Encryption, 'decryptOwnerBox' | 'getAllMachineDataKeys' | 'getAllSessionDataKeys'> | null | undefined,
    override?: { requireEncrypted?: boolean },
): DotKvReadOptions | undefined {
    const crypto = createAppDotKvOpenCrypto(encryption);
    if (!crypto && override?.requireEncrypted !== true) return undefined;
    return {
        crypto,
        // Encrypted HKE1 envelopes ALWAYS fail closed on decryption failure.
        // Plaintext pre-V1.0 dev KV is rejected in strict mode (dot-single-host / explicit strict flag).
        requireEncrypted: override?.requireEncrypted ?? shouldRequireStrictDotKvEncryption(),
    };
}

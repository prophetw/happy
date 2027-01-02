import { createHash, createHmac, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { DOT_DISPATCH_MODELS_KEY } from './dotDispatchModels';
import { DOT_GLOBAL_INSTRUCTIONS_KEY, DOT_WORKER_INSTRUCTIONS_KEY } from './dotGlobalInstructions';
import {
    isEncryptedDotKvValue,
    openEncryptedDotKvValue,
    sealEncryptedDotKvValue,
    type DotKvOpenCrypto,
    type DotKvSealCrypto,
} from './dotKvEncryption';

// Minimal Curve25519/XSalsa20 test shim using Node crypto AES-GCM? No — use real X25519/secretbox via tweetnacl-compatible math or check if tweetnacl is resolvable in workspace,
// OR test wire contract with deterministic authenticated test primitives (and real tweetnacl cross-runtime tests live in happy-cli & testLoop!).
function deriveKey(master: Uint8Array, usage: string, path: string[]): Uint8Array {
    let state = new Uint8Array(createHmac('sha512', new TextEncoder().encode(usage + ' Master Seed')).update(master).digest());
    let key = state.slice(0, 32);
    let chain = state.slice(32);
    for (const seg of path) {
        const data = new Uint8Array([0x00, ...new TextEncoder().encode(seg)]);
        state = new Uint8Array(createHmac('sha512', chain).update(data).digest());
        key = state.slice(0, 32);
        chain = state.slice(32);
    }
    return key;
}

function sha256(data: Uint8Array): Uint8Array {
    return new Uint8Array(createHash('sha256').update(data).digest());
}

// Authenticated XOR+HMAC test cipher matching exact byte lengths (owner box = 136 bytes, secretbox = 24 + len + 16).
function makeTestCryptoPair() {
    const ownerPub = new Uint8Array(randomBytes(32));
    const secretSeal = (data: Uint8Array, key: Uint8Array): Uint8Array => {
        const nonce = new Uint8Array(randomBytes(24));
        const stream = createHash('sha512').update(key).update(nonce).digest();
        const ct = new Uint8Array(data.length);
        for (let i = 0; i < data.length; i++) ct[i] = data[i]! ^ stream[i % stream.length]!;
        const tag = new Uint8Array(createHmac('sha256', key).update(nonce).update(ct).digest().subarray(0, 16));
        const out = new Uint8Array(24 + ct.length + 16);
        out.set(nonce, 0);
        out.set(ct, 24);
        out.set(tag, 24 + ct.length);
        return out;
    };
    const secretOpen = (bundle: Uint8Array, key: Uint8Array): Uint8Array | null => {
        if (bundle.length < 40) return null;
        const nonce = bundle.subarray(0, 24);
        const ct = bundle.subarray(24, bundle.length - 16);
        const tag = bundle.subarray(bundle.length - 16);
        const expected = new Uint8Array(createHmac('sha256', key).update(nonce).update(ct).digest().subarray(0, 16));
        for (let i = 0; i < 16; i++) if (tag[i] !== expected[i]) return null;
        const stream = createHash('sha512').update(key).update(nonce).digest();
        const plain = new Uint8Array(ct.length);
        for (let i = 0; i < ct.length; i++) plain[i] = ct[i]! ^ stream[i % stream.length]!;
        return plain;
    };
    const boxSeal = (data: Uint8Array, pub: Uint8Array): Uint8Array => {
        const ephem = new Uint8Array(randomBytes(32));
        const shared = sha256(Buffer.concat([ephem, pub]));
        const inner = secretSeal(data, shared);
        const out = new Uint8Array(32 + inner.length);
        out.set(ephem, 0);
        out.set(inner, 32);
        return out;
    };
    const boxOpen = (bundle: Uint8Array, pub: Uint8Array): Uint8Array | null => {
        if (bundle.length < 72) return null;
        const ephem = bundle.subarray(0, 32);
        const shared = sha256(Buffer.concat([ephem, pub]));
        return secretOpen(bundle.subarray(32), shared);
    };
    const seal: DotKvSealCrypto = {
        randomBytes: len => new Uint8Array(randomBytes(len)),
        sha256,
        deriveKey,
        encryptBox: boxSeal,
        encryptSecretBox: secretSeal,
    };
    const openForOwner = (pub = ownerPub): DotKvOpenCrypto => ({
        sha256,
        deriveKey,
        decryptOwnerBox: bundle => boxOpen(bundle, pub),
        decryptSecretBox: secretOpen,
    });
    const openForRecipient = (recipientKeys: Uint8Array[]): DotKvOpenCrypto => ({
        sha256,
        deriveKey,
        recipientKeys,
        decryptSecretBox: secretOpen,
    });
    return { ownerPub, seal, openForOwner, openForRecipient };
}

describe('dotKvEncryption (HKE1)', () => {
    it('seals and opens encrypted KV for owner and authorized offline recipients without plaintext leakage', async () => {
        const { ownerPub, seal, openForOwner, openForRecipient } = makeTestCryptoPair();
        const machineKey = new Uint8Array(randomBytes(32));
        const workspaceKey = new Uint8Array(randomBytes(32));
        const secretInstruction = '绝对保密的全局执行指令-SECRET-TOKEN-123';

        const encoded = await sealEncryptedDotKvValue({
            key: DOT_GLOBAL_INSTRUCTIONS_KEY,
            value: secretInstruction,
            ownerPublicKey: ownerPub,
            recipientKeys: [workspaceKey, machineKey],
            crypto: seal,
        });

        expect(isEncryptedDotKvValue(encoded)).toBe(true);
        // Plaintext must never appear in stored value or decoded bytes.
        expect(encoded).not.toContain('SECRET-TOKEN-123');
        expect(Buffer.from(encoded, 'base64').toString('utf8')).not.toContain('SECRET-TOKEN-123');

        // Owner decrypts without recipient keys.
        await expect(openEncryptedDotKvValue({
            key: DOT_GLOBAL_INSTRUCTIONS_KEY,
            encoded,
            crypto: openForOwner(),
        })).resolves.toBe(secretInstruction);

        // Authorized workspace & machine decrypt offline without owner private key.
        await expect(openEncryptedDotKvValue({
            key: DOT_GLOBAL_INSTRUCTIONS_KEY,
            encoded,
            crypto: openForRecipient([workspaceKey]),
        })).resolves.toBe(secretInstruction);

        await expect(openEncryptedDotKvValue({
            key: DOT_GLOBAL_INSTRUCTIONS_KEY,
            encoded,
            crypto: openForRecipient([machineKey]),
        })).resolves.toBe(secretInstruction);
    });

    it('fails closed on wrong key, cross-key replay, tampering, or plaintext downgrade in strict mode', async () => {
        const { ownerPub, seal, openForOwner, openForRecipient } = makeTestCryptoPair();
        const machineA = new Uint8Array(randomBytes(32));
        const machineB = new Uint8Array(randomBytes(32));

        const encoded = await sealEncryptedDotKvValue({
            key: DOT_WORKER_INSTRUCTIONS_KEY,
            value: '仅授权机器 A 可读',
            ownerPublicKey: ownerPub,
            recipientKeys: [machineA],
            crypto: seal,
        });

        // Unauthorized machine B fails closed.
        await expect(openEncryptedDotKvValue({
            key: DOT_WORKER_INSTRUCTIONS_KEY,
            encoded,
            crypto: openForRecipient([machineB]),
        })).rejects.toThrow('dot_kv_decryption_failed');

        // Wrong owner fails closed.
        await expect(openEncryptedDotKvValue({
            key: DOT_WORKER_INSTRUCTIONS_KEY,
            encoded,
            crypto: openForOwner(new Uint8Array(randomBytes(32))),
        })).rejects.toThrow('dot_kv_decryption_failed');

        // Cross-key replay (swapping worker-instructions blob into dispatch-models) fails closed for BOTH owner and recipient!
        await expect(openEncryptedDotKvValue({
            key: DOT_DISPATCH_MODELS_KEY,
            encoded,
            crypto: openForOwner(),
        })).rejects.toThrow('dot_kv_decryption_failed');
        await expect(openEncryptedDotKvValue({
            key: DOT_DISPATCH_MODELS_KEY,
            encoded,
            crypto: openForRecipient([machineA]),
        })).rejects.toThrow('dot_kv_decryption_failed');

        // Single-byte tampering fails closed.
        const raw = Buffer.from(encoded, 'base64');
        raw[raw.length - 1] ^= 0xff;
        await expect(openEncryptedDotKvValue({
            key: DOT_WORKER_INSTRUCTIONS_KEY,
            encoded: raw.toString('base64'),
            crypto: openForOwner(),
        })).rejects.toThrow('dot_kv_decryption_failed');

        // Plaintext Base64 is rejected fail-closed by default when crypto is provided.
        const plaintext = Buffer.from(JSON.stringify('plaintext downgrade'), 'utf8').toString('base64');
        await expect(openEncryptedDotKvValue({
            key: DOT_WORKER_INSTRUCTIONS_KEY,
            encoded: plaintext,
            crypto: openForOwner(),
        })).rejects.toThrow('dot_kv_encryption_required');
    });
});

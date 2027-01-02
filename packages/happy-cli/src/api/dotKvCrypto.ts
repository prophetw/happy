import { createHash, createHmac, randomBytes } from 'node:crypto';
import nacl from 'tweetnacl';
import type { DotKvOpenCrypto, DotKvSealCrypto } from '@slopus/happy-wire';

function hmacSha512(key: Uint8Array, data: Uint8Array): Uint8Array {
    return new Uint8Array(createHmac('sha512', key).update(data).digest());
}

export function deriveHappyKvKey(master: Uint8Array, usage: string, path: string[]): Uint8Array {
    let state = hmacSha512(new TextEncoder().encode(usage + ' Master Seed'), master);
    let key = state.slice(0, 32);
    let chain = state.slice(32);
    for (const index of path) {
        const data = new Uint8Array([0x00, ...new TextEncoder().encode(index)]);
        state = hmacSha512(chain, data);
        key = state.slice(0, 32);
        chain = state.slice(32);
    }
    return key;
}

export function sha256Node(data: Uint8Array): Uint8Array {
    return new Uint8Array(createHash('sha256').update(data).digest());
}

export function encryptBoxNode(data: Uint8Array, recipientPublicKey: Uint8Array): Uint8Array {
    const ephemeral = nacl.box.keyPair();
    const nonce = new Uint8Array(randomBytes(nacl.box.nonceLength));
    const boxed = nacl.box(data, nonce, recipientPublicKey, ephemeral.secretKey);
    const out = new Uint8Array(32 + 24 + boxed.length);
    out.set(ephemeral.publicKey, 0);
    out.set(nonce, 32);
    out.set(boxed, 56);
    return out;
}

export function decryptBoxNode(bundle: Uint8Array, recipientSecretKey: Uint8Array): Uint8Array | null {
    if (bundle.length < 32 + 24 + 16) return null;
    const ephemPub = bundle.subarray(0, 32);
    const nonce = bundle.subarray(32, 56);
    const ct = bundle.subarray(56);
    return nacl.box.open(ct, nonce, ephemPub, recipientSecretKey);
}

export function encryptSecretBoxNode(data: Uint8Array, key: Uint8Array): Uint8Array {
    const nonce = new Uint8Array(randomBytes(nacl.secretbox.nonceLength));
    const boxed = nacl.secretbox(data, nonce, key);
    const out = new Uint8Array(24 + boxed.length);
    out.set(nonce, 0);
    out.set(boxed, 24);
    return out;
}

export function decryptSecretBoxNode(bundle: Uint8Array, key: Uint8Array): Uint8Array | null {
    if (bundle.length < 24 + 16) return null;
    return nacl.secretbox.open(bundle.subarray(24), bundle.subarray(0, 24), key);
}

export function createNodeDotKvSealCrypto(): DotKvSealCrypto {
    return {
        randomBytes: length => new Uint8Array(randomBytes(length)),
        sha256: sha256Node,
        deriveKey: deriveHappyKvKey,
        encryptBox: encryptBoxNode,
        encryptSecretBox: encryptSecretBoxNode,
    };
}

export function createNodeDotKvOpenCrypto(params: {
    ownerSecretKey?: Uint8Array;
    recipientKeys?: readonly Uint8Array[];
}): DotKvOpenCrypto {
    const ownerKeyPair = params.ownerSecretKey
        ? nacl.box.keyPair.fromSecretKey(deriveHappyKvKey(params.ownerSecretKey, 'Happy EnCoder', ['content']))
        : undefined;
    return {
        sha256: sha256Node,
        deriveKey: deriveHappyKvKey,
        decryptOwnerBox: ownerKeyPair ? bundle => decryptBoxNode(bundle, ownerKeyPair.secretKey) : undefined,
        recipientKeys: params.recipientKeys,
        decryptSecretBox: decryptSecretBoxNode,
    };
}

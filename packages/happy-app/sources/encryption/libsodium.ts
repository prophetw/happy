import { getRandomBytes } from 'expo-crypto';
import sodium from '@/encryption/libsodium.lib';

export function getPublicKeyForBox(secretKey: Uint8Array): Uint8Array {
    return sodium.crypto_box_seed_keypair(secretKey).publicKey;
}

export function encryptBox(data: Uint8Array, recipientPublicKey: Uint8Array): Uint8Array {
    const ephemeralKeyPair = sodium.crypto_box_keypair();
    const nonce = getRandomBytes(sodium.crypto_box_NONCEBYTES);
    const dataStandalone = data.byteOffset === 0 && data.buffer.byteLength === data.length ? data : data.slice();
    const pubStandalone = recipientPublicKey.byteOffset === 0 && recipientPublicKey.buffer.byteLength === recipientPublicKey.length
        ? recipientPublicKey
        : recipientPublicKey.slice();
    const encrypted = sodium.crypto_box_easy(dataStandalone, nonce, pubStandalone, ephemeralKeyPair.privateKey);
    const encryptedStandalone = encrypted.byteOffset === 0 && encrypted.buffer.byteLength === encrypted.length ? encrypted : encrypted.slice();

    // Bundle format: ephemeral public key (32 bytes) + nonce (24 bytes) + encrypted data
    const result = new Uint8Array(ephemeralKeyPair.publicKey.length + nonce.length + encryptedStandalone.length);
    result.set(ephemeralKeyPair.publicKey, 0);
    result.set(nonce, ephemeralKeyPair.publicKey.length);
    result.set(encryptedStandalone, ephemeralKeyPair.publicKey.length + nonce.length);

    return result;
}

export function decryptBox(encryptedBundle: Uint8Array, recipientSecretKey: Uint8Array): Uint8Array | null {
    if (encryptedBundle.length < sodium.crypto_box_PUBLICKEYBYTES + sodium.crypto_box_NONCEBYTES + 16) {
        return null;
    }
    // Extract components from bundle: ephemeral public key (32 bytes) + nonce (24 bytes) + encrypted data
    const ephemeralPublicKey = encryptedBundle.slice(0, sodium.crypto_box_PUBLICKEYBYTES);
    const nonce = encryptedBundle.slice(sodium.crypto_box_PUBLICKEYBYTES, sodium.crypto_box_PUBLICKEYBYTES + sodium.crypto_box_NONCEBYTES);
    const encrypted = encryptedBundle.slice(sodium.crypto_box_PUBLICKEYBYTES + sodium.crypto_box_NONCEBYTES);
    const secretStandalone = recipientSecretKey.byteOffset === 0 && recipientSecretKey.buffer.byteLength === recipientSecretKey.length
        ? recipientSecretKey
        : recipientSecretKey.slice();

    try {
        const decrypted = sodium.crypto_box_open_easy(encrypted, nonce, ephemeralPublicKey, secretStandalone);
        return decrypted;
    } catch (error) {
        return null;
    }
}

export function encryptSecretBox(data: any, secret: Uint8Array): Uint8Array {
    const nonce = getRandomBytes(sodium.crypto_secretbox_NONCEBYTES);
    const encrypted = sodium.crypto_secretbox_easy(new TextEncoder().encode(JSON.stringify(data)), nonce, secret);
    const result = new Uint8Array(nonce.length + encrypted.length);
    result.set(nonce);
    result.set(encrypted, nonce.length);
    return result;
}

export function decryptSecretBox(data: Uint8Array, secret: Uint8Array): any | null {
    const nonce = data.slice(0, sodium.crypto_secretbox_NONCEBYTES);
    const encrypted = data.slice(sodium.crypto_secretbox_NONCEBYTES);

    try {
        const decrypted = sodium.crypto_secretbox_open_easy(encrypted, nonce, secret);
        if (!decrypted) {
            return null;
        }
        return JSON.parse(new TextDecoder().decode(decrypted));
    } catch (error) {
        return null;
    }
}
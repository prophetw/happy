import { execFile } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { it, expect, vi } from 'vitest';
import { createEnvelope } from '@slopus/happy-wire';
import { startImageDelivery } from './deliver';

it('built CLI submits bytes to the active runner only, coalesces retries and starts fresh for another turn', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'delivery-test-'));
    const runner = {
        deliveryTurn: 'one',
        uploadLocalImageAttachmentEnvelope: vi.fn(async image => createEnvelope('user', {
            t: 'file', name: image.name, ref: 'sessions/x/attachments/test.enc', size: image.data.length, mimeType: image.mimeType,
        })),
        sendSessionProtocolMessageVerified: vi.fn(async () => {}),
    };
    const original = process.env.HAPPY_RECONNECT_ENCRYPTION_KEY;
    const originalSocket = process.env.HAPPY_DELIVER_SOCKET;
    process.env.HAPPY_RECONNECT_ENCRYPTION_KEY = 'test-only';
    process.env.HAPPY_DELIVER_SOCKET = '/tmp/stale-cross-session.sock';
    const stop = startImageDelivery(() => runner);
    const run = () => promisify(execFile)(process.execPath, [resolve('bin/happy.mjs'), 'deliver', join(dir, '成品.png')]);
    try {
        expect(process.env.HAPPY_RECONNECT_ENCRYPTION_KEY).toBeUndefined();
        expect(stop.socketPath).toBeTruthy();
        expect(stop.socketPath).not.toBe('/tmp/stale-cross-session.sock');
        expect(process.env.HAPPY_DELIVER_SOCKET).toBe(stop.socketPath);
        writeFileSync(join(dir, '成品.png'), 'wrong format');
        await expect(run()).rejects.toThrow(/PNG/);
        writeFileSync(join(dir, '成品.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'));
        await Promise.all([run(), run()]);
        expect(runner.uploadLocalImageAttachmentEnvelope).toHaveBeenCalledTimes(1);
        expect(runner.sendSessionProtocolMessageVerified).toHaveBeenCalledTimes(1);
        expect(runner.sendSessionProtocolMessageVerified).toHaveBeenCalledWith(expect.objectContaining({ role: 'agent', turn: 'one' }), expect.stringMatching(/^deliver:/));
        runner.deliveryTurn = 'two';
        await run();
        expect(runner.uploadLocalImageAttachmentEnvelope).toHaveBeenCalledTimes(2);
        runner.deliveryTurn = '';
        await expect(run()).rejects.toThrow(/当前没有/);
    } finally {
        stop();
        if (original !== undefined) process.env.HAPPY_RECONNECT_ENCRYPTION_KEY = original;
        if (originalSocket !== undefined) process.env.HAPPY_DELIVER_SOCKET = originalSocket;
        rmSync(dir, { recursive: true });
    }
}, 40000);

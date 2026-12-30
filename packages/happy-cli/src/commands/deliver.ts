import { createHash, randomUUID } from 'node:crypto';
import { createServer, request } from 'node:http';
import { mkdtempSync, rmdirSync, unlinkSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { createEnvelope, type SessionEnvelope } from '@slopus/happy-wire';
import type { ApiSessionClient } from '@/api/apiSession';

const limit = 10 * 1024 * 1024 - 64; // leave room for blob encryption
type Runner = Pick<ApiSessionClient, 'uploadLocalImageAttachmentEnvelope' | 'sendSessionProtocolMessageVerified' | 'deliveryTurn'>;

function imageType(bytes: Buffer) {
    if (bytes.length < 24) return;
    if (bytes.toString('hex', 0, 8) === '89504e470d0a1a0a' && bytes.toString('ascii', 12, 16) === 'IHDR') return 'image/png';
    if (bytes.toString('hex', 0, 3) === 'ffd8ff') return 'image/jpeg';
    if (/^GIF8[79]a/.test(bytes.toString('ascii', 0, 6))) return 'image/gif';
    if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
    return undefined;
}

// One private socket per runner. Accept bytes, never a path that the runner
// could read with different privileges. The child receives no Relay credentials.
export function startImageDelivery(session: () => Runner) {
    delete process.env.HAPPY_RECONNECT_ENCRYPTION_KEY;
    delete process.env.HAPPY_DELIVER_SOCKET;
    const dir = process.platform === 'win32' ? undefined : mkdtempSync(join(tmpdir(), 'happy-'));
    const socketPath = dir ? join(dir, 'deliver.sock') : '\\\\.\\pipe\\happy-' + randomUUID();
    const uploads = new Map<string, Promise<SessionEnvelope>>();
    const receipts = new Map<string, Promise<void>>();
    let activeTurn: string | undefined;
    const server = createServer(async (req, res) => {
        const runner = session(), turn = runner.deliveryTurn;
        const fail = (reason: string) => { res.writeHead(400).end(reason); };
        if (!turn) return fail('当前没有可交付的执行轮次');
        if (req.method !== 'POST' || req.url !== '/deliver' || !(Number(req.headers['content-length']) <= limit))
            return fail('图片过大或请求无效');
        if (turn !== activeTurn) { activeTurn = turn; uploads.clear(); receipts.clear(); }
        try {
            const name = decodeURIComponent(String(req.headers['x-image-name'] ?? ''));
            if (!name || name.length > 180 || /[\\/\p{Cc}\p{Cf}]/u.test(name)) return fail('图片文件名无效');
            const chunks: Buffer[] = [];
            for await (const chunk of req) chunks.push(chunk);
            const data = Buffer.concat(chunks), mimeType = imageType(data);
            if (!mimeType) return fail('仅支持 PNG、JPEG、GIF、WebP 图片');
            if (runner.deliveryTurn !== turn) return fail('执行轮次已切换');
            const id = 'deliver:' + createHash('sha256').update(turn).update(data).digest('hex');
            if (!uploads.has(id)) {
                if (uploads.size >= 32) return fail('本轮最多交付 32 张图片');
                uploads.set(id, runner.uploadLocalImageAttachmentEnvelope({ data, mimeType, name })
                    .then(({ ev }) => createEnvelope('agent', ev, { id, turn }))
                    .catch(error => { uploads.delete(id); throw error; }));
            }
            const envelope = await uploads.get(id)!;
            if (runner.deliveryTurn !== turn) return fail('执行轮次已切换');
            if (!receipts.has(id)) receipts.set(id, runner.sendSessionProtocolMessageVerified(envelope, id)
                .catch(error => { receipts.delete(id); throw error; }));
            await receipts.get(id);
            res.end('图片交付已确认');
        } catch { fail('图片交付未确认，请在本轮重试并保留文字说明'); }
    });
    const cleanup = () => {
        if (process.env.HAPPY_DELIVER_SOCKET === socketPath) delete process.env.HAPPY_DELIVER_SOCKET;
        if (dir) {
            try { unlinkSync(socketPath); } catch { /* already closed */ }
            try { rmdirSync(dir); } catch { /* leave unexpected files alone */ }
        }
    };
    server.on('error', cleanup);
    server.listen(socketPath).unref();
    process.env.HAPPY_DELIVER_SOCKET = socketPath;
    process.once('exit', cleanup);
    const stop = () => { server.close(); process.off('exit', cleanup); cleanup(); };
    return Object.assign(stop, { socketPath });
}

export async function deliverImage(args: string[]) {
    if (args.length !== 1 || args[0] === '--help' || args[0] === '-h') {
        console.log('happy deliver <path>  在当前执行轮次交付一张成品图（PNG、JPEG、GIF、WebP，小于 10 MB）');
        return args.length === 1 ? 0 : 1;
    }
    const socketPath = process.env.HAPPY_DELIVER_SOCKET;
    if (!socketPath) { console.error('请在支持图片交付的 Happy 执行会话中运行'); return 1; }
    try {
        const file = await open(args[0], 'r');
        try {
            const stat = await file.stat();
            if (!stat.isFile() || stat.size <= 0 || stat.size > limit) throw Error('请选择小于 10 MB 的非空图片');
            const data = await file.readFile();
            const result = await new Promise<string>((resolve, reject) => {
                const req = request({ socketPath, path: '/deliver', method: 'POST', headers: {
                    'Content-Length': data.length, 'X-Image-Name': encodeURIComponent(basename(args[0])),
                } }, res => {
                    let body = '';
                    res.setEncoding('utf8').on('data', chunk => body += chunk).on('error', reject)
                        .on('end', () => res.statusCode === 200 ? resolve(body) : reject(Error(body)));
                });
                req.on('error', reject).setTimeout(110000, () => req.destroy(Error('交付超时'))).end(data);
            });
            console.log(result);
            return 0;
        } finally { await file.close(); }
    } catch (err) {
        console.error(err instanceof Error ? err.message : '图片交付失败');
        return 1;
    }
}

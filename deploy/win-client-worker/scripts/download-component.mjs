#!/usr/bin/env node
/**
 * Trusted Optional Component Downloader & SHA-256 Verifier (runs on bundled node.exe)
 *
 * Usage:
 *   node download-component.mjs --url <url> --out <destPath> --expected-sha256 <64-hex>
 *     [--expected-size <bytes>] [--trusted-origin <origin>] [--allow-loopback-http] [--timeout-ms 300000]
 *
 * Security invariants:
 * - Strictly requires https:// (unless --allow-loopback-http is explicitly set for 127.0.0.1/localhost).
 * - Rejects embedded credentials in URLs and enforces --trusted-origin if configured.
 * - Never disables TLS verification (honors NODE_EXTRA_CA_CERTS for explicit custom CA).
 * - Streams to a temp file, verifies exact SHA-256 (and size if provided), and deletes temp file on ANY error/mismatch.
 */
import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream, mkdirSync, renameSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { Readable } from 'node:stream';

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const k = argv[i];
    if (k === '--allow-loopback-http') { out.allowLoopbackHttp = true; continue; }
    if (k.startsWith('--') && argv[i + 1] !== undefined) {
      out[k.slice(2)] = argv[++i];
    }
  }
  return out;
}

function isLoopbackHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
}

function validateUrl(rawUrl, { trustedOrigin = '', allowLoopbackHttp = false } = {}) {
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    throw Object.assign(new Error(`INVALID_URL: ${rawUrl}`), { code: 'INVALID_URL', exitCode: 10 });
  }
  if (u.username || u.password) {
    throw Object.assign(new Error('URL_CREDENTIALS_FORBIDDEN'), { code: 'URL_CREDENTIALS_FORBIDDEN', exitCode: 10 });
  }
  if (u.protocol === 'https:') {
    // OK
  } else if (u.protocol === 'http:' && allowLoopbackHttp && isLoopbackHost(u.hostname)) {
    // Allowed only for isolated loopback acceptance testing
  } else {
    throw Object.assign(
      new Error(`UNTRUSTED_SCHEME: HTTPS is required (got ${u.protocol})`),
      { code: 'UNTRUSTED_SCHEME', exitCode: 10 },
    );
  }
  if (trustedOrigin) {
    const expectedOrigin = new URL(trustedOrigin).origin;
    if (u.origin !== expectedOrigin) {
      throw Object.assign(
        new Error(`UNTRUSTED_ORIGIN: expected ${expectedOrigin}, got ${u.origin}`),
        { code: 'UNTRUSTED_ORIGIN', exitCode: 10 },
      );
    }
  }
  return u;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const rawUrl = String(args.url || '').trim();
  const destPath = String(args.out || '').trim();
  const expectedSha256 = String(args['expected-sha256'] || '').trim().toLowerCase();
  const expectedSize = args['expected-size'] ? Number(args['expected-size']) : 0;
  const trustedOrigin = String(args['trusted-origin'] || '').trim();
  const allowLoopbackHttp = Boolean(args.allowLoopbackHttp);
  const timeoutMs = Number(args['timeout-ms'] || 300000);

  if (!rawUrl || !destPath || !/^[a-f0-9]{64}$/.test(expectedSha256)) {
    process.stdout.write(JSON.stringify({ ok: false, code: 'INVALID_ARGS', message: 'Missing --url, --out, or 64-hex --expected-sha256' }) + '\n');
    process.exit(10);
  }

  let tmpPath = '';
  try {
    const parsedUrl = validateUrl(rawUrl, { trustedOrigin, allowLoopbackHttp });
    const absDest = resolve(destPath);
    mkdirSync(dirname(absDest), { recursive: true });
    tmpPath = `${absDest}.${process.pid}.${randomUUID().slice(0, 8)}.downloading.tmp`;
    const response = await fetch(parsedUrl.toString(), {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok || !response.body) {
      throw Object.assign(
        new Error(`DOWNLOAD_HTTP_${response.status}`),
        { code: 'DOWNLOAD_HTTP_ERROR', status: response.status, exitCode: 10 },
      );
    }

    const hash = createHash('sha256');
    let downloadedBytes = 0;
    const outStream = createWriteStream(tmpPath, { mode: 0o600 });
    const readable = Readable.fromWeb(response.body);

    await new Promise((resolveStream, rejectStream) => {
      readable.on('data', (chunk) => {
        downloadedBytes += chunk.length;
        hash.update(chunk);
      });
      readable.on('error', rejectStream);
      outStream.on('error', rejectStream);
      outStream.on('finish', resolveStream);
      readable.pipe(outStream);
    });

    const actualSha256 = hash.digest('hex');
    if (expectedSize > 0 && downloadedBytes !== expectedSize) {
      rmSync(tmpPath, { force: true });
      process.stdout.write(JSON.stringify({
        ok: false,
        code: 'SIZE_MISMATCH',
        expectedSize,
        actualSize: downloadedBytes,
        expectedSha256,
        actualSha256,
      }) + '\n');
      process.exit(11);
    }
    if (actualSha256 !== expectedSha256) {
      rmSync(tmpPath, { force: true });
      process.stdout.write(JSON.stringify({
        ok: false,
        code: 'CHECKSUM_MISMATCH',
        expectedSha256,
        actualSha256,
        actualSize: downloadedBytes,
      }) + '\n');
      process.exit(11);
    }

    renameSync(tmpPath, absDest);
    process.stdout.write(JSON.stringify({
      ok: true,
      path: absDest,
      sha256: actualSha256,
      sizeBytes: downloadedBytes,
    }) + '\n');
  } catch (err) {
    if (tmpPath) { try { rmSync(tmpPath, { force: true }); } catch {} }
    const code = err?.code || 'DOWNLOAD_FAILED';
    const exitCode = typeof err?.exitCode === 'number' ? err.exitCode : 10;
    process.stdout.write(JSON.stringify({
      ok: false,
      code,
      message: err?.cause?.message || err?.message || String(err),
    }) + '\n');
    process.exit(exitCode);
  }
}

main();

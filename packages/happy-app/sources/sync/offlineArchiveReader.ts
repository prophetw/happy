/**
 * Generates a self-contained, zero-network, single-file offline HTML reader
 * (`happy-archive-reader.html`) for Happy Personal Archive v1 (`.hpa`).
 *
 * Security invariants:
 * - Zero external network requests, CDN scripts, or fonts.
 * - Strict DOM construction (`document.createElement` + `textContent` + `replaceChildren`);
 *   NEVER assigns `innerHTML`, `outerHTML`, `insertAdjacentHTML`, or `document.write`.
 * - Strict CSP `<meta>` header disallowing external scripts/connect/frames.
 * - Verifies PBKDF2-SHA256 + chunked AES-256-GCM AAD + authenticated EOF chunk +
 *   per-file SHA-256 manifest before rendering any content.
 */
export function buildOfflineArchiveReaderHtml(): string {
    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src blob: data:; media-src blob:; connect-src 'none'; object-src 'none'; base-uri 'none';" />
<title>Happy 个人数据离线阅读器 (HPA1)</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; font: 14px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; background: #f4f6fa; color: #162033; }
  header { background: #1e293b; color: #f8fafc; padding: 14px 20px; display: flex; flex-wrap: wrap; align-items: center; gap: 12px; }
  header h1 { margin: 0; font-size: 17px; }
  header .tag { font-size: 12px; padding: 2px 10px; border-radius: 999px; background: #334155; color: #cbd5e1; }
  main { max-width: 1120px; margin: 20px auto; padding: 0 16px 40px; }
  .card { background: #fff; border: 1px solid #dde3ee; border-radius: 12px; padding: 18px; margin-bottom: 16px; }
  .row { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; }
  input[type="password"], input[type="file"], input[type="search"] { padding: 9px 12px; border: 1px solid #cbd5e1; border-radius: 8px; font: inherit; }
  button { padding: 9px 14px; border: 0; border-radius: 8px; background: #2563eb; color: #fff; font: inherit; font-weight: 600; cursor: pointer; }
  button.secondary { background: #e2e8f0; color: #1e293b; }
  button.tab { background: #e2e8f0; color: #1e293b; padding: 7px 12px; }
  button.tab.active { background: #1d4ed8; color: #fff; }
  button:disabled { opacity: .55; cursor: wait; }
  .muted { color: #64748b; font-size: 13px; }
  .err { color: #b91c1c; font-weight: 600; }
  .ok { color: #15803d; font-weight: 600; }
  .warn { background: #fffbeb; border: 1px solid #fde68a; padding: 10px 12px; border-radius: 8px; color: #92400e; margin: 8px 0; }
  .item { border: 1px solid #e2e8f0; border-radius: 10px; padding: 12px 14px; margin-bottom: 10px; background: #fcfdff; }
  .item h3 { margin: 0 0 4px; font-size: 15px; }
  pre { white-space: pre-wrap; overflow-wrap: anywhere; background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 10px; font-size: 13px; margin: 8px 0 0; }
  .badge { display: inline-block; font-size: 11px; padding: 2px 8px; border-radius: 6px; background: #e0e7ff; color: #3730a3; margin-right: 6px; }
  .badge.deleted { background: #fee2e2; color: #991b1b; }
  .badge.expired { background: #fef3c7; color: #92400e; }
  .badge.frozen { background: #e2e8f0; color: #334155; }
  [hidden] { display: none !important; }
</style>
</head>
<body>
<header>
  <h1>Happy 个人数据离线阅读器</h1>
  <span class="tag">纯本地零联网 · HPA1 认证加密归档</span>
</header>
<main>
  <section class="card" id="unlockCard">
    <div class="row">
      <input id="fileInput" type="file" accept=".hpa,.tar,.bin" />
      <input id="passInput" type="password" placeholder="输入导出时设置的归档口令" autocomplete="off" />
      <button id="unlockBtn" type="button">本地解锁并校验</button>
    </div>
    <p id="statusMsg" class="muted" role="status">选择 .hpa 加密归档并输入口令。整个解密和校验仅在本浏览器内存中完成，无需原服务器或命令行。</p>
  </section>

  <section id="viewer" hidden>
    <div class="card" id="summaryCard"></div>
    <div class="card">
      <div class="row" id="tabBar" style="margin-bottom:12px;"></div>
      <div class="row" style="margin-bottom:12px;">
        <input id="searchBox" type="search" placeholder="在当前视图中搜索关键字…" style="flex:1;min-width:220px;" />
      </div>
      <div id="contentPane"></div>
    </div>
  </section>
</main>
<script>
(function () {
  'use strict';
  const HPA_MAGIC = [0x48, 0x50, 0x41, 0x31];
  const $ = (id) => document.getElementById(id);
  const el = (tag, props, children) => {
    const node = document.createElement(tag);
    if (props) {
      for (const [k, v] of Object.entries(props)) {
        if (k === 'className') node.className = v;
        else if (k === 'textContent') node.textContent = v;
        else if (k === 'onclick') node.addEventListener('click', v);
        else node.setAttribute(k, v);
      }
    }
    if (children) {
      for (const child of children) {
        if (child === null || child === undefined || child === false || child === '') continue;
        node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
      }
    }
    return node;
  };

  async function sha256Hex(bytes) {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', copy));
    return Array.from(digest, b => b.toString(16).padStart(2, '0')).join('');
  }

  function chunkIv(prefix, index) {
    const iv = new Uint8Array(prefix.slice());
    const view = new DataView(iv.buffer);
    view.setUint32(4, view.getUint32(4) ^ Math.floor(index / 0x100000000));
    view.setUint32(8, view.getUint32(8) ^ (index >>> 0));
    return iv;
  }

  function chunkAad(index, plainLen) {
    const aad = new Uint8Array(12);
    aad.set(HPA_MAGIC, 0);
    const view = new DataView(aad.buffer);
    view.setUint32(4, index >>> 0);
    view.setUint32(8, plainLen >>> 0);
    return aad;
  }

  function parseOctal(bytes) {
    const s = new TextDecoder('ascii').decode(bytes).replace(/\\0.*$/, '').trim();
    return s ? parseInt(s, 8) : 0;
  }

  function verifyChecksum(header) {
    const recorded = parseOctal(header.subarray(148, 156));
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += (i >= 148 && i < 156) ? 0x20 : header[i];
    return sum === recorded;
  }

  function isZero(block) {
    for (let i = 0; i < block.length; i++) if (block[i] !== 0) return false;
    return true;
  }

  function safePath(raw) {
    const clean = String(raw || '').replace(/\\\\/g, '/').replace(/^\\/+/, '');
    if (!clean || clean.includes('\\0')) throw new Error('归档包含非法路径');
    const parts = clean.split('/');
    if (parts.some(p => !p || p === '.' || p === '..')) throw new Error('归档包含越界路径');
    return parts.join('/');
  }

  async function decryptArchiveFile(file, passphrase) {
    const raw = new Uint8Array(await file.arrayBuffer());
    if (raw.length < 64) throw new Error('归档文件头不完整');
    for (let i = 0; i < 4; i++) if (raw[i] !== HPA_MAGIC[i]) throw new Error('不是有效的 HPA1 加密归档');
    const hv = new DataView(raw.buffer, raw.byteOffset, 64);
    const iterations = hv.getUint32(4);
    const chunkSize = hv.getUint32(8);
    const salt = raw.slice(12, 44);
    const noncePrefix = raw.slice(44, 56);
    const baseKey = await crypto.subtle.importKey('raw', new TextEncoder().encode(passphrase), 'PBKDF2', false, ['deriveKey']);
    const aesKey = await crypto.subtle.deriveKey(
      { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
      baseKey,
      { name: 'AES-GCM', length: 256 },
      false,
      ['decrypt'],
    );

    const files = new Map();
    const hashes = new Map();
    let manifest = null;
    let tarBuf = new Uint8Array(0);
    let cur = null;
    let tarEof = 0;

    async function feedTar(plain) {
      if (!plain.length) return;
      const merged = new Uint8Array(tarBuf.length + plain.length);
      merged.set(tarBuf, 0);
      merged.set(plain, tarBuf.length);
      tarBuf = merged;
      let off = 0;
      while (off < tarBuf.length) {
        if (!cur) {
          if (tarBuf.length - off < 512) break;
          const blk = tarBuf.subarray(off, off + 512);
          off += 512;
          if (isZero(blk)) { tarEof++; continue; }
          if (tarEof > 0) throw new Error('TAR 尾部损坏');
          if (!verifyChecksum(blk)) throw new Error('TAR 校验和错误');
          const name = new TextDecoder().decode(blk.subarray(0, 100)).replace(/\\0.*$/, '');
          const prefix = new TextDecoder().decode(blk.subarray(345, 500)).replace(/\\0.*$/, '');
          const p = safePath(prefix ? prefix + '/' + name : name);
          const size = parseOctal(blk.subarray(124, 136));
          const pad = (512 - (size % 512)) % 512;
          cur = { path: p, size, remaining: size, pad, parts: [] };
          if (size === 0) {
            const empty = new Uint8Array(0);
            const h = await sha256Hex(empty);
            files.set(p, empty);
            hashes.set(p, { bytes: 0, sha256: h });
            cur = null;
          }
        } else if (cur.remaining > 0) {
          const take = Math.min(cur.remaining, tarBuf.length - off);
          cur.parts.push(tarBuf.slice(off, off + take));
          off += take;
          cur.remaining -= take;
          if (cur.remaining === 0) {
            const out = new Uint8Array(cur.size);
            let pos = 0;
            for (const part of cur.parts) { out.set(part, pos); pos += part.length; }
            const h = await sha256Hex(out);
            if (cur.path === 'manifest.json') {
              manifest = JSON.parse(new TextDecoder().decode(out));
            } else {
              files.set(cur.path, out);
              hashes.set(cur.path, { bytes: out.length, sha256: h });
            }
            cur.parts = [];
            if (cur.pad === 0) cur = null;
          }
        } else {
          const take = Math.min(cur.pad, tarBuf.length - off);
          off += take;
          cur.pad -= take;
          if (cur.pad === 0) cur = null;
        }
      }
      tarBuf = off ? tarBuf.slice(off) : tarBuf;
    }

    let offset = 64;
    let idx = 0;
    let sawEof = false;
    while (offset + 8 <= raw.length) {
      const fv = new DataView(raw.buffer, raw.byteOffset + offset, 8);
      const plainLen = fv.getUint32(0);
      const cipherLen = fv.getUint32(4);
      offset += 8;
      if (plainLen > chunkSize || cipherLen !== plainLen + 16 || offset + cipherLen > raw.length) {
        throw new Error('归档块截断或损坏');
      }
      const cipher = raw.slice(offset, offset + cipherLen);
      offset += cipherLen;
      let plain;
      try {
        plain = new Uint8Array(await crypto.subtle.decrypt(
          { name: 'AES-GCM', iv: chunkIv(noncePrefix, idx), additionalData: chunkAad(idx, plainLen) },
          aesKey,
          cipher,
        ));
      } catch {
        throw new Error('口令错误或归档内容被篡改');
      }
      idx++;
      if (plainLen === 0) {
        if (offset !== raw.length) throw new Error('归档末尾存在未认证数据');
        sawEof = true;
        break;
      }
      await feedTar(plain);
    }
    if (!sawEof) throw new Error('归档被截断（缺少结束认证块）');
    if (!manifest || manifest.schemaVersion !== 1 || manifest.kind !== 'happy-personal-export') {
      throw new Error('缺少或不支持的 manifest.json');
    }
    if (manifest.files.length !== hashes.size) throw new Error('文件数量与 manifest 不一致');
    for (const f of manifest.files) {
      const actual = hashes.get(f.path);
      if (!actual || actual.bytes !== f.bytes || actual.sha256 !== f.sha256) {
        throw new Error('文件摘要校验失败：' + f.path);
      }
    }
    return { manifest, files };
  }

  let state = null;
  let activeTab = 'plans';
  let highlightTarget = null;

  function readJson(path, fallback) {
    const raw = state.files.get(path);
    if (!raw) return fallback;
    return JSON.parse(new TextDecoder().decode(raw));
  }

  function downloadEntry(archivePath, suggestedName) {
    const bytes = state.files.get(archivePath);
    if (!bytes) return;
    const blob = new Blob([bytes], { type: 'application/octet-stream' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = suggestedName || archivePath.split('/').pop() || 'attachment';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function extractSessionEnvelope(c) {
    if (!c || typeof c !== 'object') return null;
    if (c.content && typeof c.content === 'object') {
      if (c.content.ev && typeof c.content.ev === 'object') return c.content;
      if (c.content.data && typeof c.content.data === 'object' && c.content.data.ev && typeof c.content.data.ev === 'object') {
        return c.content.data;
      }
    }
    if (c.data && typeof c.data === 'object' && c.data.ev && typeof c.data.ev === 'object') return c.data;
    if (c.ev && typeof c.ev === 'object') return c;
    return null;
  }

  function formatTurnStatus(status) {
    if (status === 'completed') return '已完成';
    if (status === 'partial') return '部分完成';
    if (status === 'failed') return '失败';
    if (status === 'cancelled') return '已取消';
    return String(status || '');
  }

  function formatStructuredFields(val, indent) {
    const pad = indent || '';
    if (val === null || val === undefined) return '';
    if (typeof val === 'string') return val;
    if (typeof val === 'number') return String(val);
    if (typeof val === 'boolean') return val ? '是' : '否';
    if (Array.isArray(val)) {
      if (!val.length) return '';
      return val.map((item) => {
        const rendered = formatStructuredFields(item, pad + '  ');
        return rendered.includes('\\n') ? pad + '-\\n' + rendered : pad + '- ' + rendered;
      }).join('\\n');
    }
    if (typeof val === 'object') {
      const lines = [];
      for (const [k, v] of Object.entries(val)) {
        if (v === undefined || v === null) continue;
        if (typeof v === 'string' && !v.trim()) continue;
        if (Array.isArray(v) && !v.length) continue;
        if (typeof v === 'object' && !Array.isArray(v) && !Object.keys(v).length) continue;
        const rendered = formatStructuredFields(v, pad + '  ');
        if (!rendered) continue;
        lines.push(rendered.includes('\\n') ? pad + k + ':\\n' + rendered : pad + k + ': ' + rendered);
      }
      return lines.join('\\n');
    }
    return String(val);
  }

  function formatContentBlock(block) {
    if (typeof block === 'string') return block;
    if (!block || typeof block !== 'object') return '';
    if (block.type === 'text' && typeof block.text === 'string') return block.text;
    if (block.type === 'thinking' && typeof block.thinking === 'string') return '[思考] ' + block.thinking;
    if (block.type === 'tool_use' || block.type === 'tool-call') {
      const head = '[工具调用] ' + (block.name || block.id || block.callId || 'tool');
      const args = formatStructuredFields(block.input, '  ');
      return args ? head + '\\n' + args : head;
    }
    if (block.type === 'tool_result' || block.type === 'tool-call-result') {
      const isErr = Boolean(block.is_error || block.isError);
      const head = '[工具结束' + (isErr ? ' · 失败' : ' · 完成') + ']' + ((block.tool_use_id || block.callId) ? ' ' + (block.tool_use_id || block.callId) : '');
      const rawOut = block.content !== undefined ? block.content : block.output;
      let body = '';
      if (typeof rawOut === 'string') body = rawOut;
      else if (Array.isArray(rawOut)) body = rawOut.map(formatContentBlock).filter(Boolean).join('\\n');
      else if (rawOut !== undefined && rawOut !== null) body = formatStructuredFields(rawOut, '  ');
      return body.trim() ? head + '\\n' + body : head;
    }
    return formatStructuredFields(block, '  ');
  }

  function formatSessionEvent(ev) {
    if (!ev || typeof ev !== 'object') return '';
    if (ev.t === 'text') {
      const parts = [];
      if (typeof ev.text === 'string' && ev.text.length > 0) {
        parts.push(ev.thinking ? '[思考] ' + ev.text : ev.text);
      }
      if (ev.dotReport && typeof ev.dotReport === 'object') {
        const refBits = [];
        if (Array.isArray(ev.dotReport.taskIds) && ev.dotReport.taskIds.length) {
          refBits.push('任务 ' + ev.dotReport.taskIds.join(', '));
        }
        if (ev.dotReport.eventId) refBits.push(ev.dotReport.eventId);
        if (refBits.length) parts.push('[任务汇报引用] ' + refBits.join(' · '));
      }
      return parts.length ? parts.join('\\n\\n') : (ev.thinking ? '[思考]' : '（空文本消息）');
    }
    if (ev.t === 'service') {
      const prefix = ev.kind === 'input-error' ? '[输入错误]' : '[系统]';
      const body = typeof ev.text === 'string' && ev.text.trim() ? ev.text : '（无正文）';
      const refNote = typeof ev.ref === 'string' && ev.ref ? '（引用 ' + ev.ref + '）' : '';
      return prefix + ' ' + body + refNote;
    }
    if (ev.t === 'tool-call-start') {
      const label = ev.title || ev.name || ev.call || 'tool';
      const desc = typeof ev.description === 'string' && ev.description.trim() && ev.description.trim() !== String(label).trim()
        ? ' · ' + ev.description.trim()
        : '';
      const args = ev.args && typeof ev.args === 'object' ? formatStructuredFields(ev.args, '  ') : '';
      return '[工具调用] ' + label + desc + (args ? '\\n' + args : '');
    }
    if (ev.t === 'tool-call-end') {
      const head = '[工具结束' + (ev.isError ? ' · 失败' : ' · 完成') + ']' + (ev.call ? ' ' + ev.call : '');
      if (typeof ev.result === 'string' && ev.result.trim()) return head + '\\n' + ev.result;
      if (ev.result !== undefined && ev.result !== null && typeof ev.result !== 'string') {
        const rendered = formatStructuredFields(ev.result, '  ');
        if (rendered) return head + '\\n' + rendered;
      }
      return head;
    }
    if (ev.t === 'tool-call-update') {
      const head = '[工具更新]' + ((ev.name || ev.call) ? ' ' + (ev.name || ev.call) : '');
      const sections = [];
      if (ev.terminal && typeof ev.terminal === 'object') {
        const termText = ev.terminal.output || ev.terminal.stdout || ev.terminal.stderr || ev.terminal.error || '';
        if (termText) sections.push(String(termText));
        if (typeof ev.terminal.exitCode === 'number') sections.push('退出码: ' + ev.terminal.exitCode);
      }
      if (ev.args && typeof ev.args === 'object') {
        const args = formatStructuredFields(ev.args, '  ');
        if (args) sections.push(args);
      }
      return sections.length ? head + '\\n' + sections.join('\\n') : head;
    }
    if (ev.t === 'file') {
      return '[附件] ' + (ev.name || ev.ref || '未命名文件')
        + (typeof ev.size === 'number' ? ' (' + ev.size + ' bytes)' : '')
        + (ev.mimeType ? ' · ' + ev.mimeType : '');
    }
    if (ev.t === 'turn-start') return '[事件] 轮次开始';
    if (ev.t === 'turn-end') {
      const st = ev.status ? '（' + formatTurnStatus(ev.status) + '）' : '';
      const errCode = ev.errorCode ? ' · ' + ev.errorCode : '';
      return '[事件] 轮次结束' + st + errCode;
    }
    if (ev.t === 'start') return '[事件] 子任务开始' + (ev.title ? '：' + ev.title : '');
    if (ev.t === 'stop') return '[事件] 子任务结束';
    if (ev.t === 'user-message-accepted') return '[事件] 消息已接收' + (ev.ref ? '（引用 ' + ev.ref + '）' : '');
    if (ev.t === 'user-message-rejected') return '[事件] 消息被拒绝' + (ev.reason ? '：' + ev.reason : '') + (ev.ref ? '（引用 ' + ev.ref + '）' : '');
    if (ev.t === 'relay-message-too-large') return '[事件] 消息超过大小限制' + (ev.limitBytes ? '（上限 ' + ev.limitBytes + ' bytes）' : '');
    const rest = {};
    for (const [k, v] of Object.entries(ev)) {
      if (k !== 't') rest[k] = v;
    }
    const detail = formatStructuredFields(rest, '  ');
    return '[事件] ' + String(ev.t || 'unknown') + (detail ? '\\n' + detail : '');
  }

  function formatChatMessage(msg) {
    const c = msg.content;
    const env = extractSessionEnvelope(c);
    if (env && env.ev && typeof env.ev === 'object') {
      return formatSessionEvent(env.ev);
    }

    const inner = c && typeof c === 'object' ? c.content : null;
    if (inner && typeof inner === 'object') {
      if (inner.type === 'text' && typeof inner.text === 'string') {
        return inner.text || '（空文本消息）';
      }
      if (inner.type === 'output' && inner.data && typeof inner.data === 'object') {
        const d = inner.data;
        if (d.type === 'assistant' && d.message && Array.isArray(d.message.content)) {
          const out = d.message.content.map(formatContentBlock).filter(Boolean).join('\\n\\n');
          return out || '[助手消息]';
        }
        if (d.type === 'user' && d.message) {
          if (typeof d.message.content === 'string') return d.message.content;
          if (Array.isArray(d.message.content)) {
            const out = d.message.content.map(formatContentBlock).filter(Boolean).join('\\n\\n');
            return out || '[用户消息]';
          }
        }
        if (d.type === 'summary' && typeof d.summary === 'string') return '[摘要] ' + d.summary;
        if (d.type === 'result') {
          const head = '[结果' + (d.is_error ? ' · 失败' : ' · 完成') + ']' + (d.subtype ? ' ' + d.subtype : '');
          return typeof d.result === 'string' && d.result.trim() ? head + '\\n' + d.result : head;
        }
        if (d.type === 'system') return '[系统事件]';
      }
      if (inner.type === 'event' && inner.data && typeof inner.data === 'object') {
        const d = inner.data;
        if (d.type === 'message' && typeof d.message === 'string') return '[系统] ' + d.message;
        if (d.type === 'input-error' && typeof d.message === 'string') return '[输入错误] ' + d.message;
        if (d.type === 'switch') return '[事件] 切换模式：' + (d.mode || '');
        if (d.type === 'ready') return '[事件] 就绪' + (d.status ? '（' + formatTurnStatus(d.status) + '）' : '');
        if (d.type === 'limit-reached') return '[事件] 已达配额限制';
        if (d.type === 'user-message-accepted') return '[事件] 消息已接收' + (d.ref ? '（引用 ' + d.ref + '）' : '');
        if (d.type === 'user-message-rejected') return '[事件] 消息被拒绝' + (d.reason ? '：' + d.reason : '');
      }
      if ((inner.type === 'codex' || inner.type === 'acp') && inner.data && typeof inner.data === 'object') {
        const d = inner.data;
        if (d.type === 'message' && typeof d.message === 'string') return d.message;
        if (d.type === 'reasoning' && typeof d.message === 'string') return '[思考] ' + d.message;
        if (d.type === 'thinking' && typeof d.text === 'string') return '[思考] ' + d.text;
        if (d.type === 'tool-call') {
          const args = formatStructuredFields(d.input, '  ');
          return '[工具调用] ' + (d.name || d.callId || 'tool') + (args ? '\\n' + args : '');
        }
        if (d.type === 'tool-result' || d.type === 'tool-call-result') {
          const head = '[工具结束' + (d.isError ? ' · 失败' : ' · 完成') + ']' + (d.callId ? ' ' + d.callId : '');
          const out = formatStructuredFields(d.output, '  ');
          return out ? head + '\\n' + out : head;
        }
        if (d.type === 'file-edit') return '[文件修改] ' + (d.filePath || '') + (d.description ? ' · ' + d.description : '');
        if (d.type === 'terminal-output') return '[终端输出]\\n' + (d.data || '');
        if (d.type === 'task_started') return '[事件] 任务开始';
        if (d.type === 'task_complete') return '[事件] 任务完成';
        if (d.type === 'turn_aborted') return '[事件] 轮次中止';
        if (d.type === 'permission-request') return '[权限请求] ' + (d.toolName || '') + (d.description ? '：' + d.description : '');
        if (d.type === 'token_count') return '[事件] Token 统计';
      }
      if (typeof inner.text === 'string' && inner.text.trim()) return inner.text;
      if (inner.data && typeof inner.data === 'object') {
        if (typeof inner.data.message === 'string' && inner.data.message.trim()) return inner.data.message;
        if (typeof inner.data.text === 'string' && inner.data.text.trim()) return inner.data.text;
      }
    }

    if (typeof msg.text === 'string' && msg.text.trim()) return msg.text;
    const readable = formatStructuredFields(c ?? msg, '');
    return readable || '（无内容）';
  }

  function extractChatAttachments(msg, sid, text, attIndex) {
    const out = [];
    const seen = new Set();
    const resolvePath = (rawRef) => {
      if (!rawRef || !attIndex) return null;
      return attIndex[rawRef]
        || attIndex['happy-file:' + sid + '/' + rawRef]
        || attIndex['sessions/' + sid + '/attachments/' + rawRef + '.enc']
        || attIndex['sessions/' + sid + '/attachments/' + rawRef]
        || null;
    };
    const pushAtt = (ref, name) => {
      const key = String(ref || '');
      if (!key || seen.has(key)) return;
      seen.add(key);
      out.push({ ref: key, name: name || key.split('/').pop() || 'attachment', path: resolvePath(key) });
    };
    const env = extractSessionEnvelope(msg.content);
    if (env && env.ev && env.ev.t === 'file' && env.ev.ref) {
      pushAtt(env.ev.ref, env.ev.name);
    }
    const textStr = String(text || '');
    const re = /happy-file:([A-Za-z0-9._-]+\\/[A-Za-z0-9._-]+)/g;
    let m;
    while ((m = re.exec(textStr)) !== null) {
      pushAtt('happy-file:' + m[1], m[1].split('/').pop());
    }
    return out;
  }

  function renderSummary() {
    const m = state.manifest;
    const omissions = readJson('omissions.json', {});
    const card = $('summaryCard');
    const summaryNodes = [
      el('div', { className: 'row' }, [
        el('strong', { textContent: '归档已通过全量 SHA-256 校验' }),
        el('span', { className: 'badge', textContent: 'ID: ' + m.archiveId }),
        el('span', { className: 'muted', textContent: '导出时间：' + m.exportedAt + ' · 来源：' + m.sourceServer }),
      ]),
      el('p', {
        className: 'muted',
        textContent: 'Dots: ' + m.counts.dots + ' · 随记: ' + m.counts.plans + ' · Dot记忆: ' + m.counts.dotMemories
          + ' · 用户记忆: ' + m.counts.userMemories + ' · 会话: ' + m.counts.sessions + ' · 消息: ' + m.counts.messages
          + ' · 附件: ' + m.counts.attachments + ' · 任务历史: ' + m.counts.tasks + ' · 遗漏项: ' + m.counts.omissions,
      }),
    ];
    if (m.counts.omissions > 0) {
      summaryNodes.push(el('div', {
        className: 'warn',
        textContent: '本归档记录了 ' + m.counts.omissions + ' 项遗漏或未覆盖项（如离线宿主、缺失附件或未推送代码），请点击「遗漏与风险清单」标签逐项核对。',
      }));
    }
    if (Array.isArray(omissions.externalCredentialsToRotate) && omissions.externalCredentialsToRotate.length > 0) {
      summaryNodes.push(el('div', {
        className: 'muted',
        textContent: '安全提示：本归档不包含执行凭据秘密值；迁入新站后请重新授权 Worker 与模型。',
      }));
    }
    card.replaceChildren(...summaryNodes);
  }

  function renderTabs() {
    const tabs = [
      ['plans', '随记（含原文跳转）'],
      ['memories', '两层记忆（含删除/过期）'],
      ['dots', 'Dots 与职责偏好'],
      ['chats', '只读聊天历史'],
      ['attachments', '附件原件'],
      ['tasks', '只读冻结任务'],
      ['omissions', '遗漏与风险清单'],
    ];
    const bar = $('tabBar');
    bar.replaceChildren(...tabs.map(([id, label]) => el('button', {
      type: 'button',
      className: 'tab' + (activeTab === id ? ' active' : ''),
      textContent: label,
      onclick: () => { activeTab = id; highlightTarget = null; renderTabs(); renderPane(); },
    })));
  }

  function renderPane() {
    const pane = $('contentPane');
    const q = ($('searchBox').value || '').trim().toLowerCase();
    const index = readJson('archive-index.json', { sessions: {}, messages: {}, attachments: {} });
    pane.replaceChildren();

    if (activeTab === 'plans') {
      const plans = readJson('knowledge/plans.json', []);
      const filtered = plans.filter(p => !q || JSON.stringify(p).toLowerCase().includes(q));
      if (!filtered.length) { pane.appendChild(el('p', { className: 'muted', textContent: '暂无匹配随记。' })); return; }
      for (const entry of filtered) {
        const item = entry.item || entry;
        const src = item.source;
        const actions = [];
        if (src) {
          const sessionPath = index.sessions && index.sessions[src.sessionId];
          actions.push(el('button', {
            type: 'button',
            className: 'secondary',
            textContent: sessionPath ? '跳转离线原文 (' + src.sessionId + '/' + src.id + ')' : '原文会话未包含在归档中',
            onclick: () => {
              if (!sessionPath) return;
              activeTab = 'chats';
              highlightTarget = { sessionId: src.sessionId, messageId: src.id };
              renderTabs();
              renderPane();
            },
          }));
          if (Array.isArray(src.attachments)) {
            for (const att of src.attachments) {
              const attPath = index.attachments && index.attachments[att.ref];
              actions.push(el('button', {
                type: 'button',
                className: 'secondary',
                textContent: attPath ? '保存关联附件：' + (att.name || att.ref) : '缺失附件：' + (att.name || att.ref),
                onclick: () => { if (attPath) downloadEntry(attPath, att.name); },
              }));
            }
          }
        }
        pane.appendChild(el('div', { className: 'item' }, [
          el('div', { className: 'row' }, [
            el('span', { className: 'badge', textContent: entry.scope === 'global' ? '全局随记' : 'Dot 随记' }),
            el('strong', { textContent: item.title || '无标题随记' }),
            el('span', { className: 'muted', textContent: 'UUID: ' + item.id }),
          ]),
          src && src.excerpt && el('div', { className: 'muted', textContent: '独立原文摘录：' + src.excerpt }),
          actions.length > 0 && el('div', { className: 'row', style: 'margin-top:8px;' }, actions),
          el('pre', { textContent: item.body || '' }),
        ]));
      }
      return;
    }

    if (activeTab === 'memories') {
      const dotMems = readJson('knowledge/memories-dot.json', []);
      const userData = readJson('knowledge/memories-user.json', { entries: [] });
      const rows = [
        ...dotMems.map(m => ({ scope: 'dot', dotName: m.dotName, dotId: m.dotId, entry: m.entry })),
        ...(userData.entries || []).map(e => ({ scope: 'user', dotName: '用户级共享记忆', dotId: null, entry: e })),
      ].filter(r => !q || JSON.stringify(r).toLowerCase().includes(q));
      if (!rows.length) { pane.appendChild(el('p', { className: 'muted', textContent: '暂无匹配记忆。' })); return; }
      for (const r of rows) {
        const e = r.entry;
        const latest = e.status === 'active' && Array.isArray(e.versions) ? e.versions[e.versions.length - 1] : null;
        const expired = Boolean(latest && latest.expiresAt && Date.parse(latest.expiresAt) <= Date.now());
        const statusClass = e.status === 'deleted' ? 'deleted' : (expired ? 'expired' : '');
        const statusLabel = e.status === 'deleted' ? '已删除墓碑' : (expired ? '已过期' : '有效');
        pane.appendChild(el('div', { className: 'item' }, [
          el('div', { className: 'row' }, [
            el('span', { className: 'badge', textContent: r.scope === 'user' ? '用户级记忆' : ('Dot 记忆 · ' + r.dotName) }),
            el('span', { className: 'badge ' + statusClass, textContent: statusLabel + ' · rev ' + e.revision }),
            el('strong', { textContent: e.status === 'active' ? e.key : ('[已删除] ' + e.keyDigest) }),
          ]),
          latest && latest.expiresAt && el('div', { className: 'muted', textContent: '过期时间：' + latest.expiresAt }),
          el('pre', { textContent: e.status === 'active' ? JSON.stringify(latest ? latest.value : null, null, 2) : JSON.stringify(e.tombstone || { deleted: true }, null, 2) }),
        ]));
      }
      return;
    }

    if (activeTab === 'dots') {
      const dots = readJson('knowledge/dots.json', []);
      const prefs = readJson('knowledge/preferences.json', {});
      pane.appendChild(el('div', { className: 'item' }, [
        el('h3', { textContent: '账号全局指令 / 接单指令 / 派活偏好（导入后需重新确认执行权限）' }),
        el('pre', { textContent: JSON.stringify(prefs, null, 2) }),
      ]));
      for (const dot of dots.filter(d => !q || JSON.stringify(d).toLowerCase().includes(q))) {
        pane.appendChild(el('div', { className: 'item' }, [
          el('div', { className: 'row' }, [
            el('strong', { textContent: dot.name }),
            el('span', { className: 'badge', textContent: dot.status }),
            el('span', { className: 'muted', textContent: 'Dot UUID: ' + dot.id }),
          ]),
          el('pre', { textContent: '职责：\\n' + (dot.instruction || '') + (dot.workerInstruction ? '\\n\\n本 Dot 接单指令：\\n' + dot.workerInstruction : '') }),
        ]));
      }
      return;
    }

    if (activeTab === 'chats') {
      const sessionPaths = Array.from(state.files.keys()).filter(k => k.startsWith('history/sessions/') && k.endsWith('.jsonl')).sort();
      for (const sp of sessionPaths) {
        const sid = sp.slice('history/sessions/'.length, -'.jsonl'.length);
        if (highlightTarget && highlightTarget.sessionId && highlightTarget.sessionId !== sid) continue;
        const lines = new TextDecoder().decode(state.files.get(sp)).split('\\n').filter(Boolean);
        const matched = lines.map(l => { try { return JSON.parse(l); } catch { return { raw: l }; } })
          .filter(m => !q || JSON.stringify(m).toLowerCase().includes(q));
        if (!matched.length && q) continue;
        const visible = (() => {
          if (matched.length <= 200) return matched;
          const hitIndex = highlightTarget && highlightTarget.messageId
            ? matched.findIndex(m => m.id === highlightTarget.messageId)
            : -1;
          if (hitIndex >= 200) {
            const start = Math.max(0, hitIndex - 50);
            return matched.slice(start, start + 200);
          }
          return matched.slice(0, 200);
        })();
        const items = visible.map(msg => {
          const isHit = highlightTarget && highlightTarget.messageId && msg.id === highlightTarget.messageId;
          const env = extractSessionEnvelope(msg.content);
          const rawRole = (env && env.role) || msg.role || '';
          const roleLabel = rawRole === 'user' ? '用户' : rawRole === 'agent' ? '助手' : rawRole;
          const authorNote = env && env.author && env.author.name ? ' (' + env.author.name + ')' : '';
          const header = (isHit ? '★ 原文定位 · ' : '')
            + 'seq=' + (msg.seq ?? '')
            + (roleLabel ? ' · ' + roleLabel + authorNote : '')
            + ' · id=' + (msg.id ?? '')
            + (msg.createdAt ? ' · ' + msg.createdAt : '');
          const bodyText = formatChatMessage(msg);
          const msgAtts = extractChatAttachments(msg, sid, bodyText, index.attachments || {});
          const attButtons = msgAtts.map(att => el('button', {
            type: 'button',
            className: 'secondary',
            textContent: att.path ? '保存附件：' + att.name : '缺失附件：' + att.name,
            onclick: () => { if (att.path) downloadEntry(att.path, att.name); },
          }));
          return el('div', { className: 'item', style: isHit ? 'border-color:#2563eb;background:#eff6ff;' : '' }, [
            el('div', { className: 'muted', textContent: header }),
            attButtons.length > 0 && el('div', { className: 'row', style: 'margin-top:6px;' }, attButtons),
            el('pre', { textContent: bodyText }),
          ]);
        });
        pane.appendChild(el('div', { className: 'item' }, [
          el('h3', { textContent: '只读会话：' + sid + '（' + matched.length + ' 条消息）' }),
          ...items,
        ]));
      }
      return;
    }

    if (activeTab === 'attachments') {
      const attMap = index.attachments || {};
      const entries = Object.entries(attMap).filter(([ref, p]) => !q || ref.toLowerCase().includes(q) || String(p).toLowerCase().includes(q));
      if (!entries.length) { pane.appendChild(el('p', { className: 'muted', textContent: '归档中没有附件原件。' })); return; }
      for (const [ref, archivePath] of entries) {
        const bytes = state.files.get(archivePath);
        pane.appendChild(el('div', { className: 'item row' }, [
          el('div', { style: 'flex:1;' }, [
            el('strong', { textContent: archivePath.split('/').pop() || archivePath }),
            el('div', { className: 'muted', textContent: ref + ' · ' + (bytes ? bytes.length : 0) + ' bytes' }),
          ]),
          el('button', { type: 'button', textContent: '保存原件', onclick: () => downloadEntry(archivePath) }),
        ]));
      }
      return;
    }

    if (activeTab === 'tasks') {
      const tasks = readJson('history/tasks.json', []);
      for (const t of tasks.filter(x => !q || JSON.stringify(x).toLowerCase().includes(q))) {
        pane.appendChild(el('div', { className: 'item' }, [
          el('div', { className: 'row' }, [
            el('span', { className: 'badge frozen', textContent: '只读冻结 · ' + (t.frozenDisplayStatus || t.status) }),
            el('strong', { textContent: t.title || t.id }),
            el('span', { className: 'muted', textContent: 'Dot: ' + t.dotId }),
          ]),
          el('pre', { textContent: (t.instruction || '') + (t.result ? '\\n\\n--- 回执 ---\\n' + t.result : '') }),
        ]));
      }
      return;
    }

    if (activeTab === 'omissions') {
      const omissions = readJson('omissions.json', {});
      pane.appendChild(el('div', { className: 'item' }, [
        el('h3', { textContent: '缺失清单、离线宿主、Worker 本地代码风险与需轮换外部凭据' }),
        el('pre', { textContent: JSON.stringify(omissions, null, 2) }),
      ]));
    }
  }

  $('searchBox').addEventListener('input', () => { if (state) renderPane(); });
  $('unlockBtn').addEventListener('click', async () => {
    const file = $('fileInput').files && $('fileInput').files[0];
    const pass = $('passInput').value;
    if (!file || !pass) {
      $('statusMsg').className = 'err';
      $('statusMsg').textContent = '请先选择 .hpa 归档文件并输入口令。';
      return;
    }
    $('unlockBtn').disabled = true;
    $('statusMsg').className = 'muted';
    $('statusMsg').textContent = '正在本地派生密钥、认证解密并校验全部文件 SHA-256…';
    try {
      state = await decryptArchiveFile(file, pass);
      $('statusMsg').className = 'ok';
      $('statusMsg').textContent = '解锁与全量校验通过（共 ' + state.manifest.files.length + ' 个文件）。';
      $('viewer').hidden = false;
      renderSummary();
      renderTabs();
      renderPane();
    } catch (err) {
      $('statusMsg').className = 'err';
      $('statusMsg').textContent = '解锁失败：' + (err && err.message ? err.message : String(err));
      $('viewer').hidden = true;
      state = null;
    } finally {
      $('unlockBtn').disabled = false;
    }
  });
})();
</script>
</body>
</html>
`;
}

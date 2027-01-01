import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const assets = new URL('../../packages/happy-app/src-tauri/win-shell-ui/', import.meta.url);
const read = name => readFileSync(new URL(name, assets), 'utf8');
const flush = () => new Promise(resolve => setImmediate(resolve));

describe('Windows trusted update panel', () => {
  it('requires a verified update, passes only the build to Rust and displays a failed download', async () => {
    const fields = {};
    for (const match of read('control.html').matchAll(/id="([^"]+)"/g)) {
      const classes = new Set();
      fields[match[1]] = {
        dataset: {}, classes, scrollIntoView() {},
        classList: { add: c => classes.add(c), remove: c => classes.delete(c),
          toggle: (c, active) => active ? classes.add(c) : classes.delete(c) },
        addEventListener(type, fn) { this[type] = fn; },
      };
    }
    let update = { status: 'untrusted', message: '签名无效' };
    const events = {};
    const invoke = vi.fn(async (cmd, args) => {
      if (cmd === 'plugin:event|listen') events[args.event] = args.handler;
      if (cmd === 'check_for_updates') return update;
      if (cmd === 'get_desktop_status') return { config: {runtimeMode:'windows', installedBuildNumber: 11}, connection:'online' };
      if (cmd === 'install_update') throw 'SHA-256 不匹配';
    });
    runInNewContext(read('control.js'), {
      window: { __TAURI_INTERNALS__: { invoke, transformCallback: fn => fn } },
      document: { getElementById: id => fields[id] },
    });
    await flush();
    expect(fields.btnInstallUpdate.classes.has('hidden')).toBe(true);
    expect(fields.updateMessage.textContent).toContain('签名无效');
    expect(fields.currentBuild.textContent).toContain('11');
    const status = activeCount => events['desktop:status-updated']({payload: {
      config: {runtimeMode:'windows', installedBuildNumber:11}, connection:'online',
      activeTasks: {activeCount, daemonSessionCount:1},
    }});
    status(1);
    expect(fields.stTasks.textContent).toBe('1');
    status(0);
    expect(fields.stTasks.textContent).toBe('0');
    expect(invoke.mock.calls.filter(([cmd]) => cmd === 'get_desktop_status')).toHaveLength(1);
    update = {status:'update_available', latestBuild:12, latestVersion:'0.5.0', message:'已验证'};
    events['desktop:trigger-update-check']();
    await flush();
    expect(fields.btnInstallUpdate.classes.has('hidden')).toBe(false);
    await fields.btnInstallUpdate.click();
    expect(invoke).toHaveBeenCalledWith('install_update', {build:12});
    expect(fields.updateMessage.textContent).toContain('SHA-256');
    expect(fields.btnInstallUpdate.disabled).toBe(false);
  });
});

import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { readSessionFilePreview } from './readSessionFilePreview';

it.skipIf(process.platform !== 'linux')('reads exact text inside the session and confines every opened path', async () => {
    const root = await mkdtemp(join(tmpdir(), 'happy-text-preview-'));
    try {
        const project = join(root, 'project');
        await mkdir(join(project, '.internal'), { recursive: true });
        await writeFile(join(project, 'DEPLOY.md'), '# Test\r\n  <script>fixture</script>\r\n');
        await writeFile(join(project, 'report.json'), '');
        await writeFile(join(project, '.internal', 'report.json'), '{}');
        await writeFile(join(root, 'foreign.json'), '{"test":true}');
        await writeFile(join(project, 'oversize.md'), Buffer.alloc(512 * 1024 + 1));
        await symlink(join(root, 'foreign.json'), join(project, 'link.json'));
        await symlink(root, join(project, 'elsewhere'));
        const read = (path: string) => readSessionFilePreview(project, { path });
        await expect(read(join(project, 'DEPLOY.md'))).resolves.toEqual({
            ok: true, name: 'DEPLOY.md', text: '# Test\r\n  <script>fixture</script>\r\n',
        });
        await expect(read('report.json')).resolves.toEqual({ ok: true, name: 'report.json', text: '' });
        await expect(read('missing.md')).resolves.toEqual({ ok: false, status: 'missing' });
        for (const path of ['../foreign.json', join(root, 'foreign.json'), 'elsewhere/foreign.json',
            'link.json', '.internal/report.json', 'oversize.md', 'notes.txt', 'dir/../DEPLOY.md']) {
            await expect(read(path)).resolves.toEqual({ ok: false, status: 'denied' });
        }
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

"""Remove development files from the isolated Windows staging tree only."""
import sys
from pathlib import Path


def redundant(path):
    parts = path.parts
    name = path.name.lower()
    # Never remove skills, runtime templates, native launchers, notices or licenses.
    if 'skills' in parts or name.startswith(('license', 'licence', 'notice', 'copying')):
        return False
    if name.endswith(('.d.ts', '.d.mts', '.d.cts', '.js.map', '.mjs.map', '.cjs.map', '.js.flow')):
        return True
    if parts[:1] == ('node_modules',):
        return (name in {'readme', 'readme.md', 'changelog.md', 'history.md', 'contributing.md',
                         '.npmignore', '.eslintrc', 'tsconfig.json', '.editorconfig', '.travis.yml'}
                or bool(set(parts[:-1]) & {'.github', '__tests__', '__mocks__', 'benchmarks', 'examples', 'docs'})
                or name.endswith(('.test.js', '.test.ts', '.spec.ts', '.spec.js')))
    if parts[:3] == ('packages', 'happy-cli', 'scripts'):
        return ('fixtures' in parts or '__tests__' in parts or name.endswith(('.test.ts', '.test.mjs', '.sh'))
                or name.startswith(('bench-', 'build-', 'test-', 'probe-', 'bundle-', 'verify-', 'smoke-'))
                or name == 'install-local.cjs')
    return False


if __name__ == '__main__':
    root = Path(sys.argv[1])
    if root.name != 'worker-win' or not (root / 'worker-bootstrap.mjs').is_file():
        raise SystemExit('Not a staged Windows Worker')
    removed = size = 0
    for path in root.rglob('*'):
        if path.is_file() and redundant(path.relative_to(root)):
            removed += 1
            size += path.stat().st_size
            path.unlink()
    print(f'[win-pkg] Pruned {removed} development files ({size} bytes)')

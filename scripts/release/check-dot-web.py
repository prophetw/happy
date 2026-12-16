"""Reject old or incomplete external Web exports before building the standalone image."""
from pathlib import Path
import sys
sys.path.insert(0, str(Path(__file__).resolve().parent))
from artifacts import entry, require

root = Path(sys.argv[1])
require(not any(f.is_symlink() for f in root.rglob('*')), 'Linked files in Web export')
entry((root / 'index.html').read_bytes(), lambda name: (root / name).read_bytes(), sys.argv[2], '/')

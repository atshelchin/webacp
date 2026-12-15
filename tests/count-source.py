"""Compare physical lines with 4b4d4d1, including non-ignored new sources."""
import collections
import os
import re
import subprocess
from pathlib import Path

os.chdir(Path(__file__).resolve().parent.parent)
BASE = '4b4d4d1'
SUFFIXES = set('.rs .ts .svelte .js .mjs .html .ps1 .sh .py .css'.split())
EXCLUDED = re.compile(
    r'(^|/)(tests?|examples|fixtures|benches|e2e)/|(?:\.test|/tests)\.(?:rs|ts|mjs|js)|\.gen\.js$'
    r'|/pages/channel/(harness|security|terminals|wire)\.rs$'
)
INLINE_TESTS = re.compile(br'(?m)^#\[cfg\([^\n]*\btest\b[^\n]*\)\]\s*(?=mod tests\s*\{)')


def files(*args):
    paths = subprocess.check_output(['git', *args, '-z']).decode().split('\0')
    return {p for p in paths if Path(p).suffix in SUFFIXES}


changed = files('diff', BASE, '--name-only')
for version, paths in [(BASE, files('ls-tree', '-r', '--name-only', BASE)),
                       ('worktree', files('ls-files', '-co', '--exclude-standard'))]:
    lines = collections.Counter()
    for path in paths:
        if version == BASE and path in changed:
            data = subprocess.check_output(['git', 'show', BASE + ':' + path])
        elif Path(path).is_file():
            data = Path(path).read_bytes()
        else:
            continue
        lines['all'] += data.count(b'\n')
        if EXCLUDED.search(path):
            continue
        if path.endswith('.rs'):
            data = INLINE_TESTS.split(data, maxsplit=1)[0]
        size = data.count(b'\n')
        lines['production'] += size
        lines['/'.join(path.split('/')[:2])] += size
    print(version, dict(lines.most_common()))

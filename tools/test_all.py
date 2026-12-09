#!/usr/bin/env python3
"""Run full Consigliere validation: leak scan + brain suite + runtime offline suite."""
from __future__ import annotations

import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def run(label: str, cmd: list[str], cwd: Path) -> None:
    print(f'\n=== {label} ===', flush=True)
    proc = subprocess.run(cmd, cwd=str(cwd))
    if proc.returncode != 0:
        raise SystemExit(proc.returncode)


def main() -> int:
    run('1. Leak & Secret Scan', [sys.executable, 'tools/leak_scan.py'], ROOT)
    brain = ROOT / 'brain'
    if not (brain / 'node_modules').exists():
        run('2a. Install brain dependencies', ['npm', 'ci', '--ignore-scripts'], brain)
    run('2b. Brain unit tests', ['npm', 'test'], brain)
    run('2c. Brain lint', ['node', 'scripts/brain-lint.mjs'], brain)
    run('2d. Brain health (new-instance mode)', ['npm', 'run', '-s', 'health'], brain)
    run('3. Runtime offline tests', [sys.executable, 'runtime/tools/test_offline.py'], ROOT)
    print('\nAll Consigliere checks passed!', flush=True)
    return 0


if __name__ == '__main__':
    raise SystemExit(main())

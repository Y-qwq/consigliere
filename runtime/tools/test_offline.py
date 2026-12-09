#!/usr/bin/env python3
"""Run consigliere runtime offline validation in an isolated temporary copy.

Works on both macOS and Linux with zero network access and zero writes to ~/.siri:
- Copies tracked regular files into a disposable temp directory.
- Runs with a sanitized environment and temporary HOME.
- Executes the Slack Harness Node test suite (slack/ingress/tests/run.mjs).
- Checks syntax of every tracked .mjs and .py file.
"""
from __future__ import annotations

import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time

ROOT = Path(__file__).resolve().parents[1]


def tracked_files() -> list[str]:
    try:
        out = subprocess.check_output(['git', '-C', str(ROOT), 'ls-files', '-z', '--', '.'], stderr=subprocess.DEVNULL)
        files = [p.decode() for p in out.split(b'\0') if p]
        if files:
            return files
    except Exception:
        pass
    skip = {'.git', 'node_modules', '__pycache__'}
    return [
        str(p.relative_to(ROOT))
        for p in sorted(ROOT.rglob('*'))
        if p.is_file() and not any(part in skip for part in p.parts)
    ]


def copy_tracked_tree(dest: Path) -> int:
    count = 0
    for rel in tracked_files():
        src = ROOT / rel
        if not src.is_file() or src.is_symlink():
            continue
        target = dest / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, target)
        count += 1
    return count


def clean_env(temp_home: Path) -> dict[str, str]:
    env = {
        'PATH': os.environ.get('PATH', '/usr/bin:/bin'),
        'HOME': str(temp_home),
        'TMPDIR': str(temp_home / 'tmp'),
        'LANG': 'C.UTF-8',
        'SIRI_ENABLE_SEND': '0',
    }
    (temp_home / 'tmp').mkdir(parents=True, exist_ok=True)
    return env


def run_syntax_checks(tree: Path, env: dict[str, str]) -> dict:
    errors: list[str] = []
    counts = {'python': 0, 'javascript': 0}
    for path in sorted(tree.rglob('*')):
        if not path.is_file():
            continue
        rel = str(path.relative_to(tree))
        if path.suffix == '.py':
            try:
                compile(path.read_bytes(), rel, 'exec')
                counts['python'] += 1
            except SyntaxError as exc:
                errors.append(f'{rel}: {exc}')
        elif path.suffix == '.mjs':
            proc = subprocess.run(
                ['node', '--check', str(path)],
                env=env,
                text=True,
                capture_output=True,
                timeout=20,
            )
            counts['javascript'] += 1
            if proc.returncode != 0:
                errors.append(f'{rel}: {(proc.stderr or proc.stdout).strip()}')
    return {
        'suite': 'syntax',
        'counts': counts,
        'errors': errors,
        'exit_code': 1 if errors else 0,
    }


def run_ingress_suite(tree: Path, env: dict[str, str]) -> dict:
    started = time.monotonic()
    proc = subprocess.run(
        ['node', 'slack/ingress/tests/run.mjs'],
        cwd=str(tree),
        env=env,
        text=True,
        capture_output=True,
        timeout=120,
    )
    elapsed = round(time.monotonic() - started, 3)
    row: dict = {
        'suite': 'slack-ingress',
        'exit_code': proc.returncode,
        'duration_seconds': elapsed,
    }
    if proc.returncode == 0:
        try:
            row['details'] = json.loads(proc.stdout)
        except json.JSONDecodeError:
            row['exit_code'] = 1
            row['failure_output'] = (proc.stdout + proc.stderr)[-8000:]
    else:
        row['failure_output'] = (proc.stdout + proc.stderr)[-8000:]
    return row


def main() -> int:
    with tempfile.TemporaryDirectory(prefix='consigliere runtime-offline-') as tmp:
        tmp_path = Path(tmp)
        tree = tmp_path / 'archive'
        fake_home = tmp_path / 'home'
        tree.mkdir()
        fake_home.mkdir()
        copied = copy_tracked_tree(tree)
        env = clean_env(fake_home)

        ingress = run_ingress_suite(tree, env)
        syntax = run_syntax_checks(tree, env)
        ok = ingress['exit_code'] == 0 and syntax['exit_code'] == 0
        report = {
            'ok': ok,
            'copied_files': copied,
            'suites': [ingress, syntax],
        }
        print(json.dumps(report, indent=2))
        return 0 if ok else 1


if __name__ == '__main__':
    sys.exit(main())

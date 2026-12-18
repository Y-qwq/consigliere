#!/usr/bin/env python3
"""Sync generic scripts and docs between a private instance and the Consigliere template.

Usage (sync runtime & brain generic files from private instances into this template):
  python3 tools/sync_upstream.py \
    --brain /path/to/private-brain \
    --runtime /path/to/private-runtime \
    --replace "OwnerName=Owner" \
    --replace "CompanyName=ExampleOrg" \
    --replace "owner/private-runtime=example-owner/consigliere-instance"

Then automatically runs `python3 tools/test_all.py` (leak scan + Brain + Runtime tests).
Use `--dry-run` to preview changed files without writing.
"""
from __future__ import annotations

import argparse
import difflib
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

BRAIN_SYNC_FILES = [
    'scripts/brain-accuracy.mjs',
    'scripts/brain-daily.mjs',
    'scripts/brain-health.mjs',
    'scripts/brain-lint.mjs',
    'scripts/brain-qa.mjs',
    'scripts/brain-recall.mjs',
    'scripts/brain-views.mjs',
]

RUNTIME_SYNC_MAP = [
    ('slack/ingress/payload/bridge.mjs', 'runtime/slack/ingress/payload/bridge.mjs'),
    ('slack/ingress/payload/feishu-meeting.mjs', 'runtime/slack/ingress/payload/feishu-meeting.mjs'),
    ('slack/ingress/payload/guard-cli.mjs', 'runtime/slack/ingress/payload/guard-cli.mjs'),
    ('slack/ingress/payload/guard.mjs', 'runtime/slack/ingress/payload/guard.mjs'),
    ('slack/ingress/payload/item-cli.mjs', 'runtime/slack/ingress/payload/item-cli.mjs'),
    ('slack/ingress/payload/items.mjs', 'runtime/slack/ingress/payload/items.mjs'),
    ('slack/ingress/payload/multica.mjs', 'runtime/slack/ingress/payload/multica.mjs'),
    ('slack/ingress/payload/owner-channel.mjs', 'runtime/slack/ingress/payload/owner-channel.mjs'),
    ('slack/ingress/payload/slack-cli.mjs', 'runtime/slack/ingress/payload/slack-cli.mjs'),
    ('slack/ingress/tests/feishu-meeting.test.mjs', 'runtime/slack/ingress/tests/feishu-meeting.test.mjs'),
    ('slack/ingress/tests/guard.test.mjs', 'runtime/slack/ingress/tests/guard.test.mjs'),
    ('slack/ingress/tests/items.test.mjs', 'runtime/slack/ingress/tests/items.test.mjs'),
    ('slack/ingress/tests/ledger.test.mjs', 'runtime/slack/ingress/tests/ledger.test.mjs'),
    ('slack/ingress/tests/multica.test.mjs', 'runtime/slack/ingress/tests/multica.test.mjs'),
    ('slack/ingress/tests/run.mjs', 'runtime/slack/ingress/tests/run.mjs'),
    ('slack/ingress/tests/slack-cli.test.mjs', 'runtime/slack/ingress/tests/slack-cli.test.mjs'),
    ('slack/ingress/LEDGER.md', 'runtime/slack/ingress/LEDGER.md'),
]

RUNTIME_SKILL_CANDIDATES = [
    'candidates/multica/skills/siri/SKILL.md',
    'multica/skills/assistant/SKILL.md',
]


def parse_replacements(items: list[str]) -> list[tuple[str, str]]:
    pairs: list[tuple[str, str]] = []
    for raw in items:
        if '=' not in raw:
            raise SystemExit(f'Invalid --replace (expected OLD=NEW): {raw}')
        old, new = raw.split('=', 1)
        if not old:
            raise SystemExit(f'Invalid --replace (empty OLD): {raw}')
        pairs.append((old, new))
    return pairs


def apply_replacements(text: str, pairs: list[tuple[str, str]]) -> str:
    for old, new in pairs:
        text = text.replace(old, new)
    return text


def sync_pair(src: Path, dst: Path, pairs: list[tuple[str, str]], dry_run: bool) -> str:
    if not src.is_file():
        return 'missing'
    incoming = apply_replacements(src.read_text(encoding='utf-8'), pairs)
    current = dst.read_text(encoding='utf-8') if dst.is_file() else ''
    if incoming == current:
        return 'unchanged'
    if dry_run:
        diff = list(difflib.unified_diff(
            current.splitlines(), incoming.splitlines(),
            fromfile=str(dst.relative_to(ROOT)), tofile=str(src), lineterm='', n=1,
        ))
        print(f'[dry-run] WOULD UPDATE {dst.relative_to(ROOT)} ({len(diff)} diff lines)')
    else:
        dst.parent.mkdir(parents=True, exist_ok=True)
        dst.write_text(incoming, encoding='utf-8')
        print(f'[updated] {dst.relative_to(ROOT)}')
    return 'updated'


def main() -> int:
    parser = argparse.ArgumentParser(description='Sync generic files from private instances into Consigliere.')
    parser.add_argument('--brain', type=Path, help='Path to a private Brain checkout')
    parser.add_argument('--runtime', type=Path, help='Path to a private Runtime checkout')
    parser.add_argument('--replace', action='append', default=[], help='Sanitization rule OLD=NEW (repeatable, applied in order)')
    parser.add_argument('--dry-run', action='store_true', help='Show what would change without writing')
    parser.add_argument('--skip-verify', action='store_true', help='Skip running tools/test_all.py after sync')
    args = parser.parse_args()

    if not args.brain and not args.runtime:
        parser.error('Provide at least one of --brain or --runtime')

    pairs = parse_replacements(args.replace)
    counts = {'updated': 0, 'unchanged': 0, 'missing': 0}

    if args.brain:
        brain_root = args.brain.expanduser().resolve()
        for rel in BRAIN_SYNC_FILES:
            status = sync_pair(brain_root / rel, ROOT / 'brain' / rel, pairs, args.dry_run)
            counts[status] += 1

    if args.runtime:
        rt_root = args.runtime.expanduser().resolve()
        for src_rel, dst_rel in RUNTIME_SYNC_MAP:
            status = sync_pair(rt_root / src_rel, ROOT / dst_rel, pairs, args.dry_run)
            counts[status] += 1
        for cand in RUNTIME_SKILL_CANDIDATES:
            if (rt_root / cand).is_file():
                status = sync_pair(rt_root / cand, ROOT / 'runtime/multica/skills/assistant/SKILL.md', pairs, args.dry_run)
                counts[status] += 1
                break

    print(f"\nSync summary: updated={counts['updated']}, unchanged={counts['unchanged']}, missing={counts['missing']}")

    if not args.dry_run and not args.skip_verify:
        proc = subprocess.run([sys.executable, 'tools/test_all.py'], cwd=str(ROOT))
        return proc.returncode
    return 0


if __name__ == '__main__':
    raise SystemExit(main())

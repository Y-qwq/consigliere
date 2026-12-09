#!/usr/bin/env python3
"""Strict leak & secret scanner for the public Consigliere template repo.

Fails with exit code 1 if any scanned file, symlink target, or commit metadata contains:
1. Credential / token patterns (Slack, GitHub, OpenAI, Anthropic, AWS, private keys, JWT, credential URLs, Atlassian).
2. Real Slack user/channel/DM IDs (excluding explicit synthetic test IDs like UFAKE* / U0000*).
3. Real local user home paths (/Users/<name>/, /home/<name>/ except synthetic placeholders).
4. Optional private blocklist terms loaded out-of-repo via --blocklist <json> or CONSIGLIERE_LEAK_BLOCKLIST.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

SECRET_PATTERNS = [
    ('slack_token', re.compile(r'\bxox[baprs]-[0-9A-Za-z-]{10,}\b')),
    ('slack_app_token', re.compile(r'\bxapp-[0-9]+-[A-Za-z0-9-]{10,}\b')),
    ('github_pat', re.compile(r'\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b')),
    ('github_fine_pat', re.compile(r'\bgithub_pat_[A-Za-z0-9_]{20,}\b')),
    ('anthropic_key', re.compile(r'\bsk-ant-[A-Za-z0-9_-]{16,}\b')),
    ('openai_key', re.compile(r'\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b')),
    ('aws_key', re.compile(r'\b(?:AKIA|ASIA)[0-9A-Z]{16}\b')),
    ('private_key', re.compile(r'-----BEGIN (?:RSA |DSA |EC |OPENSSH |ENCRYPTED )?PRIVATE KEY-----')),
    ('atlassian_token', re.compile(r'\bATATT3x[A-Za-z0-9_-]{20,}\b')),
    ('jwt', re.compile(r'\beyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\b')),
    ('slack_webhook', re.compile(r'https://hooks\.slack\.com/services/[A-Za-z0-9/]+')),
    ('credential_url', re.compile(r'https?://[^\s/"\':]+:[^\s/"\'@]+@[^\s/"\']+')),
]

# Real Slack IDs are 9-11 uppercase alphanumerics starting with U/D/C/G/B/W followed by a digit (0-9).
# Allow all-zero placeholders like U00000000000 / U00000000001.
REAL_SLACK_ID = re.compile(r'\b([UDCGBW]0[A-Z0-9]{7,10})\b')
PLACEHOLDER_SLACK_ID = re.compile(r'^[UDCGBW]0{8,}[0-9]$')

# Real local user paths (allow explicit placeholder <you> and synthetic test users).
LOCAL_HOME_PATH = re.compile(r'(?:/Users/|/home/)([A-Za-z0-9._-]+)(?:/|$)')
ALLOWED_HOME_USERS = {'u', 'user', 'alice', 'bob', 'runner'}

SKIP_DIRS = {'.git', 'node_modules', '__pycache__'}


def load_blocklist(path_str: str | None) -> list[tuple[str, re.Pattern]]:
    if not path_str:
        return []
    p = Path(path_str).expanduser()
    if not p.is_file():
        raise FileNotFoundError(f'blocklist not found: {p}')
    data = json.loads(p.read_text(encoding='utf-8'))
    patterns: list[tuple[str, re.Pattern]] = []
    for entry in data.get('patterns', []):
        flags = re.IGNORECASE if entry.get('ignoreCase') else 0
        patterns.append((entry['rule'], re.compile(entry['regex'], flags)))
    return patterns


def list_files(staged_only: bool) -> list[str]:
    if staged_only:
        out = subprocess.check_output(['git', '-C', str(ROOT), 'diff', '--cached', '--name-only', '-z', '--diff-filter=ACM'])
        return [p.decode() for p in out.split(b'\0') if p]
    try:
        out = subprocess.check_output(['git', '-C', str(ROOT), 'ls-files', '-z'])
        tracked = [p.decode() for p in out.split(b'\0') if p]
        if tracked:
            return tracked
    except Exception:
        pass
    files = []
    for p in sorted(ROOT.rglob('*')):
        if (p.is_file() or p.is_symlink()) and not any(part in SKIP_DIRS for part in p.parts):
            files.append(str(p.relative_to(ROOT)))
    return files


def read_target_bytes(rel: str, staged_only: bool) -> tuple[bytes | None, bool]:
    """Returns (raw_bytes, is_symlink). Reads actual git index blob when staged_only=True."""
    if staged_only:
        mode_out = subprocess.check_output(['git', '-C', str(ROOT), 'ls-files', '--stage', '--', rel], text=True).strip()
        is_symlink = mode_out.startswith('120000 ')
        raw = subprocess.check_output(['git', '-C', str(ROOT), 'show', f':{rel}'])
        return raw, is_symlink
    path = ROOT / rel
    if path.is_symlink():
        return os.readlink(path).encode('utf-8', errors='replace'), True
    if not path.is_file():
        return None, False
    return path.read_bytes(), False


def scan_text(rel: str, text: str, blocked: list[tuple[str, re.Pattern]], *, check_slack_ids: bool = True) -> list[dict]:
    findings: list[dict] = []
    for lineno, line in enumerate(text.splitlines(), 1):
        for rule, pat in SECRET_PATTERNS:
            if pat.search(line):
                findings.append({'file': rel, 'line': lineno, 'rule': rule})
        if check_slack_ids:
            for m in REAL_SLACK_ID.finditer(line):
                if not PLACEHOLDER_SLACK_ID.match(m.group(1)):
                    findings.append({'file': rel, 'line': lineno, 'rule': 'real_slack_id', 'match': m.group(1)})
        for m in LOCAL_HOME_PATH.finditer(line):
            user = m.group(1)
            if user not in ALLOWED_HOME_USERS and not user.startswith('<'):
                findings.append({'file': rel, 'line': lineno, 'rule': 'local_home_path', 'match': user})
        for rule, pat in blocked:
            m = pat.search(line)
            if m:
                findings.append({'file': rel, 'line': lineno, 'rule': rule, 'match': m.group(0)})
    return findings


def scan_file(rel: str, staged_only: bool, blocked: list[tuple[str, re.Pattern]]) -> list[dict]:
    findings: list[dict] = []
    # Also scan path name itself against blocked terms.
    for rule, pat in blocked:
        m = pat.search(rel)
        if m:
            findings.append({'file': rel, 'line': 0, 'rule': f'path:{rule}', 'match': m.group(0)})
    raw, is_symlink = read_target_bytes(rel, staged_only)
    if raw is None:
        return findings
    if b'\x00' in raw and not is_symlink:
        return findings
    text = raw.decode('utf-8', errors='replace')
    # Lockfiles contain base64 integrity hashes that can accidentally match Slack ID substrings; still scan secrets/paths/blocklist.
    is_lockfile = rel.endswith('package-lock.json')
    findings.extend(scan_text(rel, text, blocked, check_slack_ids=not is_lockfile))
    return findings


def scan_commits(all_commits: bool, blocked: list[tuple[str, re.Pattern]]) -> list[dict]:
    if not blocked and not all_commits:
        return []
    rev_args = ['--all'] if all_commits else ['HEAD']
    try:
        out = subprocess.check_output(
            ['git', '-C', str(ROOT), 'log', *rev_args, '--format=%H\t%an\t%ae\t%cn\t%ce\t%s'],
            text=True, stderr=subprocess.DEVNULL,
        )
    except Exception:
        return []
    findings: list[dict] = []
    for line in out.splitlines():
        parts = line.split('\t', 5)
        if len(parts) < 6:
            continue
        sha, an, ae, cn, ce, subj = parts
        meta = f'{an} <{ae}> / {cn} <{ce}> | {subj}'
        for rule, pat in blocked:
            m = pat.search(meta)
            if m:
                findings.append({'file': f'commit:{sha[:8]}', 'line': 0, 'rule': f'commit:{rule}', 'match': m.group(0)})
    return findings


def main() -> int:
    parser = argparse.ArgumentParser(description='Scan Consigliere repo or staged index for secrets and leaks.')
    parser.add_argument('--staged', action='store_true', help='Scan git staged index blobs instead of tracked files')
    parser.add_argument('--blocklist', default=os.environ.get('CONSIGLIERE_LEAK_BLOCKLIST'), help='Optional out-of-repo private blocklist JSON')
    parser.add_argument('--all-commits', action='store_true', help='Also scan all git commit metadata (requires --blocklist to check private terms)')
    args = parser.parse_args()

    blocked = load_blocklist(args.blocklist)
    files = list_files(args.staged)
    findings: list[dict] = []
    for rel in files:
        findings.extend(scan_file(rel, args.staged, blocked))
    if not args.staged:
        findings.extend(scan_commits(args.all_commits, blocked))

    report = {
        'scope': 'staged' if args.staged else 'repo',
        'files': len(files),
        'blocklist_rules': len(blocked),
        'findings_count': len(findings),
        'findings': findings[:50],
        'ok': len(findings) == 0,
    }
    print(json.dumps(report, indent=2, ensure_ascii=False))
    return 0 if report['ok'] else 1


if __name__ == '__main__':
    raise SystemExit(main())

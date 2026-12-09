#!/usr/bin/env python3
"""Scan the exact git index without displaying matched values. Standard library only."""
import argparse
import json
from pathlib import PurePosixPath
import re
import subprocess
import sys

PATTERNS = {
    'private-key': rb'-----BEGIN (?:RSA |DSA |EC |OPENSSH |ENCRYPTED )?PRIVATE KEY-----',
    'slack-token': rb'\bxox[baprs]-[A-Za-z0-9-]{16,}',
    'github-token': rb'\b(?:gh[pousr]_[A-Za-z0-9]{24,}|github_pat_[A-Za-z0-9_]{30,})',
    'provider-token': rb'\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{24,}',
    'aws-access-key': rb'\b(?:AKIA|ASIA)[A-Z0-9]{16}\b',
    'slack-webhook': rb'https://hooks\.slack\.com/services/[A-Za-z0-9/]+',
    'jwt': rb'\beyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}',
    'bearer-literal': rb'Bearer [A-Za-z0-9_.-]{30,}',
    'credential-url': rb'https?://[^\s/\x22\x27:]+:[^\s/\x22\x27@]+@[^\s/\x22\x27]+',
}
DENIED = re.compile(r'(^|/)(?:\.env(?:\..*)?|\.npmrc.*|secrets\.json.*|config\.json.*|coding-notify\.json.*|active-tasks\.json.*|watched-threads\.json.*|sent-ts\.json.*|id_rsa.*|id_ed25519.*|[^/]*(?:credentials|cookies)[^/]*|__pycache__|Brain|brain|node_modules|outbox|journals|\.git)(/|$)|\.(?:pyc|pyo|sqlite\w*|db|pem|key|log|jsonl)$')
ASSIGNMENT = re.compile(rb'''(?i)["']?(?:password|passwd|secret|token|api[_-]?key|auth|authorization)["']?\s*[:=]\s*(?:b|r)?["']([^"'\r\n]{8,})["']''')

def git(*args):
    return subprocess.check_output(['git', *args])

def scan():
    findings, count, size = [], 0, 0
    for row in git('ls-files', '--stage', '-z').split(b'\0'):
        if not row:
            continue
        metadata, raw_path = row.split(b'\t', 1)
        mode, oid, stage = metadata.decode().split()
        path = raw_path.decode()
        count += 1
        if stage != '0' or mode not in ('100644', '100755'):
            findings.append({'path': path, 'line': 0, 'rule': 'non-regular-or-unmerged-index-entry'})
            continue
        if DENIED.search(path) and not path.endswith('.example'):
            findings.append({'path': path, 'line': 0, 'rule': 'forbidden-path'})
        if '..' in PurePosixPath(path).parts:
            findings.append({'path': path, 'line': 0, 'rule': 'unsafe-path'})
        data = git('cat-file', 'blob', oid)
        size += len(data)
        if b'\0' in data:
            findings.append({'path': path, 'line': 0, 'rule': 'binary-content'})
        for n, line in enumerate(data.splitlines(), 1):
            for rule, pattern in PATTERNS.items():
                match = re.search(pattern, line)
                # Intentional invalid credential URL tests use reserved .invalid hosts.
                if match and not (rule == 'credential-url' and b'.invalid' in match.group()):
                    findings.append({'path': path, 'line': n, 'rule': rule})
            for match in ASSIGNMENT.finditer(line):
                value = match.group(1)
                # Only explicit synthetic markers and explanatory/code expressions.
                if (re.search(rb'(?i)fixture|fake|example|replace|placeholder|redacted|sentinel', value)
                        or b' ' in value or b'${' in value or b'\\' in value
                        or (value.startswith(b'//') and value.endswith(b':_authToken'))):
                    continue
                findings.append({'path': path, 'line': n, 'rule': 'review-literal-credential'})
    return {'scope': 'git index blobs', 'files': count, 'bytes': size,
            'findings_count': len(findings), 'findings': findings, 'ok': not findings}

if __name__ == '__main__':
    argparse.ArgumentParser(description=__doc__).parse_args()
    result = scan()
    print(json.dumps(result, indent=2))
    sys.exit(0 if result['ok'] else 1)

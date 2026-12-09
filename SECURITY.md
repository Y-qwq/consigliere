# Security Policy

## Scope & Privacy Model

Consigliere is an open-source template repository. **Never** commit personal memories, real Slack/GitHub/API credentials, internal company IDs, or private chat transcripts to a public fork or pull request.

- Run `python3 tools/leak_scan.py --staged` (and `python3 tools/test_all.py`) before committing or publishing changes.
- Maintainers can supply an out-of-repo private blocklist via `CONSIGLIERE_LEAK_BLOCKLIST` or `--blocklist <path>` without storing private terms in the repository.

## Reporting a Vulnerability or Accidental Exposure

If you discover a security vulnerability or an accidental exposure of private data in this repository:

1. **Do not** open a public GitHub issue with sensitive details.
2. Use GitHub's private Security Advisory flow (Repository → **Security** → **Advisories** → **Report a vulnerability**) or email the maintainer privately (`yezijunqwq@gmail.com`).
3. Include steps to reproduce or the affected file/commit reference so it can be rotated or remediated promptly.

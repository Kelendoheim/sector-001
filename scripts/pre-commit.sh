#!/bin/sh
# Scans staged changes for secrets. gitleaks if present, else grep fallback.
# Bypass only deliberately with: SECTOR_SKIP_SCAN=1 git commit ...  (CI still scans.)
[ "${SECTOR_SKIP_SCAN:-}" = "1" ] && exit 0

if command -v gitleaks >/dev/null 2>&1; then
  if gitleaks protect --staged --redact -v 2>/dev/null || gitleaks git --pre-commit --staged --redact -v 2>/dev/null; then
    exit 0
  fi
  echo "pre-commit: gitleaks reported findings (or failed). Commit blocked." >&2
  exit 1
fi

# Fallback: only added lines of the staged diff.
added=$(git diff --cached --no-color -U0 --diff-filter=ACM | grep '^+' | grep -v '^+++' || true)
[ -z "$added" ] && exit 0

fail=0
check() { # label regex
  if printf '%s\n' "$added" | grep -Eq -- "$2"; then
    echo "pre-commit: possible $1 in staged changes" >&2
    fail=1
  fi
}
check "AWS access key id"        '(AKIA|ASIA)[0-9A-Z]{16}'
check "private key block"        '-----BEGIN [A-Z ]*PRIVATE KEY-----'
check "GitHub token"             'gh[pousr]_[A-Za-z0-9]{30,}'
check "Slack token"              'xox[baprs]-[A-Za-z0-9-]{10,}'
check "API key/secret assignment" "(api[_-]?key|secret|token|passw(or)?d)[\"']?[[:space:]]*[:=][[:space:]]*[\"']?[A-Za-z0-9/+_-]{20,}"
# Private-range and public IPv4 addresses (allow loopback, 0.x, RFC 5737 documentation ranges, and the 192.168.1.x placeholder used in config.example)
ips=$(printf '%s\n' "$added" | grep -Eo '\b([0-9]{1,3}\.){3}[0-9]{1,3}\b' | grep -Ev '^(127\.|0\.|255\.|192\.0\.2\.|198\.51\.100\.|203\.0\.113\.)' | grep -Ev '^192\.168\.1\.[0-9]+$' || true)
if [ -n "$ips" ]; then echo "pre-commit: possible real IP address(es) in staged changes" >&2; fail=1; fi
check "MAC address"              '\b([0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}\b'

if [ "$fail" -ne 0 ]; then
  echo "pre-commit: commit blocked. Remove the secret, or use fake values (192.0.2.x, 00:00:5e:00:53:xx)." >&2
  exit 1
fi
exit 0

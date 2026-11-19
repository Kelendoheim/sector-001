#!/bin/sh
# Tests scripts/setup.sh and the pre-commit hook in a throwaway repo.
# Hides gitleaks from PATH to force the grep fallback. Fake secrets are assembled at
# runtime so this file itself contains nothing a scanner would flag.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
tmp=$(mktemp -d "${TMPDIR:-/tmp}/s001-hook.XXXXXX")
trap 'rm -rf "$tmp"' EXIT
pass=0; failn=0
ok()  { pass=$((pass+1)); echo "ok   - $1"; }
bad() { failn=$((failn+1)); echo "FAIL - $1"; }

# PATH without gitleaks: link only the tools we need.
bin="$tmp/bin"; mkdir "$bin"
for t in cp ln sh git grep sed awk cat mkdir mv chmod dirname rm tr head printf env sort uniq mktemp; do
  p=$(command -v "$t" 2>/dev/null || true)
  if [ -n "$p" ]; then ln -sf "$p" "$bin/$t"; fi
done
export PATH="$bin"

repo="$tmp/repo"; mkdir -p "$repo/scripts"
cp "$here/setup.sh" "$here/pre-commit.sh" "$repo/scripts/"
cd "$repo"
git init -q
git config user.email t@example.invalid
git config user.name t
git config commit.gpgsign false

if sh scripts/setup.sh >/dev/null; then ok "setup runs"; else bad "setup runs"; fi
h1=$(cat .git/hooks/pre-commit)
if sh scripts/setup.sh >/dev/null; then ok "setup is re-runnable"; else bad "setup is re-runnable"; fi
if [ "$h1" = "$(cat .git/hooks/pre-commit)" ] && [ ! -e .git/hooks/pre-commit.bak ]; then ok "idempotent (same hook, no backup)"; else bad "idempotent"; fi
if [ -x .git/hooks/pre-commit ]; then ok "hook executable"; else bad "hook executable"; fi

echo "hello" > clean.txt; git add clean.txt
if git commit -qm clean >/dev/null 2>&1; then ok "clean commit allowed"; else bad "clean commit allowed"; fi

fake_key="AKIA""ABCDEFGHIJKLMNOP"
echo "aws_access_key_id = $fake_key" > leak.txt; git add leak.txt
if git commit -qm leak >/dev/null 2>&1; then bad "fake AWS key commit must fail"; else ok "fake AWS key commit blocked"; fi
git reset -q; rm leak.txt

ip_real="8.8.""4.4"; ip_doc="203.0.113.7"
echo "host=$ip_real" > ip.txt; git add ip.txt
if git commit -qm ip >/dev/null 2>&1; then bad "public IP must fail"; else ok "IP address blocked"; fi
git reset -q; rm ip.txt
echo "host=$ip_doc" > doc.txt; git add doc.txt
if git commit -qm doc >/dev/null 2>&1; then ok "documentation-range IP allowed"; else bad "documentation-range IP allowed"; fi

mac="aa:bb:cc:""dd:ee:ff"
echo "mac $mac" > mac.txt; git add mac.txt
if git commit -qm mac >/dev/null 2>&1; then bad "MAC must fail"; else ok "MAC address blocked"; fi
git reset -q; rm mac.txt

echo "-----BEGIN RSA ""PRIVATE KEY-----" > k.txt; git add k.txt
if git commit -qm k >/dev/null 2>&1; then bad "private key must fail"; else ok "private key blocked"; fi
git reset -q; rm k.txt

echo; echo "$pass passed, $failn failed"
[ "$failn" -eq 0 ]

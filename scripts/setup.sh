#!/bin/sh
# Installs the pre-commit secret-scan hook. Safe to re-run (idempotent).
# The hook runs gitleaks on staged changes if installed, else a built-in grep scan.
set -eu

root=$(git rev-parse --show-toplevel)
hooks=$(git rev-parse --git-path hooks)
case "$hooks" in /*) ;; *) hooks="$root/$hooks" ;; esac
mkdir -p "$hooks"
hook="$hooks/pre-commit"
src="$root/scripts/pre-commit.sh"

if [ -e "$hook" ] && ! grep -q "sector-001 pre-commit" "$hook" 2>/dev/null; then
  echo "A different pre-commit hook exists at $hook; backing up to pre-commit.bak" >&2
  mv "$hook" "$hook.bak"
fi

cat > "$hook" <<HOOK
#!/bin/sh
# sector-001 pre-commit (managed by scripts/setup.sh)
exec sh "$src" "\$@"
HOOK
chmod +x "$hook"
echo "Installed pre-commit hook: $hook"
if command -v gitleaks >/dev/null 2>&1; then
  echo "gitleaks found: it will be used."
else
  echo "gitleaks not found: the built-in grep fallback will be used (install gitleaks for better coverage)."
fi

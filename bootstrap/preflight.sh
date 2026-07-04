#!/usr/bin/env bash
# bootstrap/preflight.sh — verify local tooling + AWS/GitHub access before a
# first deploy. Read-only: it changes nothing. `just bootstrap-preflight`.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
# shellcheck source=bootstrap/_common.sh
source bootstrap/_common.sh

fail=0
ok()   { printf '  \xe2\x9c\x93 %s\n' "$1"; }              # check mark
warn() { printf '  ! %s\n' "$1"; }
bad()  { printf '  \xe2\x9c\x97 %s\n' "$1"; fail=1; }      # ballot X

echo "Preflight — wandering_os go-live (account $WOS_ACCOUNT_ID, region $AWS_REGION)"

# Node 22+
if command -v node >/dev/null 2>&1; then
  major="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
  if [[ "$major" -ge 22 ]]; then ok "node $(node -v)"; else bad "node $(node -v) — need 22+"; fi
else
  bad "node not found — need 22+"
fi

if command -v npm >/dev/null 2>&1; then ok "npm $(npm -v)"; else bad "npm not found"; fi

if [[ -d node_modules ]]; then
  ok "dependencies installed (node_modules present)"
else
  warn "run 'npm ci' at the repo root before deploying"
fi

if command -v just >/dev/null 2>&1; then
  ok "just present"
else
  warn "just not found (brew install just) — every recipe also runs as a plain bootstrap/*.sh script"
fi

# AWS credentials -> the right account
if acct="$(aws sts get-caller-identity --query Account --output text 2>/dev/null)"; then
  if [[ "$acct" == "$WOS_ACCOUNT_ID" ]]; then
    ok "AWS -> account $acct via ${AWS_PROFILE:-exported keys}"
  else
    bad "AWS -> account $acct, expected wandering_os ($WOS_ACCOUNT_ID) — fix AWS_PROFILE"
  fi
else
  bad "AWS credentials not working for ${AWS_PROFILE:-exported keys} — see GETTING_STARTED 'CLI access'"
fi

# GitHub CLI auth — needed for repo variables/secrets + workflow dispatch
if command -v gh >/dev/null 2>&1; then
  if gh auth status >/dev/null 2>&1; then
    ok "gh authenticated ($(gh repo view --json nameWithOwner -q .nameWithOwner 2>/dev/null || echo 'repo not detected'))"
  else
    bad "gh not authenticated — run 'gh auth login'"
  fi
else
  bad "gh (GitHub CLI) not found — https://cli.github.com/"
fi

echo
if [[ "$fail" -eq 0 ]]; then
  echo "Ready. Next: just bootstrap-deploy-core"
else
  echo "Some checks failed above — resolve them, then re-run 'just bootstrap-preflight'." >&2
  exit 1
fi

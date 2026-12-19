#!/usr/bin/env bash
# bootstrap/put-secrets.sh — fill the three Secrets Manager secrets the stacks
# created as placeholders (Confluent Kafka API key, AuraDB connection, Anthropic
# key). λ env vars carry only the secret ARNs — each service resolves values at
# cold start (services/shared secrets.ts) — so writing the secret IS the whole
# rotation; no redeploy. Enter on its own keeps the stored value, so one secret
# can be changed without retyping the others. Each --secret-id is read straight from its stack output
# (nothing to paste but the values); values are read from a hidden prompt, never
# echoed, and never land in your shell history. `just bootstrap-secrets`.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
# shellcheck source=bootstrap/_common.sh
source bootstrap/_common.sh
require_aws

ask() { # ask <prompt> [reveal] -> echoes the (hidden) entered value on stdout.
  # Prints a paste-sanity line on stderr (never stdout, so the $(…) capture stays
  # clean) to confirm a paste landed: character count, plus a warning on empty
  # input or stray leading/trailing whitespace. With reveal=1 it also shows the
  # masked ends (head…tail) — fine for API keys/URIs, which providers display
  # truncated anyway; leave it off for passwords.
  local prompt="$1" reveal="${2:-}" val="" n note
  read -rsp "$prompt" val </dev/tty
  echo >&2                       # newline after the hidden input, on stderr
  n=${#val}
  if [[ "$n" -eq 0 ]]; then
    note="· empty — keeping the stored value"
  else
    case "$val" in
      ' '*|*' ') note="⚠ $n chars, but has stray whitespace — re-check the paste" ;;
      *) note="✓ $n chars"
         if [[ "$reveal" == 1 && "$n" -ge 12 ]]; then note="$note  ${val:0:4}…${val: -4}"; fi ;;
    esac
  fi
  printf '   %s\n' "$note" >&2
  printf '%s' "$val"
}

kv_json() { # kv_json k1 v1 k2 v2 … -> {"k1":"v1",…}; jq-escaped when jq exists
  if command -v jq >/dev/null 2>&1; then
    local out='{}'
    while [[ $# -gt 0 ]]; do out="$(jq -c --arg k "$1" --arg v "$2" '. + {($k):$v}' <<<"$out")"; shift 2; done
    printf '%s' "$out"
  else
    local sep='' out='{'
    while [[ $# -gt 0 ]]; do out+="${sep}\"$1\":\"$2\""; sep=','; shift 2; done
    printf '%s}' "$out"
  fi
}

put() { aws secretsmanager put-secret-value --secret-id "$1" --secret-string="$2" >/dev/null; }

stored() { # stored <arn> -> the current secret string, or nothing
  aws secretsmanager get-secret-value --secret-id "$1" --query SecretString --output text 2>/dev/null || true
}

field() { # field <json> <key> -> that field, or nothing if it is missing or the input isn't JSON
  node -e 'let s = ""
process.stdin.on("data", (d) => (s += d)).on("end", () => {
  try { process.stdout.write(String(JSON.parse(s)[process.argv[1]] ?? "")) } catch {}
})' "$2" <<<"$1"
}

# put_json <arn> <default k=v or ""> k1 v1 k2 v2 … : store the answers as JSON,
# with the stored field (then the default) in place of each empty answer.
put_json() {
  local arn="$1" default="$2" current="" key val changed=""
  local merged=()
  shift 2
  current="$(stored "$arn")"
  while [[ $# -gt 0 ]]; do
    key="$1"; val="$2"; shift 2
    if [[ -n "$val" ]]; then changed=1; else val="$(field "$current" "$key")"; fi
    if [[ -z "$val" && "${default%%=*}" == "$key" ]]; then val="${default#*=}"; fi
    merged+=("$key" "$val")
  done
  if [[ -z "$changed" ]]; then echo "  kept as it was."; return; fi
  local i
  for ((i = 1; i < ${#merged[@]}; i += 2)); do
    [[ -n "${merged[i]}" ]] || wos_die "no stored ${merged[i-1]} to keep, so it can't be left empty. This secret was not changed."
  done
  put "$arn" "$(kv_json "${merged[@]}")"
  echo "  stored."
}

# --- Confluent Kafka API key -> WosBusStack / KafkaSecretArn ----------------
kafka_arn="$(cfnout WosBusStack KafkaSecretArn)"
[[ -n "$kafka_arn" ]] || wos_die "WosBusStack.KafkaSecretArn not found — deploy the backend first."
echo "== Confluent Kafka API key (WosBusStack) =="
k_user="$(ask '  API key:    ' 1)"
k_pass="$(ask '  API secret: ')"
put_json "$kafka_arn" "" username "$k_user" password "$k_pass"

# --- AuraDB connection -> WosGraphStack / GraphSecretArn --------------------
graph_arn="$(cfnout WosGraphStack GraphSecretArn)"
[[ -n "$graph_arn" ]] || wos_die "WosGraphStack.GraphSecretArn not found — deploy the backend first."
echo "== Neo4j AuraDB connection (WosGraphStack) =="
g_uri="$(ask '  URI (neo4j+s://…): ' 1)"
g_user="$(ask '  username [stored, or neo4j]: ')"
g_pass="$(ask '  password:          ')"
put_json "$graph_arn" username=neo4j uri "$g_uri" username "$g_user" password "$g_pass"

# --- Anthropic key -> WosBotStack / AnthropicSecretArn (raw string, not JSON)
anthropic_arn="$(cfnout WosBotStack AnthropicSecretArn)"
[[ -n "$anthropic_arn" ]] || wos_die "WosBotStack.AnthropicSecretArn not found — deploy the backend first."
echo "== Anthropic API key (WosBotStack) =="
a_key="$(ask '  API key (sk-ant-…): ' 1)"
if [[ -n "$a_key" ]]; then put "$anthropic_arn" "$a_key"; echo "  stored."; else echo "  kept as it was."; fi

# Don't leave secret material sitting in the environment longer than needed.
unset k_user k_pass g_uri g_user g_pass a_key

echo
echo "No redeploy needed. Each Lambda reads the values when it next starts (its"
echo "environment holds only the ARNs), typically within minutes."
echo "Next: the responder still needs its own owner token — 'just bootstrap-responder-token'."

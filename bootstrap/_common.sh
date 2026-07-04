# shellcheck shell=bash
# bootstrap/_common.sh — shared setup sourced by every bootstrap/*.sh script.
# Centralises the AWS profile/region defaults, the account guard, the GitHub
# CLI guard, and the CloudFormation-output helper so no operator command has to
# repeat them. This is the "don't copy-paste the same preamble everywhere" file.
#
# Override any default by exporting it before you run a recipe, e.g.
#   AWS_PROFILE=my-sso     just bootstrap-preflight     # use a different profile
#   WOS_AWS_PROFILE=foo    just bootstrap-deploy-core    # change only the default
#   WOS_ACCOUNT_ID=123456  just bootstrap-preflight       # target another account

# Guard: this file is meant to be sourced, not executed on its own.
if [[ "${BASH_SOURCE[0]}" == "${0}" ]]; then
  echo "bootstrap/_common.sh is a sourced helper, not a script to run directly." >&2
  exit 1
fi

# --- region + account -------------------------------------------------------
: "${AWS_REGION:=us-east-1}"
: "${AWS_DEFAULT_REGION:=$AWS_REGION}"
export AWS_REGION AWS_DEFAULT_REGION

# The wandering_os project account (see GETTING_STARTED "CLI access").
WOS_ACCOUNT_ID="${WOS_ACCOUNT_ID:-458443189947}"

# Default to the documented profile ONLY when the caller hasn't already chosen
# credentials — respect an explicit AWS_PROFILE or static/assumed access keys
# (Option A's exported AWS_ACCESS_KEY_ID/SESSION_TOKEN path still works).
if [[ -z "${AWS_PROFILE:-}" && -z "${AWS_ACCESS_KEY_ID:-}" ]]; then
  export AWS_PROFILE="${WOS_AWS_PROFILE:-wandering_os}"
fi

# --- little guards ----------------------------------------------------------
wos_die() { echo "error: $*" >&2; exit 1; }

require_cmd() {
  command -v "$1" >/dev/null 2>&1 \
    || wos_die "'$1' is not installed or not on PATH.${2:+ $2}"
}

# Verify AWS credentials resolve, and that they point at the wandering_os
# account rather than (say) your personal one.
require_aws() {
  require_cmd aws "Install it: https://docs.aws.amazon.com/cli/"
  local got
  got="$(aws sts get-caller-identity --query Account --output text 2>/dev/null || true)"
  [[ -n "$got" && "$got" != "None" ]] \
    || wos_die "no working AWS credentials for '${AWS_PROFILE:-exported keys}' in $AWS_REGION.
       Set up access first: GETTING_STARTED.md -> 'CLI access to the wandering_os account'."
  [[ "$got" == "$WOS_ACCOUNT_ID" ]] \
    || wos_die "AWS credentials point at account $got, not wandering_os ($WOS_ACCOUNT_ID).
       Fix AWS_PROFILE (or your assumed role) before deploying."
}

require_gh() {
  require_cmd gh "Install it: https://cli.github.com/"
  gh auth status >/dev/null 2>&1 \
    || wos_die "the GitHub CLI isn't authenticated — run 'gh auth login'."
}

# cfnout <StackName> <OutputKey> -> the output value on stdout, or an empty
# string if the stack or key doesn't exist yet. Never fails the caller (so it's
# safe under 'set -e' when probing stacks that may not be deployed).
cfnout() {
  local val
  val="$(aws cloudformation describe-stacks --stack-name "$1" \
    --query "Stacks[0].Outputs[?OutputKey=='$2'].OutputValue" \
    --output text 2>/dev/null)" || return 0
  [[ "$val" == "None" ]] && val=""
  printf '%s' "$val"
}

# kafka_bootstrap -> the Confluent bootstrap server this deployment is pinned to,
# read from its single source of truth: the SSM param WosBusStack publishes.
# Empty if the param doesn't exist yet (before the first backend deploy). Never
# fails (safe under set -e).
kafka_bootstrap() {
  local val
  val="$(aws ssm get-parameter --name /wos/kafka/bootstrap \
    --query Parameter.Value --output text 2>/dev/null)" || return 0
  [[ "$val" == "None" ]] && val=""
  printf '%s' "$val"
}

# kafka_bootstrap_ctx -> the `-c confluentBootstrap=<server>` cdk argument, or
# nothing when the value isn't stored yet. Every PARTIAL redeploy must pass this:
# `confluentBootstrap` is read only from cdk context (infra/lib/config.ts), so a
# `cdk deploy` that omits it silently reverts the bus to the signup placeholder.
# The value is a single space-free hostname, so word-splitting the unquoted
# `$(kafka_bootstrap_ctx)` at the call site yields exactly the two cdk args.
kafka_bootstrap_ctx() {
  local val; val="$(kafka_bootstrap)"
  [[ -n "$val" ]] || return 0
  case "$val" in
    *pending-signup*)
      echo "warning: /wos/kafka/bootstrap is still the signup placeholder ($val)." >&2
      echo "         run 'just bootstrap-deploy-backend --confluent-bootstrap <server:9092>' to set the real broker." >&2 ;;
  esac
  printf '%s' "-c confluentBootstrap=$val"
}

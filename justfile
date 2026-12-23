# Wandering OS ops commands (PRD §16.8)

set shell := ["bash", "-uc"]

# "$@" keeps quoted arguments whole, such as a trip name with spaces
set positional-arguments := true

default:
    @just --list

# Run every workspace test suite
test:
    npm test --workspaces --if-present

# ──── bootstrap: one-time go-live ───────────────────────────────────────────
# Wraps the operator steps that take a clean AWS account to a live trip. Run in
# this order — each recipe prints the next. The full narrative plus the manual
# console steps (signups, DNS delegation, owner token) is docs/GETTING_STARTED.md.

# Verify local tooling + AWS/GitHub access before a first deploy (read-only)
bootstrap-preflight:
    bootstrap/preflight.sh

# Deploy the permanent core + CI stacks (unblocks the CI role + Flink upload)
bootstrap-deploy-core:
    bootstrap/deploy-core.sh

# Push CloudFormation outputs into GitHub Actions repo variables (idempotent;
# pass names to set a subset, e.g. `just bootstrap-ci-vars WOS_ARTIFACTS_BUCKET`)
bootstrap-ci-vars *VARS:
    bootstrap/set-ci-vars.sh "$@"

# Dispatch the flink workflow to build + upload the first shadowJar
bootstrap-flink-jar:
    bootstrap/dispatch-flink-jar.sh

# Deploy the full backend (pass --confluent-bootstrap <server:9092>)
bootstrap-deploy-backend *ARGS:
    bootstrap/deploy-backend.sh "$@"

# Fill the Confluent / AuraDB secrets (no redeploy — Lambdas
# resolve secret values from their ARNs at cold start, so a write is enough)
bootstrap-secrets:
    bootstrap/put-secrets.sh

# Mint the responder's own owner token into its secret + redeploy the bot
bootstrap-responder-token:
    bootstrap/set-responder-token.sh

# Post-deploy smoke: POST a fixture, poll to graphed, assert via MCP
bootstrap-smoke:
    bootstrap/smoke.sh
# ────────────────────────────────────────────────────────────────────────────

# Deploying the stacks — one path per phase, on purpose:
#   • First deploy / break-glass → the `bootstrap-*` recipes above (guarded,
#     ordered, account-checked). See docs/GETTING_STARTED.md.
#   • Every change after go-live → merge to main (CI tests it), then dispatch
#     the backend-deploy / web-deploy / flink-deploy workflow to ship it
#     through the OIDC role. Merging alone deploys nothing (docs/DELIVERY.md).
# No hand-run `cdk deploy` recipe lives here: it would skip the account guard
# and drift from what the deploy workflows ship.

# Start the Flink app for a live trip (billed while running)
live-up:
    tools/bin/live-up.sh

# Stop the Flink app with a savepoint (back to $0)
live-down:
    tools/bin/live-down.sh

# Smoke-test the live flow: up → health-check → graceful down. Aborts if already up.
live-smoke:
    tools/bin/live-smoke.sh

# Re-produce archived events from S3 back onto the bus
replay *ARGS:
    npx tsx tools/src/replay.ts "$@"

# Follow one event (or produce request, or trip) through the ledger and the logs of every stage
trace *ARGS:
    npx tsx tools/src/trace.ts "$@"

# Final-pass publish of a trip to the web bucket (--atlas: rebuild the homepage atlas)
publish *ARGS:
    npx tsx tools/src/publish.ts "$@"

# Mint an owner or friend bearer token (optional --ttl 30d | --expires <iso>)
mint-token *ARGS:
    npx tsx tools/src/mint-token.ts "$@"

# List every issued token: label, role, hash prefix, expiry, active/expired (hashes only)
list-tokens *ARGS:
    npx tsx tools/src/list-tokens.ts "$@"

# Revoke tokens by --label or --hash prefix (deletes the hash from the allowlist)
revoke-token *ARGS:
    npx tsx tools/src/revoke-token.ts "$@"

# Import a folder of old geotagged photos as a trip
import-photos *ARGS:
    npx tsx tools/src/import-photos.ts "$@"

# Cost Explorer report by stack + unit-economics KPIs (PRD §16.6)
cost-report:
    tools/bin/cost-report.sh

# Render docs/diagrams/src/*.mmd to docs/diagrams/*.svg, or only the diagrams named (--out <folder> writes elsewhere)
diagrams *ARGS:
    npx tsx tools/src/diagrams.ts "$@"

# Build, install, launch on the connected iPhone
flash CONFIG="Release":
    tools/flash.sh {{CONFIG}}

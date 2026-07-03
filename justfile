# Wandering OS ops commands (PRD §16.8)

set shell := ["bash", "-uc"]

default:
    @just --list

# Run every workspace test suite
test:
    npm test --workspaces --if-present

# Deploy the permanent core stacks (S3, DynamoDB, SSM)
deploy-core:
    cd infra && npx cdk deploy WosCoreStack --require-approval never

# Deploy the API + bus + graph stacks
deploy-api:
    cd infra && npx cdk deploy WosBusStack WosApiStack WosGraphStack --require-approval never

# Deploy everything
deploy-all:
    cd infra && npx cdk deploy --all --require-approval never

# Start the Flink app for a live trip (billed while running)
live-up:
    tools/bin/live-up.sh

# Stop the Flink app with a savepoint (back to $0)
live-down:
    tools/bin/live-down.sh

# Re-produce archived events from S3 back onto the bus
replay *ARGS:
    npx tsx tools/src/replay.ts {{ARGS}}

# Final-pass publish of a trip to the web bucket
publish *ARGS:
    npx tsx tools/src/publish.ts {{ARGS}}

# Mint an owner or friend bearer token
mint-token *ARGS:
    npx tsx tools/src/mint-token.ts {{ARGS}}

# Import a folder of old geotagged photos as a trip
import-photos *ARGS:
    npx tsx tools/src/import-photos.ts {{ARGS}}

# Cost Explorer report by stack + unit-economics KPIs (PRD §16.6)
cost-report:
    tools/bin/cost-report.sh

# Build, install, launch on the connected iPhone
flash CONFIG="Release":
    tools/flash.sh {{CONFIG}}

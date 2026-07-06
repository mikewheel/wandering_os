# First-deploy scripts (`bootstrap/`)

These eight shell scripts take a clean AWS account to a fully deployed Wandering OS: the event API, the Kafka bus wiring, the consumers, the stream job, the web front end, and the CI deploy role. They exist for exactly two occasions — the very first deploy, and break-glass recovery when CI itself is broken. Every routine change after go-live ships without them: merge a pull request to main (the CI workflows in [.github/workflows](../.github/workflows) test it), then dispatch the matching `*-deploy.yml` workflow — since July 2026 merging alone deploys nothing. There is deliberately no hand-run `cdk deploy` recipe anywhere in the repo, because a manual deploy would skip the account guard described below and drift from what the deploy workflows ship.

Each script is wrapped as a one-line recipe in the repo-root [justfile](../justfile) (`just` is a command runner, like `make` without the build graph; run `just --list` and look at the `bootstrap-*` group). This README covers the scripts themselves. The full runbook — including the manual steps a script cannot do for you, such as vendor signups, the DNS record, minting your own token, and putting the app on a phone — is [docs/GETTING_STARTED.md](../docs/GETTING_STARTED.md).

## How it fits

![Delivery and operations: bootstrap scripts and operator tools on the laptop, and the GitHub Actions workflows that deploy through an OIDC role](../docs/diagrams/delivery-ops.svg)

Diagram index, sources, and editable Lucid versions: [docs/diagrams](../docs/diagrams/README.md)

The scripts touch two systems and nothing else:

- **AWS** (account `458443189947`, region `us-east-1`): they deploy CloudFormation stacks through the AWS CDK (an infrastructure-as-code tool that compiles TypeScript into CloudFormation templates) and fill placeholder secrets in Secrets Manager.
- **GitHub**: they copy stack outputs into GitHub Actions repository variables and dispatch one workflow run.

They need AWS admin credentials for that account and an authenticated GitHub CLI (`gh`); nothing here runs in GitHub Actions except the smoke test, which the backend deploy workflow reuses at the end of every dispatched deploy.

## The nine steps

Eight scripts, nine steps — `bootstrap-ci-vars` runs twice, once before the backend deploy and once after. Run them in this order; most scripts print the next command when they finish.

1. `just bootstrap-preflight` — [preflight.sh](preflight.sh) is a read-only check that Node 22+, npm, `just`, working AWS credentials pointing at the right account, and an authenticated `gh` are all in place.
2. `just bootstrap-deploy-core` — [deploy-core.sh](deploy-core.sh) runs `cdk bootstrap`, then deploys `WosCoreStack` (the permanent S3 buckets, DynamoDB tables, and the `/wos/tokens` SSM parameter) and `WosCiStack`, whose GitHub OIDC deploy role is what unblocks every later CI deploy.
3. `just bootstrap-ci-vars` — [set-ci-vars.sh](set-ci-vars.sh) copies CloudFormation stack outputs into GitHub Actions repository variables with `gh variable set`; it is idempotent and skips outputs that do not exist yet.
4. `just bootstrap-flink-jar` — [dispatch-flink-jar.sh](dispatch-flink-jar.sh) dispatches the `flink-deploy.yml` workflow (the same manual deploy workflow every later JAR upload uses) and watches it, so the built stream-job JAR is already in the artifacts bucket when the next step creates the Flink application that references it.
5. `just bootstrap-deploy-backend --confluent-bootstrap pkc-619z3.us-east1.gcp.confluent.cloud:9092` — [deploy-backend.sh](deploy-backend.sh) deploys all remaining stacks with `cdk deploy --all`, pinning the Confluent Cloud Kafka broker address as CDK context (required only this first time; afterwards the SSM parameter `/wos/kafka/bootstrap` is the source of truth and is reused automatically).
6. `just bootstrap-ci-vars` — run again: the backend stacks now exist, so the API, web, and MCP outputs can be written to GitHub as well.
7. `just bootstrap-secrets` — [put-secrets.sh](put-secrets.sh) prompts with hidden input for the Confluent API key, the Neo4j AuraDB connection, and the Anthropic API key, and writes them into the placeholder Secrets Manager secrets. No redeploy follows: services resolve secret values at Lambda cold start, so a secret write is the whole change.
8. `just bootstrap-responder-token` — [set-responder-token.sh](set-responder-token.sh) mints a dedicated owner bearer token for the bot responder, pipes the raw value straight into the bot's secret without ever printing it, and redeploys `WosBotStack`.
9. `just bootstrap-smoke` — [smoke.sh](smoke.sh) posts a fixture event to `/v1/produce`, polls the DynamoDB ledger until the graph-writer has stamped the event as graphed, asserts the event is visible through MCP (Model Context Protocol, the read interface AI assistants use), and deletes the test row.

One related step is manual on purpose: mint your own owner token (`just mint-token --role owner --label mike`) and store it yourself — password manager, phone, browser, and the GitHub secret `WOS_OWNER_TOKEN` so the CI smoke can authenticate. The runbook places it right before step 8; see [docs/GETTING_STARTED.md](../docs/GETTING_STARTED.md) §5.

## Guards

Every script starts by sourcing [\_common.sh](_common.sh), which centralizes the safety checks so no script can forget them:

- **Account guard**: `require_aws` calls `aws sts get-caller-identity` and refuses to run unless the credentials resolve to account `458443189947` — so a script aimed at Wandering OS can never deploy into, say, your personal account. If you fork this project, export `WOS_ACCOUNT_ID=<your account>` to retarget the guard.
- **Credential defaults**: region defaults to `us-east-1`, and the AWS profile defaults to `wandering_os` — but only when you have not already set `AWS_PROFILE` or exported access keys, so explicit credentials always win.
- **GitHub guard**: `require_gh` verifies the `gh` CLI is installed and authenticated before any script writes repository variables or dispatches a workflow.
- **Stack-output helper**: `cfnout <Stack> <OutputKey>` reads CloudFormation outputs and returns an empty string (never an error) for stacks that are not deployed yet, so scripts can probe safely.

## Notes on the smoke test

[smoke.sh](smoke.sh) resolves the API URL, ledger table name, and MCP URL from stack outputs, prompts for an owner token if `WOS_OWNER_TOKEN` is not set, and runs [tools/src/smoke.ts](../tools/src/smoke.ts) — the same test the backend deploy workflow runs at the end of every dispatched deploy.

One detail was corrected in July 2026: the script's MCP assertion now reads `WosWebStack`'s `McpPublicUrl` output — the public CloudFront `/mcp` endpoint — matching what [set-ci-vars.sh](set-ci-vars.sh) gives CI. It previously read `WosMcpStack`'s `McpUrl`, the raw Lambda Function URL, which is locked to CloudFront and answers 403 to everyone else, so the MCP check failed against a perfectly healthy deploy.

## Where to look next

- [docs/GETTING_STARTED.md](../docs/GETTING_STARTED.md) — the full runbook these scripts implement, including every manual step.
- [tools/README.md](../tools/README.md) — the day-to-day operator commands (`replay`, `publish`, token management, `live-up`/`live-down`).
- [infra/README.md](../infra/README.md) — what each CloudFormation stack contains.
- [.github/workflows](../.github/workflows) — the CI and deploy workflows; after go-live every deploy is a manual dispatch of a `*-deploy.yml` workflow (see [docs/DELIVERY.md](../docs/DELIVERY.md)).

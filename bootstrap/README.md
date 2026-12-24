# First-deploy scripts

Shell scripts that take an empty AWS account to a running system. Use them for the first deploy, or to recover when CI cannot deploy. Routine changes ship through the [deploy workflows](../.github/workflows/README.md).

![Bootstrap steps and what each one touches, beside the local development setups](../docs/diagrams/delivery-ops.svg)

[GETTING_STARTED](../docs/GETTING_STARTED.md) is the full runbook, including the manual steps between these scripts: vendor signups, the DNS record, your own owner token and the phone.

## Entry points

Each script has a `just` recipe in the [justfile](../justfile) and prints the next command when it finishes. Every script sources [_common.sh](_common.sh) first.

## Before you start

- Node 26, or 24.15 or later (25 is not supported), `npm ci` run at the repo root, the AWS CLI, the GitHub CLI (`gh`), `just`.
- Administrator credentials for AWS account `458443189947`, by default in a profile named `wandering_os`.
- `gh auth login` done, with write access to this repo.

## Run order

| # | Command | Needs | Changes |
| --- | --- | --- | --- |
| 1 | `just bootstrap-preflight` | | Nothing. Checks the tools, the AWS account and the `gh` login. |
| 2 | `just bootstrap-deploy-core` | AWS | Runs `cdk bootstrap`, then deploys `WosCoreStack` and `WosCiStack`. Also deploys `WosBusStack` and `WosGraphStack`, because `WosCiStack` reads from the graph stack. |
| 3 | `just bootstrap-ci-vars` | AWS, `gh` | Copies stack outputs into GitHub Actions variables. Skips stacks that do not exist yet. |
| 4 | `just bootstrap-flink-jar` | `gh`, step 3 | Dispatches `flink-deploy.yml` and watches it. The JAR must be in S3 before step 5 creates the Flink application. |
| 5 | `just bootstrap-deploy-backend --confluent-bootstrap <bootstrap-server>:9092` | AWS, step 4, a Confluent cluster | Deploys every stack and saves the broker address in `/wos/kafka/bootstrap` |
| 6 | `just bootstrap-ci-vars` | AWS, `gh` | Fills in the API, web and MCP variables |
| 7 | `just bootstrap-secrets` | AWS, step 5 | Prompts for the Confluent API key and the AuraDB connection, and writes them to Secrets Manager |
| 8 | `just bootstrap-responder-token` | AWS, step 5 | Mints an owner token for the bot, stores it in the bot's secret and redeploys `WosBotStack` |
| 9 | `just bootstrap-smoke` | AWS, an owner token | Posts a test event, waits up to 90 s for it to be archived and graphed, reads it back through MCP, sends a 16-byte file through an upload link, then deletes the event |

Before step 9, mint your own token with `just mint-token --role owner --label <name>`. Store it, and save it as the GitHub secret `WOS_OWNER_TOKEN` so the smoke test in CI can use it.

With `domainReady` true in [infra/cdk.json](../infra/cdk.json), step 5 waits for the certificate until the domain is delegated. See [WosDnsStack](../infra/docs/wos-dns-stack.md#setting-up-the-domain).

## Re-running

| Script | On a second run |
| --- | --- |
| `preflight.sh`, `set-ci-vars.sh` | Safe at any time. `just bootstrap-ci-vars WOS_API_URL` updates only that variable. |
| `deploy-core.sh` | Safe at any time. It passes on the broker address stored in SSM |
| `dispatch-flink-jar.sh` | Uploads the JAR again and updates the Flink application. The application must be stopped. |
| `deploy-backend.sh` | Reads the broker address from SSM, so the flag is only needed to change it |
| `put-secrets.sh` | Asks for both secrets again. Press Return to keep a stored value |
| `set-responder-token.sh` | Adds another `responder` entry to `/wos/tokens`. Remove the old one with `just revoke-token --hash <prefix>`. |
| `smoke.sh` | Safe at any time |

Lambdas read secrets at cold start, so new values take effect as running containers are replaced, usually within minutes.

`smoke.sh` deletes its ledger row and archive object. It deletes its graph node too if `WOS_GRAPH_URI`, `WOS_GRAPH_USER` and `WOS_GRAPH_PASSWORD` are exported. Each run leaves a 16-byte file at `assets/<eventId>/attachment.bin` in the assets bucket.

## Guards

Functions in [_common.sh](_common.sh):

| Function | Does |
| --- | --- |
| `require_aws` | Stops unless the credentials belong to the expected account |
| `require_gh` | Stops unless `gh` is installed and signed in |
| `cfnout <stack> <key>` | Prints a stack output, or nothing if the stack does not exist |
| `kafka_bootstrap_ctx` | Prints the `-c confluentBootstrap=...` argument from the SSM value |

## Environment variables

| Variable | Default | Effect |
| --- | --- | --- |
| `AWS_PROFILE` | `wandering_os` | Profile to use. Exported access keys take precedence over the default. |
| `AWS_REGION` | `us-east-1` | Region |
| `WOS_ACCOUNT_ID` | `458443189947` | Account `require_aws` accepts. Change it to deploy a fork. |
| `WOS_CONFLUENT_BOOTSTRAP` | | Same as `--confluent-bootstrap` |
| `WOS_OWNER_TOKEN` | prompts | Token used by `smoke.sh` |

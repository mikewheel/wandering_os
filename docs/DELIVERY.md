# Delivery: how software ships here

This document explains how code gets from a laptop into the running Wandering
OS system. There are exactly two deploy paths, on purpose: a one-time
**bootstrap** sequence of shell scripts an operator runs locally for the very
first deploy (and for break-glass repairs), and four **GitHub Actions
workflows** that test every pull request; three of them also deploy
automatically on every merge to `main` (the iOS app never ships through CI). Everything else — local development, starting the paid stream
job, installing the app on a phone — happens on a laptop and never touches the
deploy pipeline.

If you remember one rule: **after go-live, merging to `main` is the only way to
deploy.** There is deliberately no hand-run deploy command (see the
[FAQ](#faq)).

## 1. The every-merge path

When a pull request merges to `main`, GitHub Actions picks the workflow whose
path filter matches the changed files and runs it. Each workflow runs its test
jobs on every pull request; all but the app workflow add a deploy job that runs
only on `main`.

![CI delivery pipeline: the four GitHub Actions workflows and what each deploys](diagrams/delivery-ci.svg)

Diagram index, sources, and editable Lucid versions: [docs/diagrams](diagrams/README.md)

| Workflow | Triggers on changes to | Test jobs | Deploy job (main only) |
|---|---|---|---|
| [backend.yml](../.github/workflows/backend.yml) | `services/**`, `infra/**`, `tools/**`, `package.json` | typecheck, all workspace tests with coverage, `cdk synth` | `cdk deploy --all`, then the post-deploy smoke test |
| [web.yml](../.github/workflows/web.yml) | `web/**` | unit tests, Playwright end-to-end run, Vite build | sync `web/dist` to the blog S3 bucket, invalidate CloudFront |
| [flink.yml](../.github/workflows/flink.yml) | `flink/**` | Gradle tests (Java 17) | build the shadow JAR, upload it to the artifacts S3 bucket |
| [app.yml](../.github/workflows/app.yml) | `app/**` | iOS simulator build + unit tests (macOS runner) | none — CI never deploys the app |

Each workflow also triggers on changes to its own file, and `backend`, `web`,
and `flink` accept manual `workflow_dispatch` runs (used during first deploy,
and for redeploys without a code push). All four use concurrency groups with
`cancel-in-progress: false`, so deploys queue instead of interrupting each
other.

### backend.yml — the main deploy

The test job runs `npm run typecheck` and `npm test` across every workspace
(with `--coverage`, which makes each workspace's declared coverage thresholds
actually fail the build), then synthesizes the CDK app. CDK is the AWS Cloud
Development Kit: the infrastructure is TypeScript in [infra/](../infra/) that
compiles ("synthesizes") to CloudFormation templates, so a synth failure blocks
the merge before anything touches AWS.

The deploy job then:

1. Assumes the AWS deploy role via OIDC (next section).
2. Reads the Kafka broker address (Kafka is the event bus at the center of
   the system; the broker address is where producers and consumers connect)
   from the SSM parameter
   `/wos/kafka/bootstrap` (SSM Parameter Store is AWS's key-value config
   store) and re-passes it as CDK context with
   `-c confluentBootstrap=<value>`. This step **fails the deploy on any read
   error** except a genuine parameter-not-found on a first deploy — see the
   [FAQ](#faq) for why.
3. Runs `cdk deploy --all --require-approval never`, updating every
   CloudFormation stack that changed.
4. Runs the post-deploy smoke test (below).

### web.yml — the static site

The web viewer is a static Vite + React bundle. Deploying it is a file sync,
not a CloudFormation change: `aws s3 sync web/dist` to the blog bucket with
`--delete --exclude "trips/*"`, then a CloudFront cache invalidation.
CloudFront is the CDN in front of the bucket. The `trips/*` exclusion matters:
trip pages are written to that prefix by the live-publisher Lambda and by
`just publish`, not by CI, and the `--delete` sync would wipe them otherwise.

### flink.yml — the stream job artifact

On `main`, this builds the shadow JAR (one JAR containing the job plus all its
dependencies) and uploads it to
`s3://$WOS_ARTIFACTS_BUCKET/flink/wos-stream-intelligence-all.jar`. Note what
this does **not** do: it does not restart anything. The stream job runs on
Managed Service for Apache Flink (Flink is a stream-processing engine; AWS
runs it as a managed service). The application loads the JAR from S3 when it
starts, so a new JAR
takes effect at the next `just live-up` (or a stop/start cycle if the job is
already running).

### app.yml — build and test only

The iOS app builds on a macOS runner (selecting the newest installed Xcode,
because the app's FoundationModels framework needs the iOS 26 SDK) and runs
its unit tests against a simulator. CI never signs or distributes the app.
Installing on a real iPhone is a local step: `just flash`, which wraps
[tools/flash.sh](../tools/flash.sh) (`xcodebuild` plus `xcrun devicectl` over
USB).

### The OIDC role: why there are no AWS keys in GitHub

There are no long-lived AWS credentials stored in GitHub anywhere. The deploy
jobs authenticate with OIDC (OpenID Connect): GitHub issues the running job a
short-lived, signed identity token, and AWS is configured to trust that token
and exchange it for temporary credentials via
`aws-actions/configure-aws-credentials`. The trust is defined in
[infra/lib/ci-stack.ts](../infra/lib/ci-stack.ts): an IAM role named
`wos-github-deploy` that accepts exactly two GitHub subjects — jobs on
`refs/heads/main` and jobs bound to the `prod` GitHub environment (deploy jobs
use `environment: prod`, which changes the token's subject claim, so both must
be trusted).

The role is narrow. It can assume the CDK bootstrap roles (CloudFormation does
the actual resource work), read the one SSM parameter
`/wos/kafka/bootstrap`, do `GetItem`/`DeleteItem` on the DynamoDB ledger table
(only for the smoke test), and sync S3 objects plus invalidate CloudFront (for
the web and Flink artifacts).

Deploy jobs are also gated on `vars.WOS_DEPLOY_ROLE != ''`. That guard exists
for a chicken-and-egg reason: the role is itself created by the `WosCiStack`
during the first bootstrap deploy, so on a fresh repository the workflows must
test but not attempt to deploy.

### The post-deploy smoke

At the end of every backend deploy, [tools/src/smoke.ts](../tools/src/smoke.ts)
proves the pipeline end to end: it POSTs a fixture `note` event to
`/v1/produce`, polls the DynamoDB ledger row until the graph-writer stamps
`graphedAt` (meaning the event traveled through Kafka into the graph),
optionally asserts the event is visible through the public MCP endpoint (the
Model Context Protocol server through which AI assistants query trips), and
deletes the ledger row. It needs the repo variables `WOS_API_URL` and
`WOS_LEDGER_TABLE` and the one repo secret `WOS_OWNER_TOKEN`
(a bearer token, set manually with `gh secret set`); the repo variable
`WOS_MCP_URL` additionally enables the optional MCP assertion. If those are not wired
yet — as on a fresh repository — the smoke prints `SMOKE SKIPPED` loudly
rather than failing, so a missing gate is visible without blocking the first
deploys.

## 2. The first-deploy path

CI cannot deploy into an empty AWS account: the OIDC role, the artifact
buckets, and the repo variables CI reads all have to exist first. The
bootstrap sequence solves that ordering problem. It is 8 shell scripts in
[bootstrap/](../bootstrap/), run as 9 steps (`bootstrap-ci-vars` runs twice —
once after the core stacks exist, again after the backend stacks add more
outputs), each wrapped as a `just bootstrap-*` recipe that prints the next
step:

```bash
just bootstrap-preflight                                            # read-only toolchain + account check
just bootstrap-deploy-core                                          # cdk bootstrap; WosCoreStack + WosCiStack (creates the OIDC role)
just bootstrap-ci-vars                                              # copy stack outputs into GitHub repo variables
just bootstrap-flink-jar                                            # dispatch flink.yml so the JAR exists before WosFlinkStack
just bootstrap-deploy-backend --confluent-bootstrap <server:9092>   # cdk deploy --all with the broker address
just bootstrap-ci-vars                                              # pick up the new stack outputs
just bootstrap-secrets                                              # fill the Confluent / AuraDB / Anthropic secrets
just bootstrap-responder-token                                      # mint the bot's own bearer token
just bootstrap-smoke                                                # run the smoke test locally
```

The full runbook — including the manual steps no script can do (vendor
signups, the DNS delegation, the owner token) — is
[docs/GETTING_STARTED.md](GETTING_STARTED.md); per-script detail is in
[bootstrap/README.md](../bootstrap/README.md). Two points worth knowing even
if you never run it:

- **Every script is account-guarded.**
  [bootstrap/_common.sh](../bootstrap/_common.sh) refuses to run against any
  AWS account other than the project account (458443189947). A fork must
  export `WOS_ACCOUNT_ID` to point the guard at its own account.
- **The first Flink JAR ships through CI, not a local build.** Managed Flink
  validates the JAR's S3 key the moment the application is created, so the
  JAR must be in the artifacts bucket before `WosFlinkStack` deploys.
  `bootstrap-flink-jar` dispatches the normal `flink.yml` workflow and waits,
  which also means the very first JAR is built exactly the way every later one
  will be.

After the sequence completes once, the bootstrap scripts are break-glass
tools; routine changes ship through CI.

![Operator paths: bootstrap sequence and day-to-day laptop operations](diagrams/delivery-ops.svg)

Diagram index, sources, and editable Lucid versions: [docs/diagrams](diagrams/README.md)

## 3. The laptop paths

### Day-to-day operations

These run from a laptop with AWS credentials (no Docker needed):

| Command | What it does |
|---|---|
| `just live-up` | Starts the Managed Flink application `wos-stream-intelligence`, restoring from the latest snapshot when one exists. Costs about $5.30/day while running. |
| `just live-down` | Stops it gracefully (a savepoint is taken first, so the next start resumes instead of reprocessing). Back to $0/day. |
| `just replay` | Re-produces archived events from S3 back onto the Kafka bus to rebuild the graph. |
| `just publish --trip <id>` | Final-pass publish of a trip to the blog bucket (integration-tested; no real trip has been published in production yet). |
| `just mint-token` / `list-tokens` / `revoke-token` | Bearer-token administration. |
| `just cost-report` | Cost Explorer spend by stack plus unit-economics formulas. |
| `just flash` | Build, install, and launch the app on a USB-connected iPhone. |

The live-trip flow (`live-up`, streaming, `live-down`) is integration-tested;
the Managed Flink application has not yet been started for a real trip in
production.

### Local development: three disconnected islands

There is **no full local stack**. You cannot run the produce endpoint, Kafka,
the consumers, and the graph together on a laptop. What exists instead is
three independent islands, each good for one component:

1. **The app island —
   [tools/mock_server.py](../tools/mock_server.py).** A zero-dependency Python
   HTTP server: `python3 tools/mock_server.py` listens on port 8080, accepts
   the app's multipart uploads at `/produce` (saving binary attachments to
   `./received_blobs/`), and serves canned inbox events at `/consume`. Point
   the app's Settings at `http://<your-mac-LAN-ip>:8080/produce` and
   `/consume`. (The deployed API's path is `/v1/produce`; the mock uses its
   own shorter paths.)
2. **The Flink island —
   [flink/dev/docker-compose.yml](../flink/dev/docker-compose.yml).** Redpanda
   (a Kafka-API-compatible broker) plus a Flink 1.20 jobmanager and
   taskmanager on Java 11 — deliberately the same Flink line and JVM major as
   the AWS managed runtime, so a JAR that runs here runs there. It creates the
   topics `wos.events.v1` and `wos.derived.v1` (but not `wos.bot.jobs.v1`).
   Build with `cd flink && ./gradlew shadowJar`, bring the stack up with
   `docker compose -f dev/docker-compose.yml up -d`, submit the job with
   `flink run` inside the jobmanager container, and watch the Flink dashboard
   at `localhost:8081`.
3. **The web island — committed fixtures.** `cd web && npm run dev` serves the
   trip viewer against deterministic sample data in
   [web/public/fixtures/](../web/public/fixtures/). No backend involved; the
   Playwright end-to-end tests in CI run against the same fixtures.

The substitute for a full local stack is the **integration test suite**: the
services tests spin up real Neo4j and Redpanda instances as testcontainers
(throwaway Docker containers managed by the test runner) and drive real events
through the real handlers. `just test` runs everything; the
container-dependent tests skip themselves when Docker is not running.

## 4. Where Docker appears

Docker shows up in exactly two developer-facing places, and nowhere in
production:

- **Integration tests.** The services test suites start Neo4j and Redpanda
  testcontainers (for example
  [services/shared/test/graph.test.ts](../services/shared/test/graph.test.ts)).
  They self-skip when `docker info` fails, and they run in CI because the
  ubuntu runners have Docker preinstalled. The Flink unit tests, by contrast,
  use a headless in-process Flink MiniCluster — no Docker.
- **The local Flink dev stack** described above.

Nothing in production runs in Docker. Production compute is AWS Lambda (all
the TypeScript services) plus Managed Flink (the stream
job). Even Lambda packaging avoids Docker: CDK bundles functions with the
repo-pinned `esbuild` directly on the machine that deploys.

## FAQ

**How do I deploy just the web viewer?**
Merge a change that only touches `web/**`. The path filters mean only
[web.yml](../.github/workflows/web.yml) runs: tests, the Playwright run, the
Vite build, then the S3 sync and CloudFront invalidation. No CloudFormation is
involved. To redeploy without a code change, run
`gh workflow run web.yml --ref main`.

**Why did my deploy reset the Kafka broker address?**
It cannot anymore, and the history is why the pipeline looks the way it does.
The Confluent Cloud broker address (for example
`pkc-619z3.us-east1.gcp.confluent.cloud:9092`) enters CDK only as a context
flag, `confluentBootstrap`, which CDK does not persist anywhere — so any
`cdk deploy --all` that omitted the flag silently reverted the event bus to
the `pending-signup` placeholder default. That happened in production on
July 4, 2026, when the deploy role could not read the parameter and the error
was swallowed into an empty value. The fix has two parts: the SSM parameter
`/wos/kafka/bootstrap` is the single source of truth, and every deploy path
(the CI deploy job and
[bootstrap/deploy-backend.sh](../bootstrap/deploy-backend.sh)) reads it back
and re-passes it as context on every deploy. The CI job refuses to deploy on
any read error other than a genuine first-deploy parameter-not-found; the
bootstrap script refuses to deploy whenever it cannot obtain a broker value
from the flag, the environment, or the parameter.

**How do I roll back a bad deploy?**
There is no automated rollback. The honest procedure: revert the offending
commit (a `git revert` merged through a pull request), and CI deploys the
previous code the same way it deployed the bad one. CloudFormation does
automatically roll back a stack update that *fails* mid-deploy; the revert
path is for deploys that succeed but ship a bug. For the web viewer, re-running
the workflow at the reverted commit fully restores the site, because the sync
mirrors `web/dist`. For the Flink JAR, the reverted artifact takes effect at
the next `just live-down` / `just live-up` cycle.

**Can I run `cdk deploy` from my laptop?**
No, deliberately. One deploy path per phase: first deploy and break-glass go
through the guarded, ordered `bootstrap-*` scripts; everything after go-live
goes through CI and the OIDC role. A hand-run `cdk deploy` would skip the
account guard and could drift from what CI ships, so the
[justfile](../justfile) intentionally has no recipe for it.

## Where to look next

- [docs/GETTING_STARTED.md](GETTING_STARTED.md) — the full first-deploy
  runbook, including the manual vendor and DNS steps.
- [bootstrap/README.md](../bootstrap/README.md) — per-script detail for the
  bootstrap sequence.
- [.github/workflows/](../.github/workflows/) — the four workflows themselves;
  they are short.
- [infra/lib/ci-stack.ts](../infra/lib/ci-stack.ts) — the OIDC provider and
  the exact permissions of the deploy role.
- [justfile](../justfile) — the complete command index for operations.

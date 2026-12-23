# Delivery

Code reaches AWS in two steps. Merging a pull request to `main` runs tests. Dispatching a deploy workflow ships what is on `main`. The iOS app is built and installed from a Mac with `just flash`.

![CI on pull requests and main, and the manual deploy workflows](diagrams/delivery-ci.svg)

## 1. Tests

Each workflow runs when a change touches its paths or its own file, and can also be dispatched by hand.

| Workflow | Paths | Runs on | Checks |
|---|---|---|---|
| [app-ci.yml](../.github/workflows/app-ci.yml) | `app/**` | pull requests | Simulator build and unit tests on macOS |
| [backend-ci.yml](../.github/workflows/backend-ci.yml) | `services/**`, `infra/**`, `tools/**`, `bootstrap/**`, `justfile`, `web/src/securityHeaders.ts`, `package.json`, `package-lock.json`, `tsconfig.base.json` | pull requests, `main` | Type check, all workspace tests with coverage thresholds, `cdk synth` |
| [flink-ci.yml](../.github/workflows/flink-ci.yml) | `flink/**` | pull requests, `main` | Gradle tests and the JAR build on Java 17 |
| [web-ci.yml](../.github/workflows/web-ci.yml) | `web/**`, `services/api/src/multipart.ts`, `package.json`, `package-lock.json`, `tsconfig.base.json` | pull requests, `main` | Unit tests, build, Playwright; the voice note and video tests also on macOS |

A new push to a pull request cancels the run in progress. Runs on `main` always finish.

[TESTING.md](TESTING.md) describes each suite.

## 2. Deploys

```bash
gh workflow run backend-deploy.yml --ref main    # or web-deploy.yml, flink-deploy.yml
gh run watch
```

- Deploy workflows do not run tests. Check that CI is green on `main` first.
- A dispatch from any other ref is skipped, and so is every deploy while the repo variable `WOS_DEPLOY_ROLE` is unset.
- Deploys of the same kind queue behind each other.

### backend-deploy.yml

1. Assumes the AWS role `wos-github-deploy`.
2. Reads the Kafka broker address from the SSM parameter `/wos/kafka/bootstrap`. Any error other than a missing parameter stops the deploy.
3. Runs `cdk deploy --all` with that address as the `confluentBootstrap` context value.
4. Runs the [smoke test](#smoke-test).

CDK does not remember context values between runs. A deploy without `confluentBootstrap` sets the broker to a placeholder and disconnects every consumer, so both deploy paths read it from SSM.

### web-deploy.yml

Builds the viewer, syncs `web/dist` to the site bucket and invalidates CloudFront. The sync deletes files that are no longer in the build, except `trips/*` and `atlas/*`, which the publishers write, and the scripts and styles of earlier builds in `assets/*`, which pages left open across a deploy still load. Browsers check `index.html` for changes on each load ([web/README.md](../web/README.md#deploy)).

### flink-deploy.yml

1. Builds the JAR and uploads it to `s3://$WOS_ARTIFACTS_BUCKET/flink/wos-stream-intelligence-all.jar`.
2. Updates the Flink application to use it. The application must be stopped. If it is running, the job fails after the upload; run `just live-down` and dispatch again.

The next `just live-up` runs the new code.

A Flink version upgrade also changes the runtime in [flink-stack.ts](../infra/lib/flink-stack.ts), and the JAR has to match the runtime's Flink version. Once the upgrade is on `main`, the next `backend-deploy`, whatever it was dispatched for, changes the runtime, and CloudFormation applies that to a running application at once, with the JAR it already has. Dispatch that `backend-deploy` with the application stopped, follow it with `flink-deploy`, and start the application only after both.

### flink-live-smoke.yml

Starts the Flink application, checks it for restarts and stops it, for about $0.05. It exits without changes if the application is already running. `just live-smoke` does the same from a laptop.

### Smoke test

[tools/src/smoke.ts](../tools/src/smoke.ts) posts a note to `/v1/produce`, then:

1. Waits up to 90 seconds for the archiver and the graph-writer to mark it done in the ledger.
2. Reads it back with the MCP tool `get_event`.
3. Asks `/v1/uploads` for a link, `PUT`s 16 bytes to S3 through it, and posts the note again naming the upload. The API copies the file to `assets/` and answers `duplicate: true`, so nothing more reaches Kafka.
4. Posts an event that names an upload nobody made, and expects `409` with `code: "upload_missing"`.
5. Deletes the ledger row, the graph node and the archive object. The 16-byte file stays at `assets/<eventId>/attachment.bin`; the deploy role has no access to the assets bucket, and no event refers to the file.

| Needs | Set by |
|---|---|
| Variables `WOS_API_URL`, `WOS_LEDGER_TABLE`, `WOS_ARCHIVE_BUCKET` | `just bootstrap-ci-vars` |
| Variable `WOS_MCP_URL`, for step 2 | `just bootstrap-ci-vars` |
| Secret `WOS_OWNER_TOKEN` | `gh secret set WOS_OWNER_TOKEN` |

If a required value is missing, it prints `SMOKE SKIPPED` and the job passes.

### The deploy role

GitHub holds no AWS keys. Each job exchanges a signed GitHub identity token for one-hour credentials for `wos-github-deploy`, defined in [infra/lib/ci-stack.ts](../infra/lib/ci-stack.ts). The role accepts two kinds of job, both from the repository named by `githubRepo` in [infra/lib/config.ts](../infra/lib/config.ts):

- jobs running on `refs/heads/main`
- jobs in the GitHub environment `prod`

[SECURITY_IAM.md](SECURITY_IAM.md) lists its permissions.

## 3. The first deploy

The workflows need a role, buckets and repo variables that do not exist in an empty account. The scripts in [bootstrap/](../bootstrap/README.md) create them, and double as the way to deploy when GitHub Actions is unavailable.

![Bootstrap steps and laptop operations](diagrams/delivery-ops.svg)

[GETTING_STARTED.md](GETTING_STARTED.md) is the step-by-step guide. Every script refuses to run against an AWS account other than 458443189947; a fork sets `WOS_ACCOUNT_ID`.

## 4. Running parts locally

Each component runs on a laptop on its own. The integration tests cover the connections between them, using throwaway Neo4j and Redpanda containers.

| Component | Command | Stands in for |
|---|---|---|
| iOS app | `python3 tools/mock_server.py` | The API, at `http://<mac-address>:8080/produce`, `/uploads` and `/consume`. Attachments are saved to `./received_blobs/`. |
| Flink job | [flink/dev/docker-compose.yml](../flink/dev/docker-compose.yml) | Confluent (Redpanda at `localhost:19092`) and managed Flink (dashboard at `localhost:8081`) |
| Trip viewer | `cd web && npm run dev` | Published trips, from `web/public/fixtures/` |

To run the Flink job:

```bash
flink/gradlew -p flink shadowJar
docker compose -f flink/dev/docker-compose.yml up -d
```

[flink/README.md](../flink/README.md) shows how to submit the JAR. Production runs on Lambda and managed Flink, without Docker.

## 5. Rollback

Revert the commit, merge the revert and dispatch the same deploy workflow.

| What shipped | After dispatching |
|---|---|
| Backend | The previous code is live when the workflow finishes |
| Viewer | The site matches the reverted build |
| Flink JAR | Run `just live-down` first. The old code runs from the next `just live-up`. |

GitHub can also run an earlier deploy again, which goes back within minutes while the revert waits for CI. It deploys the same commit as the first time, with that commit's workflow file, up to 30 days after the first run:

```bash
gh run list --workflow web-deploy.yml --status success --limit 5 \
  --json databaseId,headSha,startedAt --jq '.[] | "\(.databaseId) \(.headSha[0:8]) \(.startedAt)"'
gh run rerun <run id>
```

Merge the revert as well, or the next deploy of `main` brings the change back.

When a revert covers both the viewer and the backend, dispatch `web-deploy.yml` first and `backend-deploy.yml` after it. The newer viewer calls routes and sends edits that the older backend refuses. An event that the older archiver cannot read fails its whole batch of up to 100 events, and those events are then missing from S3.

A revert that narrows the event schema in `services/shared/src/schema.ts` breaks the readers of the archive once the archive holds an event that only the newer schema accepts. `just replay` and the publisher's archive fallbacks parse every `events/…/event.json` and fail on the first event the older schema refuses. From that point on, fix forward instead of reverting. A dry run of the older replay shows whether that point has passed. It reads every archived event and sends nothing:

```bash
git worktree add ../wandering_os-previous <commit to go back to>
cd ../wandering_os-previous && npm ci
npx tsx tools/src/replay.ts --dry-run   # needs WOS_ARCHIVE_BUCKET, GETTING_STARTED §18.1
```

CloudFormation undoes a stack update by itself when the update fails partway.

Going back needs one more step when the older version lacks something that the deployed dashboard reads: a function, a table, an alarm, or the whole WosObservabilityStack. This holds for a revert and for an older deploy that runs again. CloudFormation refuses to drop an export while WosObservabilityStack imports it, and that stack deploys last. The run then stops partway, with the older code in the stacks before the failure and the newer code in the others. Delete the dashboard's stack before dispatching the deploy:

```bash
aws cloudformation delete-stack --stack-name WosObservabilityStack
aws cloudformation wait stack-delete-complete --stack-name WosObservabilityStack
```

The stack holds the dashboard and a saved query, and the next deploy of a version that has it creates it again.

### Reverting a Flink version upgrade

A Flink version upgrade changes the runtime in [flink-stack.ts](../infra/lib/flink-stack.ts) and the JAR. Managed Flink restores a snapshot only into the Flink version that wrote it or a newer one, and `just live-up` and the app's switch start from the newest snapshot. Once the application has run on the newer version, start it once by hand after the revert:

1. Stop the application: `just live-down`, or, if the job is failing, `aws kinesisanalyticsv2 stop-application --application-name wos-stream-intelligence --region us-east-1 --force`.
2. Merge the revert, then dispatch `backend-deploy` and then `flink-deploy`.
3. List the snapshots, oldest first, with the runtime that wrote each:
   ```bash
   aws kinesisanalyticsv2 list-application-snapshots --application-name wos-stream-intelligence --region us-east-1 \
     --query 'sort_by(SnapshotSummaries,&SnapshotCreationTimestamp)[].[SnapshotCreationTimestamp,SnapshotName,RuntimeEnvironment]' --output text
   ```
4. If `wos.events.v1` still holds every event since the newest snapshot of the older runtime, start from that snapshot. The job reads those events again and emits their stays again under the same ids. The topic keeps events for 7 days, Confluent's default, unless its `retention.ms` was changed.
   ```bash
   aws kinesisanalyticsv2 start-application --application-name wos-stream-intelligence --region us-east-1 \
     --run-configuration '{"FlinkRunConfiguration":{"AllowNonRestoredState":true},"ApplicationRestoreConfiguration":{"ApplicationRestoreType":"RESTORE_FROM_CUSTOM_SNAPSHOT","SnapshotName":"<name>"}}'
   ```
   Otherwise start without state. The job then resumes from the offsets it committed to Kafka, and a trip in progress starts over: its live statistics count from the restart, and a stay open across it loses its start.
   ```bash
   aws kinesisanalyticsv2 start-application --application-name wos-stream-intelligence --region us-east-1 \
     --run-configuration '{"FlinkRunConfiguration":{"AllowNonRestoredState":true},"ApplicationRestoreConfiguration":{"ApplicationRestoreType":"SKIP_RESTORE_FROM_SNAPSHOT"}}'
   ```
5. The next `just live-down` writes a snapshot of the older version, and `just live-up` and the switch start from it.

## 6. Deploying from a laptop

Use `just bootstrap-deploy-backend`. It checks the AWS account and reuses the broker address stored in SSM, which a plain `cdk deploy` does not.

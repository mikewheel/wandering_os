# Major-version upgrades

Packages and runtimes whose next major version the current version ranges do not allow. Each was tried in a scratch copy on 2026-12-21: installed, then typechecked and tested with the suites that cover it.

| Upgrade | From → to | Trial result | Work | Risk |
|---|---|---|---|---|
| [TypeScript](#typescript-7) | 6.0 → 7.1 | Typecheck passes in every workspace | Change one version range | Low |
| [Anthropic SDK](#anthropic-sdk-1) | 0.72 → 1.24 | Typecheck and 83 responder tests pass | Change one version range, then one live `@bot` reply | Low |
| [`@aws-crypto/sha256-js`](#smaller-libraries) | 5.2 → 6.0 | 139 shared tests pass | Change one version range | Low |
| [jsdom](#smaller-libraries) | 29 → 31 | 187 web tests pass | Change one version range | Low |
| [Lambda runtime and CI](#nodejs-24-on-lambda-and-in-ci) | Node 22 → 24 | 54 infra tests and `cdk synth` pass, 14 functions on `nodejs24.x` | Replace the runtime and the esbuild target in four stacks, and the Node version in five workflows | Low |
| [MapLibre GL](#maplibre-gl-6) | 5.24 → 6.23 | Tests pass. Typecheck and build fail: the package has no default export | Change two imports, then check both maps by eye | Medium |
| [Flink on MSF](#flink-2) | 1.20 → 2.3 | The Flink tests pass on 2.3.0. On a local 2.3.0 cluster the job runs and a 1.20 savepoint restores | Change the versions in Gradle and the stack, the restart metric of the live smoke and the docs, then run three workflows in one sitting. Afterwards 1.20 cannot read the saved state. | Medium |

The first five can ship together. MapLibre and Flink each need their own change and a manual check.

## TypeScript 7

TypeScript 7 is the compiler rewritten in Go. The project uses `tsc` only for `--noEmit` typechecks: Vitest, Vite, esbuild and tsx compile with esbuild. Nothing in the repository imports the `typescript` package.

1. Set `"typescript": "^7.1.2"` in the root [package.json](../../package.json).
2. Run `npm run typecheck --workspaces`.

## Anthropic SDK 1

Version 1.0 sends API version `2026-10-21` by default. That version removes `temperature`, `top_p` and `top_k`, rejects documents in assistant turns and citations in user turns, and drops some Admin API fields. The responder sends none of these. The SDK also changes how API keys are sent (`Authorization: Bearer`); the responder calls `api.anthropic.com` directly with no proxy, so nothing else changes.

Migration guide: https://platform.claude.com/docs/en/api/migration-2026-10-21

1. Set `"@anthropic-ai/sdk": "^1.24.0"` in [services/responder/package.json](../../services/responder/package.json).
2. Run the responder tests. They replace the client with a stub, so after deploying, send one `@bot` note and check that a reply arrives.

The bot runs `claude-sonnet-5` with thinking disabled. A move to `claude-sonnet-5-5` is a separate decision: that model rejects `thinking: {type: "disabled"}` and needs `{type: "between_tools"}` at effort `high` or below.

## Smaller libraries

- **`@aws-crypto/sha256-js` 6:** used in [services/shared](../../services/shared/) to sign requests. Change the range in its `package.json`.
- **jsdom 31:** test environment for the web unit tests only. Change the range in [web/package.json](../../web/package.json).

## Node.js 24 on Lambda and in CI

Node 22 reaches end of life in April 2027. CDK already offers `NODEJS_24_X`.

| File | Change |
|---|---|
| [infra/lib/api-stack.ts](../../infra/lib/api-stack.ts), [mcp-stack.ts](../../infra/lib/mcp-stack.ts), [web-stack.ts](../../infra/lib/web-stack.ts), [kafka-consumer.ts](../../infra/lib/kafka-consumer.ts) | `Runtime.NODEJS_22_X` → `NODEJS_24_X`, esbuild `target: 'node22'` → `'node24'` |
| [infra/test/bundling.test.ts](../../infra/test/bundling.test.ts) | The expected esbuild target |
| `.github/workflows/backend-*.yml`, `web-*.yml` | `node-version: 24` |
| [package.json](../../package.json) | `"engines": {"node": ">=24"}` |

Sharp 0.35 and the neo4j driver both support Node 24. The deploy runs the existing end-to-end smoke check.

## MapLibre GL 6

Version 6 ships ES modules without a default export.

1. In [web/src/components/MapView.tsx](../../web/src/components/MapView.tsx) and [AtlasView.tsx](../../web/src/components/AtlasView.tsx), replace `import maplibregl, { type Map as MLMap } from 'maplibre-gl'` with `import * as maplibregl from 'maplibre-gl'`, and keep the type import separate.
2. Read the [MapLibre 6 changelog](https://github.com/maplibre/maplibre-gl-js/blob/main/CHANGELOG.md) for changed map options, marker and popup behavior, and style handling.
3. Run `npm run build` and the Playwright tests, then open the homepage and a trip page with `npm run dev`. Check the routes, markers, popups and the stray-capture list, on desktop and phone widths.

## Flink 2

Amazon Managed Service for Apache Flink runs Flink 2.3.0, on Java 17 only ([2.3 notes](https://docs.aws.amazon.com/managed-flink/latest/java/flink-2-3.html), [breaking changes since 1.x](https://docs.aws.amazon.com/managed-flink/latest/java/flink-2-2.html#flink-2-2-breaking-changes)). The job's Java source compiles and passes its tests on Flink 1.20.5 and on 2.3.0. The switch changes versions, the runtime, one metric name and the docs, and ships in one sitting.

### Edits

Change the synth test first. It fails until the stack changes.

- [infra/test/synth.test.ts](../../infra/test/synth.test.ts): `FLINK-2_3` in the title and the assertion of the test "MSF app is defined (FLINK-1_20, snapshots on) but never auto-started".
- [infra/lib/flink-stack.ts](../../infra/lib/flink-stack.ts): `runtimeEnvironment: 'FLINK-2_3'`.
- [flink/build.gradle](../../flink/build.gradle):
  - `flinkVersion = '2.3.0'`, the version `FLINK-2_3` runs, and `kafkaConnectorVersion = '5.1.0-2.3'`.
  - Delete the `compileJava` block that sets `options.release = 11`. Main code then compiles to Java 17 bytecode, like the tests.
  - Delete the `org.lz4:lz4-java` capability rule. kafka-clients 4.2.0, which the 2.3 connector brings, depends on the `at.yawk.lz4` fork that the rule picks, so nothing conflicts.
  - Rewrite the comments on the version pins and the Java target: Flink 2.3.0 for `FLINK-2_3`, the connector built for it, `aws-kinesisanalytics-runtime` 1.2.0 as listed for 2.3, and Java 17 on the runtime.
- [flink/dev/docker-compose.yml](../../flink/dev/docker-compose.yml): `image: flink:2.3.0-scala_2.12-java17` for both Flink services, and the header comment.
- [tools/bin/live-smoke.sh](../../tools/bin/live-smoke.sh): `fullRestarts` → `numRestarts` in the comment, the CloudWatch query and the log line. Flink 2 has no `fullRestarts`, and the script counts a missing datapoint as healthy, so the old name would never fail the check.
- [infra/lib/ci-stack.ts](../../infra/lib/ci-stack.ts): the comment on the `FlinkLiveSmokeMetrics` statement names `fullRestarts`. The grant covers any metric, so only the comment changes.
- [flink/README.md](../../flink/README.md): delete the gotcha "Main code compiles to Java 11 bytecode".
- [infra/docs/wos-flink-stack.md](../../infra/docs/wos-flink-stack.md): runtime `FLINK-2_3`.
- [stack-flink.mmd](../diagrams/src/stack-flink.mmd) and [delivery-ops.mmd](../diagrams/src/delivery-ops.mmd): `FLINK-2_3` and "Flink 2.3 (Java 17)". Re-render both SVGs and change the Lucid pages to match, as the `regenerate-diagrams` skill describes.

`aws-kinesisanalytics-runtime` stays at 1.2.0, and `flink-ci.yml` and `flink-deploy.yml` already build with Java 17.

### Runbook

Begin each of steps 3 to 5 with the application stopped (`READY`), and leave the live switch in the app alone until step 5 has finished. CloudFormation applies a runtime change to a running application at once, with the JAR the application already has, and a start between steps 3 and 4 runs the 1.20 JAR on the 2.3 runtime.

1. Record the starting point: the name and time of the newest snapshot, which is the last one a 1.20 job can read, and the retention of `wos.events.v1`.
   ```bash
   aws kinesisanalyticsv2 describe-application --application-name wos-stream-intelligence --region us-east-1 \
     --query 'ApplicationDetail.[ApplicationStatus,RuntimeEnvironment,ApplicationVersionId]' --output text
   aws kinesisanalyticsv2 list-application-snapshots --application-name wos-stream-intelligence --region us-east-1 \
     --query 'sort_by(SnapshotSummaries,&SnapshotCreationTimestamp)[-1].[SnapshotName,SnapshotCreationTimestamp]' --output text
   confluent kafka topic configuration list wos.events.v1 --cluster <cluster id>
   ```
   The last command lists the topic's settings, `retention.ms` among them, and changes nothing; the topic's Configuration tab in the Confluent Cloud console shows the same. [The Terraform](../../infra/confluent/main.tf) sets no retention, so it is Confluent's default of 604800000 (7 days) unless someone changed it in Confluent. A rollback restores this snapshot fully only while the topic still holds every event since the snapshot. If the snapshot is older than the retention already, `just live-up` and then `just live-down` write a new one; record that one.
2. Merge once `flink-ci` and `backend-ci` pass.
3. `gh workflow run backend-deploy.yml --ref main`. Afterwards the first command of step 1 prints `READY` and `FLINK-2_3`.
4. `gh workflow run flink-deploy.yml --ref main`. Its log prints the new `CodeMD5`.
5. `gh workflow run flink-live-smoke.yml --ref main`, about $0.05. It starts the job from the newest snapshot, reads `numRestarts` and stops the job with a snapshot. If the application was not `READY`, the smoke logs `aborting untouched` and passes without starting the job. Otherwise check:
   - The smoke's log line `numRestarts(recent max)=` shows `0` or `0.0`. `None` means CloudWatch had no datapoint, so the restart check did not run.
   - In the log group `WosFlinkStack-MsfLogs…`, no line from that start contains `Skipping savepoint state for operator`. The job starts with `AllowNonRestoredState`, so Flink drops snapshot state that matches no operator and logs only that line.
6. Check stays before the next trip, so that any rollback happens with no trip in progress: `just live-up`, `just replay --trip <id>` for a short past trip that has stays, and `just live-down` once the job has emitted them. Each stay the job emits shows in the log group `WosGraphStack-GraphWriterLogs…` as a `processed` line with `"type":"stay"` and `"topic":"wos.derived.v1"`, logged after the replay began, with `"outcome":"duplicate"` for a stay the graph already holds. The trip's page looks the same either way, because a replayed stay keeps its id. The next trip shows whether live statistics appear.

### Rollback

After a downgrade, Managed Flink restores state only from a snapshot taken with the older version or an earlier one ([downgrade precautions](https://docs.aws.amazon.com/managed-flink/latest/java/precautions.html#downgrading-precautions)). In a local trial, Flink 1.20 failed on a 2.3 savepoint with `Unrecognized checkpoint version number: 6`. `just live-up` and the app's switch always start from the newest snapshot.

1. Stop the application: `just live-down` if it is running, or `aws kinesisanalyticsv2 stop-application --application-name wos-stream-intelligence --region us-east-1 --force` if it is stuck starting or restarting. Step 3 does not use the 2.3 snapshot that `live-down` writes.
2. Merge a revert, then dispatch `backend-deploy` and `flink-deploy`.
3. Once a stop on 2.3 has written a snapshot, as step 5 of the runbook does, start once by hand from the snapshot recorded in step 1 of the runbook:
   ```bash
   aws kinesisanalyticsv2 start-application --application-name wos-stream-intelligence --region us-east-1 \
     --run-configuration '{"FlinkRunConfiguration":{"AllowNonRestoredState":true},"ApplicationRestoreConfiguration":{"ApplicationRestoreType":"RESTORE_FROM_CUSTOM_SNAPSHOT","SnapshotName":"<recorded name>"}}'
   ```
   The job then reads again every event since that snapshot that `wos.events.v1` still holds, and raises no error for the events the topic no longer holds. Stay ids repeat, and the consumers of `wos.derived.v1` accept repeats. To start without state instead:
   ```bash
   aws kinesisanalyticsv2 start-application --application-name wos-stream-intelligence --region us-east-1 \
     --run-configuration '{"FlinkRunConfiguration":{"AllowNonRestoredState":true},"ApplicationRestoreConfiguration":{"ApplicationRestoreType":"SKIP_RESTORE_FROM_SNAPSHOT"}}'
   ```
   Either way, `just live-down` afterwards writes a 1.20 snapshot for `live-up` and the switch to start from.
4. Choose the start in step 3 by the age of the recorded snapshot:
   - Younger than the retention read in step 1 of the runbook: start from the snapshot. It rebuilds the state of trips in progress.
   - Older: a start from the snapshot begins at the oldest event the topic holds and rebuilds each trip from there. That keeps at least as much of a trip in progress as a start without state, but a finished trip that spans that event gets a second, shorter stay under another id, which `just replay` does not remove. With a trip in progress and no such finished trip, start from the snapshot; otherwise start without state.

   A start without state resumes from the committed Kafka offsets and leaves a trip in progress without state for the rest of the trip:
   - Its live statistics count distance from the restart.
   - A stay open across the restart loses its start. It comes out shorter and under another id, or not at all if the rest lasts under 10 minutes.
   - `just replay` cannot restore the state, because replayed events have state of their own in the job. A replay after the trip adds the full stay to the graph next to the shorter one.

`RollbackApplication` undoes only the latest update of the application, and the switch makes two, so it does not apply.

### Risks

- The job has not run on Managed Flink 2.3. On a local 2.3.0 cluster the job runs, and a savepoint from 1.20 restores with its open stays and trip totals. The first `backend-deploy` shows whether CloudFormation accepts `FLINK-2_3`; a rejection rolls the stack back and leaves the application as it was. The first live smoke shows whether the job starts under Managed Flink's rules for job configuration, and the application log of that start shows whether a real 1.20 snapshot restores into every operator.
- Whether Managed Flink 2.3 publishes `numRestarts` at the application metrics level the stack sets is unverified. If it does not, the smoke test logs `None`, and only the graceful stop at its end catches a crash loop.
- AWS documents a way back through CloudFormation with the earlier runtime, the earlier code and a snapshot from before the upgrade. That path is untested.
- The deploy role can describe, update, start and stop the application and list its snapshots. It cannot delete a snapshot or call `RollbackApplication`. Rolling back needs neither.
- System rollback is off: `flink-stack.ts` sets no `applicationSystemRollbackConfiguration`. AWS recommends it before a major upgrade, but it acts when an update of a running application fails, and this update runs while the application is stopped.
- State: AWS lists POJOs without collections as compatible across the upgrade and anything serialized with Kryo as incompatible. The job keeps POJOs of primitives, boxed numbers and strings, lists of POJOs declared with `Types.LIST`, and counts in a `MapState<String, Long>`. `ReplayTest` runs with generic types switched off, so a Kryo fallback fails it.
- Flink 2.3 changed the default of watermark alignment, and Managed Flink keeps the old default. The job emits no watermarks.

## Not planned

- **Xcode** is current (27.3). The app builds with Swift 5 language mode. Moving to Swift 6 strict concurrency is a larger project with no current reason.
- **Java 21 for Flink:** MSF does not offer it for Flink 2.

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
| [Flink on MSF](#flink-2) | 1.20 → 2.3 | 61 Flink tests pass after three source changes, which also pass on 1.20 | Change three lines of Java and the versions in Gradle and the stack, then a one-way state migration | Medium |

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

Amazon Managed Service for Apache Flink runs Flink 2.2 and 2.3 ([supported versions](https://docs.aws.amazon.com/managed-flink/latest/java/release-version-list.html), [2.3 notes](https://docs.aws.amazon.com/managed-flink/latest/java/flink-2-3.html)). The job uses the DataStream API, which Flink 2 keeps, and Java 17, which Flink 2 recommends. A Kafka connector release built for 2.3 exists (`5.1.0-2.3`).

1. Replace the APIs that Flink 2 removed. Each replacement already exists in 1.20, so this step can ship first:
   - In [StayPointDetector.java](../../flink/src/main/java/dev/wanderingos/flink/StayPointDetector.java) and [LiveStatsFunction.java](../../flink/src/main/java/dev/wanderingos/flink/LiveStatsFunction.java), `open(Configuration parameters)` becomes `open(OpenContext openContext)`, imported from `org.apache.flink.api.common.functions`.
   - In [ReplayTest.java](../../flink/src/test/java/dev/wanderingos/flink/ReplayTest.java), `env.getConfig().disableGenericTypes()` becomes `rocksDb.set(PipelineOptions.GENERIC_TYPES, false)` on the configuration the environment is built from.
2. In [flink/build.gradle](../../flink/build.gradle), set `flinkVersion = '2.3.1'` and `kafkaConnectorVersion = '5.1.0-2.3'`. Recheck the lz4 dependency rule next to them.
3. In [infra/lib/flink-stack.ts](../../infra/lib/flink-stack.ts), set `runtimeEnvironment: 'FLINK-2_3'`.
4. Run `flink/gradlew -p flink test`.
5. Deploy while the job is stopped. Start it with `just live-up` and check that stays and live statistics still appear.

**State.** A snapshot taken on Flink 2 cannot be restored on Flink 1.x ([migration guide](https://aws.amazon.com/blogs/big-data/migrate-to-apache-flink-2-2-on-amazon-managed-service-for-apache-flink/)). The job's state is only open stays and per-trip counters, and the next replay rebuilds both, so starting fresh is an option if the upgrade has to be undone.

**Watermark alignment.** Flink 2.3 changed its default, and MSF pins it to keep old jobs stable. The job does not use watermark alignment.

## Not planned

- **Xcode** is current (27.3). The app builds with Swift 5 language mode. Moving to Swift 6 strict concurrency is a larger project with no current reason.
- **Java 21 for Flink:** MSF does not offer it for Flink 2.

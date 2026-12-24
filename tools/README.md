# Operator tools

Command-line tools for running Wandering OS from a laptop: rebuild the graph, follow an event through the logs, publish trips, manage access tokens, import old photos, control the Flink job, check costs, render the diagrams, and install the app on a phone.

## Entry points

Each tool is one file with a recipe in the [justfile](../justfile). Flags go after the recipe name.

| Command | Runs | Does |
| --- | --- | --- |
| [`just replay`](#replay) | [src/replay.ts](src/replay.ts) | Sends archived events back through Kafka |
| [`just trace`](#trace) | [src/trace.ts](src/trace.ts) | Follows one event through the ledger and the logs |
| [`just publish`](#publish) | [src/publish.ts](src/publish.ts) | Publishes a trip page, or rebuilds the homepage atlas |
| [`just mint-token`](#mint-token-list-tokens-revoke-token) | [src/mint-token.ts](src/mint-token.ts) | Creates an access token |
| [`just list-tokens`](#mint-token-list-tokens-revoke-token) | [src/list-tokens.ts](src/list-tokens.ts) | Lists issued tokens |
| [`just revoke-token`](#mint-token-list-tokens-revoke-token) | [src/revoke-token.ts](src/revoke-token.ts) | Deletes tokens |
| [`just import-photos`](#import-photos) | [src/import-photos.ts](src/import-photos.ts) | Turns a folder of photos into a trip |
| [`just live-up`](#live-up-and-live-down) | [bin/live-up.sh](bin/live-up.sh) | Starts the Flink job |
| [`just live-down`](#live-up-and-live-down) | [bin/live-down.sh](bin/live-down.sh) | Stops the Flink job |
| [`just live-smoke`](#live-up-and-live-down) | [bin/live-smoke.sh](bin/live-smoke.sh) | Starts the job, checks it, stops it |
| [`just cost-report`](#cost-report) | [bin/cost-report.sh](bin/cost-report.sh) | Prints 30 days of AWS cost |
| [`just diagrams`](#diagrams) | [src/diagrams.ts](src/diagrams.ts) | Renders the Mermaid diagrams to SVG |
| [`just flash`](#flash) | [flash.sh](flash.sh) | Installs the iOS app on a connected iPhone |
| [`just bootstrap-smoke`](#smoke-test) | [src/smoke.ts](src/smoke.ts) | Tests a deployed backend |
| [`npx tsx tools/src/fixtures.ts`](#fixtures) | [src/fixtures.ts](src/fixtures.ts) | Regenerates the web viewer's sample trips |
| [`python3 tools/mock_server.py`](#mock-server) | [mock_server.py](mock_server.py) | Stands in for the backend during app development |

- `src/` holds TypeScript CLIs, run with `tsx` and no build step. They import the event schema, Kafka and token code from [services/shared](../services/shared/README.md).
- `bin/` holds shell scripts around the AWS CLI.
- [fixture-media/](fixture-media/README.md) holds the recordings that the sample trips play.

## Credentials and environment

Export `AWS_PROFILE=wandering_os` and `AWS_REGION=us-east-1` first. `import-photos`, `diagrams`, `flash`, `fixtures` and the mock server do not use AWS.

| Variable | Used by | Where to find the value |
| --- | --- | --- |
| `WOS_ARCHIVE_BUCKET` | replay, publish | `WosCoreStack` output `ArchiveBucketName` |
| `WOS_ASSETS_BUCKET` | publish | `WosCoreStack` output `AssetsBucketName` |
| `WOS_LEDGER_TABLE` | replay, publish, trace (optional) | `WosCoreStack` output `LedgerTableName` |
| `WOS_ZONES_TABLE` | publish | `WosCoreStack` output `ZonesTableName` |
| `WOS_WEB_BUCKET` | publish | `WosWebStack` output `BlogBucketName` |
| `WOS_WEB_URL` | publish, optional | `https://travel.michaelwheeler.ai`; prints full page links |
| `WOS_KAFKA_BROKERS` | replay | SSM parameter `/wos/kafka/bootstrap` |
| `WOS_KAFKA_API_KEY`, `WOS_KAFKA_API_SECRET` | replay | `username` and `password` in the secret at `WosBusStack` output `KafkaSecretArn` |
| `WOS_GRAPH_URI`, `WOS_GRAPH_USER`, `WOS_GRAPH_PASSWORD` | publish | `uri`, `username` and `password` in the secret at `WosGraphStack` output `GraphSecretArn` |
| `WOS_PRODUCE_URL` | import-photos | `https://api.travel.michaelwheeler.ai/v1/produce` |
| `WOS_OWNER_TOKEN` | import-photos, smoke test | Your owner token |
| `WOS_MSF_APP` | live-up, live-down, live-smoke | Defaults to `wos-stream-intelligence` |

To read a stack output:

```sh
aws cloudformation describe-stacks --stack-name WosCoreStack \
  --query "Stacks[0].Outputs[?OutputKey=='ArchiveBucketName'].OutputValue" --output text
```

## replay

Reads events from the S3 archive and sends them to `wos.events.v1` again, in the order they were first received. Use it to rebuild the graph after losing it or after a schema change.

```sh
just replay --dry-run                  # count events and show the first 10
just replay --trip <tripId> --reset    # reprocess one trip
just replay --reset                    # reprocess everything
```

| Flag | Effect |
| --- | --- |
| `--trip <id>` | Only events with this trip id |
| `--since <iso>` | Only events created at or after this time: a date such as `2026-07-04`, which means midnight UTC, or a time with its offset, such as `2026-07-04T18:00:00Z` |
| `--reset` | Clears the chain positions and counts of the trip in `--trip`, or of every trip in the ledger, reads the archive, then clears `graphedAt` of the events it sends. Without it, the graph-writer skips events it has already processed. With `--since`, the positions stay |
| `--dry-run` | Prints and exits |

- Every consumer receives the replayed events and handles repeats: the archiver overwrites the same objects, and the live-publisher rewrites the trip pages. The live-publisher sees each event only after the graph-writer has stored it, so a trip's last render comes from a complete graph. Two kinds of record can reach it sooner, because the publishers read them from the ledger: a `trip_delete`, which takes the page down, and the edits and deletes of a batch that the graph-writer could not write.
- With `--reset`, notes that start with `@bot` go to the bot again. The reply keeps its id and does not appear twice, but each one costs a model call and counts toward the daily limit of 30.
- Edits and deletes in the archive are written to the ledger before anything is sent, so deleted events stay hidden during a replay.
- A trip with a `trip_delete` anywhere in the archive stays deleted. Before anything is sent, the tool writes the trip's tombstone to the ledger, also when the `trip_delete` lies outside `--trip` or `--since`. It sends the `trip_delete` events in scope and leaves out every other event of those trips, and says how many it left out. With a `trip_delete` in the archive the tool needs `WOS_LEDGER_TABLE`, as it does for `--reset`.
- The tool connects to Kafka before it changes anything. `cannot connect to Kafka` means a wrong address or key. `WOS_KAFKA_API_KEY` and `WOS_KAFKA_API_SECRET` go together: set both, or neither for a local broker without sign-in.
- `no archived event matches` means that the bucket is wrong or empty, or that no event has the trip id or is as recent as `--since`. A dry run reports it too.
- An archived event that fails schema validation stops the run, and the error names its object. `just replay --dry-run` reads and checks the whole archive and changes nothing, so run it before `--reset`.
- A run with `--reset` that stops part way leaves trips without their chain positions. Run it again until it ends with `replay complete`, or the next event of a trip is not linked to its earlier ones.

## trace

Follows one event through the logs of every stage, with the delay after the API received it.

```sh
just trace <eventId>
just trace <eventId> --since 7d    # search the last 7 days
just trace <requestId>             # every event of one /v1/produce call
just trace <tripId> --json
```

```text
trace 30135593-5f8a-4c51-9d2e-7b6a1c0e4f21 · 2026-12-21 23:44:19.491 to 2026-12-22 09:00:00.000 UTC
ledger  note · trip sf-ai-week-2026 · seq 01MADGE2F3B21N2PWX2EA1VENK · produced · received 2026-12-21 23:54:19.491 · archived +1.6 s · graphed +3.3 s
2026-12-21 23:54:19.480    +0.0 s  produce         request               requestId=Ix2rChLRIAMEZIw= events=1 eventIds=30135593-5f8a-4c51-9d2e-7b6a1c0e4f21  [invocation 210 ms, 98 MB]
2026-12-21 23:54:19.689    +0.2 s  produce         accepted              requestId=Ix2rChLRIAMEZIw= duplicate=false produced=true
2026-12-21 23:54:19.721    +0.2 s  api-access      POST /v1/produce 202  requestId=Ix2rChLRIAMEZIw= path=/v1/produce responseLatency=241 integrationLatency=230 integrationStatus=200 lambdaRequestId=0a1b2c3d-1111-4222-8333-444455556666 responseLength=84
2026-12-21 23:54:20.854    +1.4 s  archiver        batch                 count=1 eventIds=30135593-5f8a-4c51-9d2e-7b6a1c0e4f21 spans=wos.events.v1/3:1339 requestIds=Ix2rChLRIAMEZIw=  [invocation 77 ms, 88 MB]
2026-12-21 23:54:21.091    +1.6 s  archiver        archived              topic=wos.events.v1 partition=3 offset=1339 lagMs=1363 tookMs=237 requestId=Ix2rChLRIAMEZIw= key=events/2026/12/21/30135593-5f8a-4c51-9d2e-7b6a1c0e4f21/event.json
2026-12-21 23:54:22.452    +3.0 s  graph-writer    batch                 count=2 eventIds=30135593-5f8a-4c51-9d2e-7b6a1c0e4f21,0197ec00-0000-4000-8000-000000000044 spans=wos.events.v1/3:1339-1340 requestIds=Ix2rChLRIAMEZIw=  [invocation 402 ms, cold start 812 ms, 140 MB]
2026-12-21 23:54:22.770    +3.3 s  graph-writer    processed             topic=wos.events.v1 partition=3 offset=1339 lagMs=3091 tookMs=318 requestId=Ix2rChLRIAMEZIw= outcome=graphed
2026-12-21 23:54:23.100    +3.6 s  live-publisher  batch                 count=2 eventIds=30135593-5f8a-4c51-9d2e-7b6a1c0e4f21,0197ec00-0000-4000-8000-000000000044 spans=wos.graphed.v1/1:880-881 requestIds=Ix2rChLRIAMEZIw=  [invocation 1204 ms, 161 MB]
```

| Flag | Effect |
| --- | --- |
| `--since <duration>` | Search from this long ago, such as `7d`, `12h` or `90m`. Without it the search starts 10 minutes before the event's `receivedAt`, or 24 hours ago when the ledger has no row |
| `--json` | Prints the ledger row, the lines and the invocations as JSON |

- The id is an event id, the API Gateway request id of a `/v1/produce` call (the `apigw-requestid` response header, or `requestId` in the produce log), or a trip id.
- The request that a line names in `requestId`, such as the `/v1/produce` call that sent an event, adds its line from the API access log. It is shown as `api-access` with the route and status, such as `POST /v1/produce 202`, and its invocation is the function invocation that served the request. A request that API Gateway answered without calling a function has only that line. A trip id also finds the access-log lines of requests whose path names the trip.
- A `batch` line's `requestIds` list every request in the Kafka batch, including requests that sent other events, and add no access-log lines.
- When the access-log query fails, for example in an account without the access log group, the trace prints the other lines and a `note` with the error, which `--json` gives as `accessLogError`.
- When the query for the invocations fails, for example on a Logs Insights timeout, the trace prints its lines without their durations and failures, and a `note` with the error, which `--json` gives as `invocationError`.
- With `WOS_LEDGER_TABLE` set, an event id also reads the event's ledger row: its `seq`, its status and when it was received, archived and graphed. Without it the tool reads the logs only.
- It runs CloudWatch Logs Insights queries over the log groups whose names start with `Wos`: one for the lines that contain the id, one over the access log for the requests those lines name, and one for the `REPORT` line, timeout or crash of each Lambda invocation that wrote them. The first line of each invocation shows its duration, cold start and memory.
- The text of the first query is in [src/trace-query.ts](src/trace-query.ts). The saved Logs Insights query `WosTrace` in [WosObservabilityStack](../infra/docs/wos-observability-stack.md#the-saved-query) reads it from there, so the console search and `just trace` match.
- It reads at most the first 1,000 lines of the window that name the id, and says when it reaches that limit, as a busy trip id can. A shorter `--since` shows later lines. The access-log lines of the requests those lines name come in addition, one per request.
- Fields that repeat the id or the ledger line (`type`, `tripId`, `seq`) are left out, and lists of more than three items are shortened.
- Log groups keep 30 days of lines, and the tool says so for an older event. It exits 1 when neither the ledger nor the logs know the id.
- It needs `logs:StartQuery`, `logs:GetQueryResults` and `dynamodb:GetItem` on the ledger table. Logs Insights charges $0.005 per GB scanned. A busy trip day writes about 7 MB of logs, so a query costs well under a cent.

## publish

Publishes a trip by the same code path as the publisher Lambda: loads the trip, applies the privacy zones, strips photo metadata, and writes the page data and photos to the site bucket.

```sh
just publish --trip <tripId>
just publish --trip <tripId> --from-archive
just publish --atlas
```

| Flag | Effect |
| --- | --- |
| `--trip <id>` | Publishes one trip |
| `--atlas` | Rebuilds the homepage map from every trip that is not hidden, held or deleted, and every event outside a trip. A trip whose `trip_start` has not arrived is left out and logged, unless it has been published |
| `--from-archive` | Reads only the S3 archive. It has no stays, so a trip's page keeps those it shows |

- It reads from the graph when `WOS_GRAPH_URI` is set and falls back to the archive when `WOS_ARCHIVE_BUCKET` is set. Set at least one.
- It refuses to run without `WOS_ZONES_TABLE`, so a page never goes out without the privacy zones applied.
- Set `WOS_LEDGER_TABLE`. Without it the tool cannot tell which trips are hidden, held or ahead of their `trip_start`, and publishes them. `POST /v1/trips/{tripId}/publish` unhides a hidden trip and releases a held one.
- A deleted trip is refused with `NOT published: <tripId> was deleted by a trip_delete` after its leftover files are removed. The publish route answers `410` for it, and the archive alone cannot publish it.

## mint-token, list-tokens, revoke-token

Tokens are 32 random bytes. The server keeps only their SHA-256 hashes, in the SSM parameter `/wos/tokens`.

| Role | Grants |
| --- | --- |
| `owner` | The HTTP API and the MCP server |
| `friend` | The MCP server |

```sh
just mint-token --role friend --label ada --ttl 30d
just list-tokens
just revoke-token --label ada
```

| Tool | Flags |
| --- | --- |
| `mint-token` | `--role owner\|friend` and `--label <name>` (required), `--ttl 30d` (also `12h`, `90m`) or `--expires <iso>`, `--dry-run` |
| `list-tokens` | `--json` |
| `revoke-token` | `--label <name>` (exact) or `--hash <prefix>`, `--dry-run`, `--force` |

- `mint-token` prints the token once. Store it right away.
- Revoking takes effect within five minutes, when the servers refresh their cached list.
- `revoke-token` refuses to delete the last owner token unless given `--force`.
- All three accept `--param <name>` to use another SSM parameter.

## import-photos

Turns a folder of geotagged photos into a trip. It reads the capture time and GPS position from each file's EXIF data, then uploads resized copies (2048 px JPEG) to the API between a `trip_start` and a `trip_end` event.

```sh
just import-photos ~/Photos/iceland --name "Iceland · Sep 2023" --dry-run
just import-photos ~/Photos/iceland --name "Iceland · Sep 2023"
just publish --trip <tripId>    # the import prints the id
```

| Flag | Effect |
| --- | --- |
| `--name <text>` | Trip name, required |
| `--dry-run` | Prints the plan and uploads nothing |
| `--endpoint <url>`, `--token <token>` | Override `WOS_PRODUCE_URL` and `WOS_OWNER_TOKEN` |
| `--concurrency <n>` | Parallel uploads, default 3 |

- It reads `.jpg`, `.jpeg`, `.png` and `.heic` files. HEIC needs macOS, whose `sips` command converts it.
- Every photo is converted before the first upload. If one cannot be read, the import stops and nothing is sent.
- Photos with no EXIF capture time are skipped with a warning. Photos with no GPS position are imported without a location.
- Only the top level of the folder is read.
- Ids come from the file contents. Importing the same folder again adds nothing. Adding or removing a photo changes the trip id and creates a second trip, so finish the folder before uploading.

## live-up and live-down

The Flink job costs about $5.30 a day while it runs, so start it for a trip and stop it afterwards. The live switch in the app does the same thing.

- `live-up` checks that the Kafka credentials are real, restores the latest snapshot and waits for `RUNNING`.
- `live-down` takes a savepoint, stops the job and waits for `READY`.
- `live-smoke` runs both, waits 90 s in between and fails if the job restarted. It exits without changes if the job is already running. `WOS_SMOKE_HEALTH_WAIT` changes the wait.

All three can be run again safely.

## cost-report

Prints the last 30 days of AWS cost by stack, the account total, links to the Confluent, Neo4j and Anthropic billing pages, and a monthly checklist.

## diagrams

Renders the Mermaid sources in [docs/diagrams/src](../docs/diagrams/src) to SVGs of the same name in [docs/diagrams](../docs/diagrams/README.md), where other docs embed them by path. On a Mac an unchanged source renders to the same bytes, so `git status` after a render lists only the SVGs whose sources changed.

```sh
just diagrams                        # every diagram
just diagrams stack-bus test-map     # the diagrams named
just diagrams --out /tmp/renders     # writes the SVGs to another folder
```

| Flag | Effect |
| --- | --- |
| `--out <folder>` | Writes the SVGs to this folder, creating it, in place of `docs/diagrams` |

- A diagram is named by its base name (`stack-bus`), its file name, or its path in docs/diagrams/src. A path to a file in another folder stops the run. To try a change, edit the source in docs/diagrams/src and render it with `--out`.
- It runs mmdc through `npx` with every package that shapes the output at a fixed version: `@mermaid-js/mermaid-cli`, `@mermaid-js/layout-elk`, `mermaid`, and `puppeteer`, which picks the Chromium build. The first run downloads them and a headless Chromium, which takes several minutes.
- The icons come from a fixed version of the Iconify `logos` set, which each render fetches from unpkg.com. A diagram with an icon that did not load, which Mermaid draws as a question mark, stops the run.
- Mermaid draws a frame behind each icon with rough.js, which places the frame's curve points at random unless it has a seed. The Mermaid config sets one, `handDrawnSeed`. A diagram's own `%%{init}%%` line adds to that config.
- Iconify names the ids inside each icon, such as its gradients, after the clock and a random number. The tool renames them `icon-1`, `icon-2` and so on, in order of first appearance, together with every reference to them.
- Mermaid measures text with the fonts installed on the machine, and the diagrams ask for Trebuchet MS, which macOS ships. A render on another operating system lays the diagrams out differently, so the committed SVGs come from a Mac.
- To move to newer versions, change `RENDERER` and `ICON_SET` in [src/diagrams.ts](src/diagrams.ts), render every diagram, and commit the SVGs with the change.

## flash

```sh
just flash          # Release build
just flash Debug
```

Builds the app with Xcode, installs it on a USB-connected iPhone and launches it. Xcode must be signed in to your Apple ID, and the phone needs Developer Mode on.

| Variable | Use |
| --- | --- |
| `WOS_DEVICE` | Device id from `xcrun devicectl list devices`, when detection fails |
| `WOS_XCODE` | Path to another Xcode, such as `/Applications/Xcode-beta.app` |

## Smoke test

`just bootstrap-smoke` finds the endpoints from the stack outputs and runs `src/smoke.ts`. `backend-deploy.yml` runs the same file after each deploy.

| Step | Passes when |
| --- | --- |
| Post a note to `/v1/produce` | The API answers `202` |
| Wait for the consumers | The ledger row shows the note archived and graphed within 90 s |
| Read the note through MCP | `get_event` returns it |
| Ask `/v1/uploads` for a link and `PUT` 16 bytes to it | S3 answers `200` |
| Post the note again, naming the upload | The API answers `202` with `duplicate: true`. Produce copied the file to `assets/` and sent nothing to Kafka |
| Post an event that names a file nobody uploaded | The API answers `409` with `code: "upload_missing"`, and stores nothing |

- The upload steps are the only test of the presigned link and the copy against S3. The unit tests sign links offline, and the deployed functions use the SDK version of the Lambda runtime.
- The run ends by deleting the note's ledger row, graph node and archive object, whether or not the upload steps passed.
- Each run leaves one 16-byte file at `assets/<eventId>/attachment.bin`. The deploy role has no access to the assets bucket, and no event refers to the file.

## Fixtures

`fixtures.ts` writes three sample trips to [web/public/fixtures](../web/public/fixtures), with photos and a video poster that it draws and the recordings in [fixture-media](fixture-media/README.md). It also writes the photos and recordings that the hand-written sample atlas names. The output is identical on every run. The web viewer and its tests read these files.

## Mock server

```sh
python3 tools/mock_server.py 8080
```

A Python server with no dependencies, for working on the app without AWS. Set the app's endpoints to `http://<mac-lan-ip>:8080/produce` and `/consume`, with the phone on the same Wi-Fi.

| Request | Answer |
| --- | --- |
| `POST …/produce` | Prints each event and saves file parts to `received_blobs/` |
| `POST …/uploads` | An upload link that points back at the mock, after the type and size checks of the real API |
| `PUT /uploads/<eventId>/attachment.<ext>` | Saves the body to `received_blobs/uploads/`. `403` when its length or content type differs from the link's, as S3 answers |
| `GET` | Two sample inbox events |

- An event that names its upload in `attachment.uploadKey` gets `409` with `code: "upload_missing"` until the file has been `PUT`.
- The accepted types and caps are a copy of the list in [services/api/src/attachments.ts](../services/api/src/attachments.ts).
- It listens on every network interface and prints the `Authorization` header, so keep your real owner token out of the app while using it.

## Tests

```sh
npm test --workspace tools
npm run typecheck --workspace tools
```

The tests mock AWS and mmdc, and need no account or browser.

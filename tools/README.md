# Operator tools

Command-line tools for running Wandering OS from a laptop: rebuild the graph, publish trips, manage access tokens, import old photos, control the Flink job, check costs, and install the app on a phone.

## Entry points

Each tool is one file with a recipe in the [justfile](../justfile). Flags go after the recipe name.

| Command | Runs | Does |
| --- | --- | --- |
| [`just replay`](#replay) | [src/replay.ts](src/replay.ts) | Sends archived events back through Kafka |
| [`just publish`](#publish) | [src/publish.ts](src/publish.ts) | Publishes a trip page, or rebuilds the homepage atlas |
| [`just mint-token`](#mint-token-list-tokens-revoke-token) | [src/mint-token.ts](src/mint-token.ts) | Creates an access token |
| [`just list-tokens`](#mint-token-list-tokens-revoke-token) | [src/list-tokens.ts](src/list-tokens.ts) | Lists issued tokens |
| [`just revoke-token`](#mint-token-list-tokens-revoke-token) | [src/revoke-token.ts](src/revoke-token.ts) | Deletes tokens |
| [`just import-photos`](#import-photos) | [src/import-photos.ts](src/import-photos.ts) | Turns a folder of photos into a trip |
| [`just live-up`](#live-up-and-live-down) | [bin/live-up.sh](bin/live-up.sh) | Starts the Flink job |
| [`just live-down`](#live-up-and-live-down) | [bin/live-down.sh](bin/live-down.sh) | Stops the Flink job |
| [`just live-smoke`](#live-up-and-live-down) | [bin/live-smoke.sh](bin/live-smoke.sh) | Starts the job, checks it, stops it |
| [`just cost-report`](#cost-report) | [bin/cost-report.sh](bin/cost-report.sh) | Prints 30 days of AWS cost |
| [`just flash`](#flash) | [flash.sh](flash.sh) | Installs the iOS app on a connected iPhone |
| [`just bootstrap-smoke`](#smoke-test) | [src/smoke.ts](src/smoke.ts) | Tests a deployed backend |
| [`npx tsx tools/src/fixtures.ts`](#fixtures) | [src/fixtures.ts](src/fixtures.ts) | Regenerates the web viewer's sample trips |
| [`python3 tools/mock_server.py`](#mock-server) | [mock_server.py](mock_server.py) | Stands in for the backend during app development |

- `src/` holds TypeScript CLIs, run with `tsx` and no build step. They import the event schema, Kafka and token code from [services/shared](../services/shared/README.md).
- `bin/` holds shell scripts around the AWS CLI.
- [fixture-media/](fixture-media/README.md) holds the recordings that the sample trips play.

## Credentials and environment

Export `AWS_PROFILE=wandering_os` and `AWS_REGION=us-east-1` first. `import-photos`, `flash`, `fixtures` and the mock server do not use AWS.

| Variable | Used by | Where to find the value |
| --- | --- | --- |
| `WOS_ARCHIVE_BUCKET` | replay, publish | `WosCoreStack` output `ArchiveBucketName` |
| `WOS_ASSETS_BUCKET` | publish | `WosCoreStack` output `AssetsBucketName` |
| `WOS_LEDGER_TABLE` | replay, publish | `WosCoreStack` output `LedgerTableName` |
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
| `--since <iso>` | Only events created at or after this time |
| `--reset` | Clears `graphedAt` in the ledger first, and the chain positions and counts of each trip. Without it, the graph-writer skips events it has already processed. With `--since`, the positions stay |
| `--dry-run` | Prints and exits |

- Every consumer receives the replayed events and handles repeats: the archiver overwrites the same objects, and the live-publisher rewrites the trip pages. The live-publisher sees each event only after the graph-writer has stored it, so a trip's last render comes from a complete graph.
- With `--reset`, notes that start with `@bot` go to the bot again. The reply keeps its id and does not appear twice, but each one costs a model call and counts toward the daily limit of 30.
- Edits and deletes in the archive are written to the ledger before anything is sent, so deleted events stay hidden during a replay.
- A trip with a `trip_delete` anywhere in the archive stays deleted. Before anything is sent, the tool writes the trip's tombstone to the ledger, also when the `trip_delete` lies outside `--trip` or `--since`. It sends the `trip_delete` events in scope and leaves out every other event of those trips, and says how many it left out. With a `trip_delete` in the archive the tool needs `WOS_LEDGER_TABLE`, as it does for `--reset`.
- An archived event that fails schema validation stops the run.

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
| `--atlas` | Rebuilds the homepage map from every visible trip and every event outside a trip |
| `--from-archive` | Reads only the S3 archive |

- It reads from the graph when `WOS_GRAPH_URI` is set and falls back to the archive when `WOS_ARCHIVE_BUCKET` is set. Set at least one.
- It refuses to run without `WOS_ZONES_TABLE`, so a page never goes out without the privacy zones applied.
- Set `WOS_LEDGER_TABLE`. Without it the tool cannot tell which trips are hidden and publishes them. A hidden trip is unhidden with `POST /v1/trips/{tripId}/publish`.
- A deleted trip counts as hidden: the tool removes its leftover files and prints the hidden-trip message. The publish route answers `410` for it, and the archive alone cannot publish it.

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

`fixtures.ts` writes three sample trips to [web/public/fixtures](../web/public/fixtures), with a photo and a video poster that it draws and the recordings in [fixture-media](fixture-media/README.md). It also writes the photos and recordings that the hand-written sample atlas names. The output is identical on every run. The web viewer and its tests read these files.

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

The tests mock AWS and need no account.

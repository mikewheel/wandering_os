# WosApiStack

The HTTP API the iOS app calls, at `https://api.travel.michaelwheeler.ai`. Every event enters the platform through `POST /v1/produce`. Source: [lib/api-stack.ts](../lib/api-stack.ts).

![API routes and what each Lambda reads and writes](../../docs/diagrams/stack-api.svg)

## Routes

Handlers are in [services/api/src](../../services/api/README.md).

| Route | Lambda | What it does |
| --- | --- | --- |
| `POST /v1/produce` | `ProduceFn` | Validates one event or a batch, stores the attachment in S3, writes the ledger row, publishes to `wos.events.v1`. A `trip_delete` also marks its trip deleted in the ledger before the event goes to Kafka |
| `POST /v1/uploads` | `UploadsFn` | Returns a one-hour presigned S3 `PUT` link for one attachment, under `uploads/` in the assets bucket |
| `GET /v1/consume` | `ConsumeFn` | Returns bot replies from the inbox table, without those that were deleted, by themselves or with their question or trip |
| `GET`, `PUT /v1/privacy-zones` | `ZonesFn` | Reads or replaces the privacy zones |
| `GET`, `POST /v1/live` | `LiveFn` | Reports, starts or stops the Flink application |
| `GET /v1/trips` | `TripsFn` | Lists the trips in the ledger, newest first, with whether each is hidden or held from friends. Scans the ledger table |
| `GET /v1/trips/{tripId}` | `TripsFn` | Returns one trip in the same shape. Answers `410` for a trip removed by `trip_delete` |
| `POST /v1/trips/{tripId}/publish` | `TripsFn` | Unhides the trip and invokes the publisher asynchronously. Answers `410` for a trip removed by `trip_delete` |
| `DELETE /v1/trips/{tripId}` | `TripsFn` | Hides the trip and removes its public files. The archive keeps its events. |
| `GET /v1/events/{eventId}` | `TripsFn` | Returns one event's current text, time and place: those of the newest edits, else the captured ones, from the ledger and the archived envelope. Answers `409` before the archiver has stored the event, `410` when its trip was deleted |
| `GET /v1/health` | `HealthFn` | Returns the deployed git commit and the last dependency check |

- Every route except `/v1/health` needs a bearer token with the `owner` role. The handlers check it against the hashes in `/wos/tokens` and cache that list for five minutes.
- Browsers may call the API from `https://<domainName>`, for owner mode on the site.
- A file part of a produce request is limited to 4 MB. A larger attachment, up to 250 MB (50 MB for an image), goes to S3 through a link from `/v1/uploads`, and `ProduceFn` copies it from `uploads/` to `assets/` when its event arrives.
- `/v1/live` returns immediately. Flink takes minutes to start or stop, so poll `GET /v1/live` until the status settles.

## Resources

| Logical name | Service | Details |
| --- | --- | --- |
| `HttpApi` | API Gateway HTTP API | Named `wos-api` |
| `HttpAccessLogs` | CloudWatch Logs | The access log of the `$default` stage, kept 30 days |
| `ProduceFn` | Lambda | 1024 MB, 29 s |
| `TripsFn` | Lambda | 256 MB, 29 s |
| `UploadsFn`, `ConsumeFn`, `ZonesFn`, `LiveFn` | Lambda | 256 MB, 10 s |
| `HealthFn` | Lambda | 256 MB, 5 s |
| `DependencyCheckFn`, `DependencyCheckSchedule` | Lambda and EventBridge | 256 MB, 60 s, every 30 minutes |
| `DependencyAlarm` | CloudWatch | The check failed twice in an hour, or did not run |
| `Api5xxAlarm` | CloudWatch | More than 5 server errors per 5 minutes, for 15 minutes |
| `ApiDomain`, `ApiMapping`, `ApiAlias` | API Gateway and Route 53 | `api.<domainName>`, when `domainReady=true` |

`DependencyCheckFn` connects to Kafka and the graph and looks for disabled or failing Kafka triggers. Both services are outside AWS, where no AWS metric shows an outage. It stores the result in the ledger for `/v1/health`, and about 1,500 short runs a month stay within the free tier.

API Gateway ends a request after 30 s, which caps the useful Lambda timeout at 29 s.

## Access log

The `$default` stage writes one JSON line per request to `HttpAccessLogs`.

| Field | Value |
| --- | --- |
| `requestId` | The API Gateway request id, which the client receives as the `apigw-requestid` header |
| `time` | When the request arrived |
| `routeKey`, `path` | The matched route, such as `POST /v1/produce`, and the path without its query string |
| `status`, `responseLength` | The status code and the size of the response in bytes |
| `responseLatency`, `integrationLatency` | Milliseconds in API Gateway in total, and in the function |
| `integrationStatus` | The status code that Lambda returned for the invoke: 200 whenever the function ran, including a run that threw |
| `lambdaRequestId` | The request id of the invocation that served the request, which is the `@requestId` of that invocation's log lines |
| `error`, `integrationError` | The error messages of API Gateway and of the integration |

- A line holds no source IP, user agent or query string. `GET /v1/consume` accepts `?token=`, and `$context.path` leaves the query string out.
- API Gateway writes `-` for a value it does not have, such as `lambdaRequestId` for a request that matched no route.
- `just trace` shows the line as `api-access`, for a request id and for the request that sent a traced event. In Logs Insights, `stats count() by routeKey, status` counts requests by route, so the stage keeps detailed metrics off.
- `HttpApiProps` has no access-log option, so the stack sets the settings on the `$default` stage that `HttpApi` creates. Its logical id, `HttpApiDefaultStage3EEB07D6`, does not change, and CloudFormation updates the stage in place.

## Configuration

Context keys: `confluentBootstrap`, `graphMode`, `domainName` and `domainReady`.

| Function | Environment variables |
| --- | --- |
| `ProduceFn` | `WOS_ASSETS_BUCKET`, `WOS_LEDGER_TABLE`, `WOS_TOKENS_PARAM`, `WOS_KAFKA_BROKERS`, `WOS_KAFKA_SECRET_ARN` |
| `UploadsFn` | `WOS_ASSETS_BUCKET`, `WOS_TOKENS_PARAM` |
| `ConsumeFn` | `WOS_INBOX_TABLE`, `WOS_LEDGER_TABLE`, `WOS_TOKENS_PARAM` |
| `ZonesFn` | `WOS_ZONES_TABLE`, `WOS_TOKENS_PARAM` |
| `LiveFn` | `WOS_TOKENS_PARAM`, `WOS_MSF_APP` |
| `TripsFn` | `WOS_LEDGER_TABLE`, `WOS_TOKENS_PARAM`, `WOS_WEB_BUCKET`, `WOS_DISTRIBUTION_ID`, `WOS_PUBLISHER_FN`, `WOS_ARCHIVE_BUCKET` |
| `HealthFn` | `WOS_LEDGER_TABLE`, and `WOS_BUILD_SHA`, taken from `GITHUB_SHA` at synth; `dev` elsewhere |
| `DependencyCheckFn` | `WOS_LEDGER_TABLE`, `WOS_KAFKA_BROKERS`, `WOS_KAFKA_SECRET_ARN`, `WOS_GRAPH_MODE`, `WOS_GRAPH_SECRET_ARN` |

## Outputs

| Output | Value |
| --- | --- |
| `ApiUrl` | The API Gateway endpoint. Copied to the `WOS_API_URL` GitHub variable. |
| `ApiCustomDomain` | `https://api.<domainName>`, when `domainReady=true` |

## Permissions

Every function except `HealthFn` and `DependencyCheckFn` can read `/wos/tokens`. In addition:

| Function | Can |
| --- | --- |
| `ProduceFn` | Read and write the assets bucket, read and write the ledger, read the Confluent secret |
| `UploadsFn` | Put objects under `uploads/` in the assets bucket. A link it signs carries the same right and no other. |
| `ConsumeFn` | Read the inbox table and the ledger |
| `ZonesFn` | Read and write the zones table |
| `LiveFn` | Describe, start and stop the one Flink application, and list its snapshots |
| `TripsFn` | Read and write the ledger, invoke `PublisherFn`, list and delete `trips/*` in the blog bucket, read and write `trips/index.json` and `atlas/data.json`, invalidate the distribution, read `events/*` in the archive bucket |
| `HealthFn` | Read the ledger |
| `DependencyCheckFn` | Write the ledger, read the Confluent and AuraDB secrets, list the account's event-source mappings |

IAM actions for Managed Flink use the `kinesisanalytics:` prefix. A `kinesisanalyticsv2:` action deploys without error and grants nothing.

# WosWebStack

Serves `https://travel.michaelwheeler.ai`: the web viewer, the published trip files and the `/mcp` endpoint, all through one CloudFront distribution. It also runs the two Lambdas that write the trip files. Source: [lib/web-stack.ts](../lib/web-stack.ts).

![CloudFront behaviors, origins, publishers and the WAF rule](../../docs/diagrams/stack-web.svg)

## Resources

| Logical name | Service | Purpose |
| --- | --- | --- |
| `BlogBucket` | S3, private, kept on stack delete | The site. CloudFront reads it through Origin Access Control. |
| `Distribution` | CloudFront, price class 100 | Serves the bucket and proxies `/mcp` |
| `TripDeepLinkFn` | CloudFront Function | Routes `/trips/<tripId>/` to the viewer |
| `SecurityHeaders` | CloudFront response headers policy | The site's Content-Security-Policy, HSTS, `nosniff` and referrer policy |
| `WebAcl` | WAF | Rate limit on `/mcp`, about $6 a month |
| `BlogAlias` | Route 53 | The domain's alias record, when `domainReady=true` |
| `PublisherFn` | Lambda, 1536 MB, 5 min | Full publish of one trip |
| `PublishFailureAlarm` | CloudWatch | Lambda dropped a publish. The API starts `PublisherFn` asynchronously, and Lambda drops an event after three failed runs. See [A publish has no effect](../../docs/OBSERVABILITY.md#a-publish-has-no-effect) |
| `LivePublisherFn` | Lambda, 1536 MB, 5 min | Updates pages as events arrive. Five minutes covers the `trip_end` run of a trip held until it ends, which encodes all of its photos |
| `PendingRebuildSchedule` | EventBridge rule, every minute | Invokes `LivePublisherFn` with `{"wos":"flush-pending"}` to rebuild the pages marked pending. See [The schedule](#the-schedule) |
| `OffsetLagAlarm` | CloudWatch | Live-publisher lag above 1000 for 30 minutes |
| `RebuildFailureFilter` | CloudWatch Logs metric filter | Counts the live-publisher's `flush failed` lines and [the lines of its failed runs](../../docs/OBSERVABILITY.md#lines-of-a-failed-run) as the metric `Wos/LivePublisher` `RebuildFailures` |
| `RebuildFailureAlarm` | CloudWatch | A failure in 3 of the last 12 five-minute periods. See [Failed rebuilds](#failed-rebuilds) |

## What is in the bucket

| Prefix | Written by |
| --- | --- |
| root | `web-deploy.yml`: the viewer build |
| `trips/<tripId>/` and `trips/index.json` | the publishers |
| `atlas/` | the publishers: data, photos, voice notes and videos for the homepage map |

## CloudFront paths

CloudFront uses the first matching pattern, in this order:

| Path | Origin | Cached for |
| --- | --- | --- |
| `mcp*` | MCP Lambda | not cached; all methods, HTTPS only |
| `*/live.json` | bucket | not cached |
| `*/data.json` | bucket | 30 s |
| `trips/index.json` | bucket | 30 s |
| `trips/*/` | bucket | 1 s; trip pages, rewritten to the viewer's `index.html`, which carries `Cache-Control: no-cache` |
| `trips/*` | bucket | 365 days; photos, voice notes, videos and video posters, whose keys contain the event id |
| everything else | bucket | managed `CACHING_OPTIMIZED` policy: 24 h, and 1 s for `index.html` |

Files that change must match a pattern above `trips/*`, or they stay cached for a year. The synth test checks the order.

### Trip links

Trip pages have no object in S3. `TripDeepLinkFn` handles them at the edge:

- `/trips/<tripId>/` is rewritten to `/index.html`, and the viewer reads the trip id from the path.
- `/trips/<tripId>` redirects with a 301 to the version with a trailing slash.
- Requests for files pass through.

CloudFront's custom error responses apply to the whole distribution, so mapping 404 to `/index.html` would also turn `/mcp` errors and missing JSON files into HTML pages.

### Security headers

`SecurityHeaders` adds four headers to every response except those of `mcp*`, which serves clients other than browsers. The values come from [web/src/securityHeaders.ts](../../web/src/securityHeaders.ts), which `vite preview` sends in the browser tests too.

| Header | Value |
| --- | --- |
| `Content-Security-Policy` | Where the page may load scripts, styles, images, media and workers from, and which hosts it may fetch from: the site, the API and the two map hosts |
| `Strict-Transport-Security` | `max-age=31536000`: browsers that have seen it use HTTPS for the domain for a year. It names no subdomains and asks for no preload list. |
| `X-Content-Type-Options` | `nosniff`: browsers run a file as a script or a stylesheet only if its `Content-Type` says so |
| `Referrer-Policy` | `strict-origin-when-cross-origin`: requests to other hosts, such as the tile servers, carry the site's origin and leave out the page's path and query, which can hold an owner token |

Each header replaces any header of the same name that an S3 object carries. The policy ships with `backend-deploy.yml` and the viewer with `web-deploy.yml`, so a viewer build that needs a new host goes out after the backend deploy that allows it.

### MCP origin

CloudFront adds the `x-origin-verify` header to `/mcp` requests. It cannot read Secrets Manager per request, so the header value is written into the distribution at deploy time.

## WAF

One rule, `mcp-rate-per-ip`, blocks an IP that sends more than 300 requests in 5 minutes to paths starting with `/mcp`. Other paths have no limit.

In the `AWS/WAFV2` metrics, the `WebACL` dimension is the name CloudFormation gives the ACL, `WebAcl-` and a suffix. The `Rule` dimension is `wos-web` for requests the default action allows, `wos-mcp-rate` for the rule, and `ALL` for both. The stack exposes the name as `webAclName`, taken from the first part of the ACL's `Ref`, `name|id|scope`.

## Publishers

| | `LivePublisherFn` | `PublisherFn` |
| --- | --- | --- |
| Source | [services/live-publisher](../../services/live-publisher/README.md) | [services/publisher](../../services/publisher/README.md) |
| Started by | Kafka: `wos.graphed.v1` (group `wos-live-publisher-graphed`), where the graph-writer forwards each record once stored, a `trip_delete` before it writes the batch, and an edit or delete also when that write fails. `PendingRebuildSchedule`: every minute | `POST /v1/trips/{tripId}/publish`. `just publish` runs the same code on your machine. |
| Writes | Pages of trips that received events, at most every 45 s per trip. A trip held until it ends gets its first page from its `trip_end` batch | Every file of one trip |

Both read trips from the graph and fall back to the S3 archive. In Neptune mode they read only the archive. `just publish` therefore works while the graph is down. A page built from the archive keeps the stays it shows, because stays are not archived. It can lack events that the graph has, so `LivePublisherFn` builds it again once the graph answers. `PublisherFn` builds it once.

While the graph is down, a new event starts no rebuild: the graph-writer forwards an event once it has stored it, and Lambda sends its failed batches to the dead-letter queue after 10 retries. The event is in the archive, so it reaches a page that is pending with [the schedule](#the-schedule)'s next rebuild, and the other pages after `just replay`. What the owner changes or removes still reaches every page, because the publishers read it from the ledger and the graph-writer forwards it on every retry:

- a `trip_delete`, before it writes the batch. `LivePublisherFn` takes the page down from the trip's tombstone.
- the edits and deletes of a batch it could not write. `LivePublisherFn` rebuilds the page with them from the archive, and clears a deleted event's files from CloudFront. `PublisherFn` deletes such files from the bucket only.

### The schedule

A batch that arrives within 45 seconds of a page's last rebuild marks the page pending in the ledger, and Kafka does not deliver that batch again. A page built from the archive because the graph did not answer is marked pending too. `PendingRebuildSchedule` invokes `LivePublisherFn` every minute to rebuild the pending pages whose 45 seconds have passed.

| Setting | Value | Effect |
| --- | --- | --- |
| Input | `{"wos":"flush-pending"}` | The handler recognises a scheduled run by this constant |
| Retries, on the rule's target and on the function's asynchronous invocations | 0 | A failed run is dropped. The next one starts a minute later and does the same work |
| Maximum event age, in both places | 1 minute | A run that could not start within a minute is dropped |

The Kafka trigger invokes the function synchronously, so these settings leave its retries and its dead-letter queue as they are. A run with nothing pending makes one query on the ledger index `gsi1`. The schedule costs about $0.15 a month.

### Failed rebuilds

A tick that cannot rebuild a page logs `flush failed` and attempts the page again after about 5, 11, 23 and 47 minutes, then at doubling intervals up to six hours. A page that a tick builds from the archive is attempted again at the same intervals. That logs no failure, and `DependencyAlarm` reports the graph that does not answer. A run that fails as a whole, whether a tick or a Kafka batch, leaves [a line of Lambda's](../../docs/OBSERVABILITY.md#lines-of-a-failed-run): it used its five minutes, it threw, such as a tick whose read of the pending pages fails, or the function did not start. `RebuildFailureFilter` counts these lines too, and `RebuildFailureAlarm` emails through `CostAlerts`.

| Setting | Value | Reason |
| --- | --- | --- |
| Statistic and period | Sum over 5 minutes | The attempts of a failing page, and the runs of a batch that times out, come about 5 minutes or more apart, so each lands in its own period |
| Threshold | 1 or more failures in 3 of the last 12 periods | One failure that the next attempt repairs, or many pages failing in one tick, fills one period and sends nothing. A page that keeps failing fills three periods about 15 minutes after its first failure, and so does a Kafka batch that keeps timing out or a function that does not start |
| Missing data | Not breaching | The filter has no default value, so a period without failures has no data |

The alarm returns to OK about an hour after the failures become sparse, which happens while a failing page's attempts are hours apart. The page's ledger marker shows whether it is still pending. A Kafka batch that keeps failing also reaches `wos-events-dlt` after 10 retries, where `DltDepthAlarm` reports it.

## Configuration

Context keys: `graphMode`, `domainName`, `domainReady` and `confluentBootstrap`.

| Variable | Set on |
| --- | --- |
| `WOS_WEB_BUCKET`, `WOS_ASSETS_BUCKET`, `WOS_ARCHIVE_BUCKET`, `WOS_ZONES_TABLE`, `WOS_LEDGER_TABLE`, `WOS_GRAPH_MODE`, `WOS_GRAPH_SECRET_ARN` | both |
| `WOS_DEBOUNCE_SEC` (`45`) | live-publisher. Raise it to reduce load. |
| `WOS_DISTRIBUTION_ID` | live-publisher |

## Outputs

| Output | GitHub variable |
| --- | --- |
| `BlogBucketName` | `WOS_WEB_BUCKET` |
| `DistributionId` | `WOS_WEB_DISTRIBUTION` |
| `McpPublicUrl` | `WOS_MCP_URL` |
| `DistributionDomainName` | |

## Permissions

Both publishers can read and write the blog bucket and delete from it, read the assets and archive buckets and the zones table, and read the graph secret. They can also set the tags of the originals under `assets/` in the assets bucket, where the publisher records a voice note or video that the cleaner refused. `PublisherFn` can read the ledger; `LivePublisherFn` can also write it and query its indexes, invalidate the distribution, read the Confluent secret and send to `wos-events-dlt`. EventBridge can invoke `LivePublisherFn` through `PendingRebuildSchedule`.

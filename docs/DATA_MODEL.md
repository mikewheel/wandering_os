# One day of data: the Wandering OS data model

This document explains every data shape in Wandering OS by following a single
day of travel through the system — from a tap on an iPhone, through Kafka and
S3, into a graph database, and out to a friend's browser. Wandering OS is a
personal field-data platform: an iOS app captures events (notes, GPS fixes,
photos, sensor readings), a produce API puts them on a Kafka event bus, and
independent consumers archive them, build a knowledge graph from them, answer
questions about them, and publish a live trip web page.

The first half is a story: one concrete day, with the actual bytes shown at
each step. The second half is the reference: every event type, the ledger
lifecycle, the published file shapes, and the privacy model.

**How honest is this story?** The platform is deployed and live, and the
capture path has carried real production events — the envelope below is a
real object pulled from the production S3 archive. But no real trip has been
published yet, and the bot responder has never run in production. The publish
and bot beats below are **integration-tested; not yet exercised in
production**, and are marked as such where they appear.

## The shape everything shares: the canonical envelope

Every event in the system — on the Kafka bus, in the S3 archive, entering the
graph — is one JSON object called the **canonical envelope**. It is defined
once, as a [zod](https://zod.dev) schema (a TypeScript library that validates
data at runtime), in
[services/shared/src/schema.ts](../services/shared/src/schema.ts), and every
service imports that definition rather than redefining it.

Here is a real one, captured by the production smoke test on July 5, 2026,
exactly as it sits in the archive bucket at
`events/2026/07/05/27fd71fb-b726-4a9e-a8fd-0ac4bb925ea2/event.json`:

```json
{
  "schema": 1,
  "eventId": "27fd71fb-b726-4a9e-a8fd-0ac4bb925ea2",
  "type": "note",
  "createdAt": "2026-07-05T19:13:16.942Z",
  "tzOffsetMin": null,
  "tripId": null,
  "streamSessionId": null,
  "text": "wos smoke test — safe to delete",
  "meta": { "smoke": true },
  "seq": "01KWSV61C39H5F1W0VN674VP6D",
  "receivedAt": "2026-07-05T19:13:18.211Z"
}
```

Three fields matter more than the rest:

- **`createdAt`** is the device clock at capture. It is authoritative for
  ordering everywhere — a photo uploaded an hour late still sorts where it was
  taken.
- **`seq`** is a ULID (a 26-character sortable unique ID that encodes its
  creation time) stamped by the server at receipt. It breaks ties and records
  the order the bus saw.
- **`eventId`** is a UUID minted by the client at capture, and it is the
  idempotency key: retrying an upload of the same event is harmless, because
  the server recognizes the ID and answers `duplicate: true`.

`seq` and `receivedAt` are the only fields the server added to this event;
everything else is client-authored. (Uploads that carry a file get three more
server-stamped `meta` fields — see the 10:12 a.m. photo.) With that shape in
hand, here is the day.

## Part 1 — One Saturday: July 11, 2026

Mike lives in Boston's West End. His phone runs the capture app ("Event
Producer") with one privacy zone configured — his home neighborhood, which
masks to a decoy point at North Station. Today he walks to the harbor and
back. All times below are Eastern Daylight Time (UTC−4, so `tzOffsetMin` is
−240). The day is an illustration — no real trip has been published yet —
but every shape in it is the real contract, and every transformation is the
deployed, tested code path.

### 9:14 a.m. — "Start Trip"

Mike opens the app and taps Start Trip. The app reverse-geocodes his location
and suggests the name "Boston · Jul 2026"
([StartTripSheet.swift](../app/BasicEventProducer/Features/Trips/StartTripSheet.swift)).
He accepts.

**On the phone.** The app mints a trip UUID, then writes a `trip_start` event
to SwiftData — Apple's on-device database, where a marked class persists its
objects automatically. Every capture lands here first, whatever the network
is doing; sending is only a status change on the stored row. The row
([Event.swift](../app/BasicEventProducer/Models/Event.swift)):

```text
id:             3A1B7C9D-2E4F-4A6B-8C0D-1E3F5A7B9C1D
createdAt:      2026-07-11 09:14:02 EDT
typeRaw:        "tripStart"          statusRaw: "pending"
text:           "Boston · Jul 2026"
metadataJSON:   {"name":"Boston · Jul 2026","device":{"model":"iPhone13,3","idfv":"D1A2…"}}
tripId:         9C2F4A71-5E8D-4B3A-8F6E-2D1C0B9A8E7F
tzOffsetMin:    -240
blobFilename:   nil                  attemptCount: 0
```

**The wire.** Auto-send is on, so the uploader immediately builds one HTTP
POST. The body is `multipart/form-data` (the standard HTTP encoding that
carries several named parts — JSON and binary files — in one request), with a
JSON part named `event` built by
[EnvelopeBuilder.swift](../app/BasicEventProducer/Core/EnvelopeBuilder.swift).
Keys are sorted so the bytes are deterministic, and there is no `seq` or
`receivedAt` yet — those belong to the server:

```http
POST /v1/produce HTTP/1.1
Host: api.travel.michaelwheeler.ai
Authorization: Bearer <owner token>
Content-Type: multipart/form-data; boundary=B7F2

--B7F2
Content-Disposition: form-data; name="event"

{"createdAt":"2026-07-11T13:14:02.318Z","eventId":"3a1b7c9d-2e4f-4a6b-8c0d-1e3f5a7b9c1d","meta":{"device":{"idfv":"D1A2…","model":"iPhone13,3"},"name":"Boston · Jul 2026"},"schema":1,"text":"Boston · Jul 2026","tripId":"9c2f4a71-5e8d-4b3a-8f6e-2d1c0b9a8e7f","type":"trip_start","tzOffsetMin":-240}
--B7F2--
```

**Inside the produce Lambda.** The endpoint is an AWS Lambda function (a
small piece of code AWS runs on demand) behind API Gateway
([services/api/src/produce.ts](../services/api/src/produce.ts)). It verifies
the bearer token against stored SHA-256 hashes, validates and normalizes the
envelope, stamps `seq` and `receivedAt`, records the event in the **ledger**
— a DynamoDB table (AWS's serverless key-value database) that tracks each
event's progress — and produces it to Kafka. The `trip_start` type also sets
the trip's ledger state to `live` and points the "active trip" marker at it
([services/api/src/ledger.ts](../services/api/src/ledger.ts)). The phone
gets back `202 {"eventId":"3a1b7c9d-…","duplicate":false}` and flips the row
to `sent`.

![Capture path: phone to Kafka](diagrams/story-capture.svg)

Diagram index, sources, and editable Lucid versions: [docs/diagrams](diagrams/README.md)

**Onto the bus.** The envelope lands on the Kafka topic `wos.events.v1`.
Kafka is an event log: producers append records to a topic, and any number of
consumer groups read the topic independently, each at its own pace. The
message key is the `tripId`
([services/shared/src/kafka.ts](../services/shared/src/kafka.ts)), which
pins all of a trip's events to one partition — so within a trip, every
consumer sees events in exactly the order the bus accepted them. This
single-writer-per-trip property is what makes everything downstream simple.

**The fanout.** Three Lambda consumers read `wos.events.v1`, each in its own
consumer group, each unaware of the others:

![Fanout: one topic, independent consumers](diagrams/story-fanout.svg)

Diagram index, sources, and editable Lucid versions: [docs/diagrams](diagrams/README.md)

1. **The archiver**
   ([services/archiver/src/handler.ts](../services/archiver/src/handler.ts))
   writes the envelope, byte for byte, to the permanent S3 archive at a key
   bucketed by the UTC date of the *device* timestamp:

   ```text
   events/2026/07/11/3a1b7c9d-2e4f-4a6b-8c0d-1e3f5a7b9c1d/event.json
   ```

   S3 is the system of record; the graph can always be rebuilt from it with
   `just replay`.

2. **The graph-writer**
   ([services/graph-writer/src/writer.ts](../services/graph-writer/src/writer.ts))
   projects the event into a Neo4j graph database (nodes and typed
   relationships instead of tables). For this first event it creates the trip
   and its first day:

   ```text
   (:Trip {tripId:"9c2f4a71-…", name:"Boston · Jul 2026", status:"live"})
      -[:INCLUDES]-> (:Event:Marker {type:"trip_start", t:1783775642318, …})
      -[:FIRST]----> (same node — the head of the trip's timeline)
      -[:COVERS]---> (:Day {date:"2026-07-11"}) <-[:ON]- (the event)
   ```

   Note what is *not* there: the graph node's properties come from an
   allowlist in
   [services/graph-writer/src/labels.ts](../services/graph-writer/src/labels.ts)
   — `meta.device` (phone model, device identifier) never enters the graph.

3. **The live-publisher**
   ([services/live-publisher/src/live.ts](../services/live-publisher/src/live.ts))
   regenerates the trip's public web page files. `trip_start` skips its
   normal 45-second debounce, so the page exists within seconds.

The archiver and the graph-writer each stamp their own field on the event's
ledger row when done (the live-publisher tracks its work per trip, not per
event). By 9:14:07 the row reads:

```json
{
  "pk": "EV#3a1b7c9d-…", "sk": "META",
  "eventId": "3a1b7c9d-…", "type": "trip_start", "tripId": "9c2f4a71-…",
  "status": "produced",
  "createdAt": "2026-07-11T13:14:02.318Z", "receivedAt": "2026-07-11T13:14:03.921Z",
  "seq": "01KX6JD0AB59QZ3C7F8G2H4J6K",
  "gsi1pk": "TRIP#9c2f4a71-…", "gsi1sk": "01KX6JD0AB59QZ3C7F8G2H4J6K",
  "archivedAt": "2026-07-11T13:14:05.102Z",
  "s3EventKey": "events/2026/07/11/3a1b7c9d-…/event.json",
  "graphedAt": "2026-07-11T13:14:06.480Z"
}
```

**What the outside world sees at 9:15.** The blog bucket now holds
`trips/9c2f4a71-…/live.json`, served through CloudFront (AWS's CDN) with
caching disabled:

```json
{
  "status": "live",
  "lastEventAt": "2026-07-11T13:14:02.318Z",
  "headEventId": "3a1b7c9d-2e4f-4a6b-8c0d-1e3f5a7b9c1d",
  "stats": { "km": 0, "days": 1, "events": 1 }
}
```

A friend with the share link
`https://travel.michaelwheeler.ai/?trip=trips/9c2f4a71-…` sees an
almost-empty page with a LIVE badge. And an AI assistant connected to the MCP
server at `https://travel.michaelwheeler.ai/mcp` (MCP — Model Context
Protocol — is a standard that lets assistants like Claude call tools over
HTTP) can already ask `list_trips`
([services/mcp/src/server.ts](../services/mcp/src/server.ts)) and get:

```json
{ "trips": [ { "tripId": "9c2f4a71-…", "name": "Boston · Jul 2026",
    "startedAt": "2026-07-11T13:14:02.318Z", "endedAt": null,
    "status": "live", "eventCount": 1, "km": 0 } ] }
```

### 9:22–10:05 a.m. — walking to the harbor

Mike turns on continuous location tracking (the "Stroll" profile: a new GPS
fix every 12 meters of movement) and walks toward Long Wharf. Fixes do not
upload one at a time — the app buffers them and flushes a batch every 60
seconds, at 20 fixes, or whenever any other capture wakes the radio
([BatchPolicy.swift](../app/BasicEventProducer/Core/BatchPolicy.swift)). A
batch is a single multipart POST whose one part is named `events` and holds a
JSON array:

```json
[
  {"createdAt":"2026-07-11T13:22:09.114Z","eventId":"a4c1…","meta":{"latitude":42.36470,"longitude":-71.06310,"horizontalAccuracy":4.8,"speed":1.4,"course":118.0},"schema":1,"streamSessionId":"6e2d…","tripId":"9c2f4a71-…","type":"location_stream","tzOffsetMin":-240},
  {"createdAt":"2026-07-11T13:22:18.502Z","eventId":"b7f3…", "…":"18 more fixes"}
]
```

Each fix becomes its own envelope on `wos.events.v1` and its own graph node.
This is where the graph's two **spines** appear
([services/graph-writer/src/writer.ts](../services/graph-writer/src/writer.ts)):

- **NEXT** — the temporal spine. Every non-stay event chains to the next by
  capture time, with the gap in seconds on the edge.
- **TRACK** — the spatial spine. Only events with coordinates (label `:Geo`)
  chain here, with both the time gap and the distance in meters on the edge.

Live capture arrives in order, so the writer takes a fast path: it keeps
"last event" pointers in the trip's ledger row and appends with zero graph
reads.

```text
Before (9:23:41 — the head of both spines is fix 9):

 (trip_start)─NEXT→(fix 1)─NEXT→ … ─NEXT→(fix 9)
              (fix 1)─TRACK→ … ─TRACK→(fix 9)

Fix 10 arrives, newer than the head — fast-path append:

 (fix 9)─NEXT  {dtSec: 9.4}────────────→(fix 10)
 (fix 9)─TRACK {dtSec: 9.4, meters: 12.6}→(fix 10)
```

When an event arrives *out of order* — a delayed upload, a photo imported
later — the writer splices instead: it finds the temporal neighbors, deletes
the edge between them, and wires the newcomer in with recomputed weights,
inside one transaction.

```text
A fix captured at 9:31 arrives late (dead spot in coverage):

 before:  (fix 17)──────────NEXT {dtSec: 31.0}──────────→(fix 18)
 after:   (fix 17)─NEXT {12.2}→(late fix)─NEXT {18.8}→(fix 18)
```

![Graph shapes: spines, days, anchors](diagrams/story-graph-shapes.svg)

Diagram index, sources, and editable Lucid versions: [docs/diagrams](diagrams/README.md)

The trip's ledger state row is the writer's memory between events:

```json
{ "pk": "TRIP#9c2f4a71-…", "sk": "STATE", "status": "live",
  "name": "Boston · Jul 2026", "startedAt": "2026-07-11T13:14:02.318Z", "tz": -240,
  "lastEventId": "d9e2…", "lastEventT": 1783778592000, "lastEventSeq": "01KX6M…",
  "lastGeoEventId": "d9e2…", "lastGeoLat": 42.36012, "lastGeoLon": -71.05041,
  "firstEventId": "3a1b7c9d-…", "count_Location": 87, "count_Marker": 1 }
```

Meanwhile the live-publisher wakes on each batch, and its 45-second debounce
marker (`pk="TRIP#9c2f4a71-…", sk="PUBLISH"` in the same table) keeps it to
at most one page rebuild per 45 seconds. The friend's browser polls
`live.json` every 30 seconds ([web/src/App.tsx](../web/src/App.tsx)), so the
route line on the map grows within roughly a minute of each step.

### 10:12 a.m. — a photo at Long Wharf

Mike photographs the harbor. The camera capture runs through the app's
optimizer (long edge scaled to 2048 pixels, JPEG at roughly 0.8 quality —
about 1.4 MB, comfortably under the server's 4 MB attachment cap), writes
the JPEG to the on-device blob store, and saves an event row with
`blobFilename`, `blobMIMEType: "image/jpeg"`, `blobByteCount: 1382211`.

The upload is the same multipart POST plus a second, binary part:

```http
--B7F2
Content-Disposition: form-data; name="event"

{"createdAt":"2026-07-11T14:12:19.734Z","eventId":"7d4e2f81-9a3b-4c5d-8e6f-0a1b2c3d4e5f", …,"text":"Dead calm at Long Wharf","type":"photo", …}
--B7F2
Content-Disposition: form-data; name="attachment"; filename="B1F4A9D2.jpg"
Content-Type: image/jpeg

<1.4 MB of JPEG bytes>
--B7F2--
```

The produce Lambda streams the binary part to the assets S3 bucket at
`assets/7d4e2f81-…/attachment.jpg` and stamps that S3 key into the envelope
before it goes to Kafka — so the event on the bus carries a *pointer* to the
bytes, never the bytes themselves:

```json
"meta": { "width": 2048, "height": 1536, "device": { "…": "…" },
          "s3Key": "assets/7d4e2f81-…/attachment.jpg",
          "mime": "image/jpeg", "bytes": 1382211 }
```

This photo has no coordinates of its own, so in the graph it gets an **AT
anchor**: an edge to the nearest-in-time GPS fix within 15 minutes.

```text
(:Event:Photo {eventId:"7d4e2f81-…"})─AT {dtSec: 8.2}→(:Event:Location:Geo)
```

That one edge is what later lets every surface answer "where was this photo
taken" without the photo carrying a coordinate.

When the page regenerates, the publisher's image pipeline
([services/publisher/src/assets.ts](../services/publisher/src/assets.ts))
re-encodes the original into a 1600 px web JPEG and a 320 px thumbnail at
`trips/9c2f4a71-…/assets/7d4e2f81-….jpg` and `….thumb.jpg`. Re-encoding
discards all EXIF metadata — embedded GPS coordinates and device serial
numbers do not survive to the public page, which never links the upload in
the assets bucket. (The app's default "Optimized" upload mode has already
stripped EXIF once, at capture, by the same re-encode principle.)

### 10:14 a.m. — "@bot …"

Mike types a note:

> @bot dead-calm harbor this morning — anything worth watching for on the
> walk back?

To the pipeline this is an ordinary `note` event: produced, archived,
graphed like any other. But the graph-writer notices the `@bot` prefix
([services/shared/src/envelope.ts](../services/shared/src/envelope.ts)) and,
after graphing it, re-produces the same envelope onto a second Kafka topic,
`wos.bot.jobs.v1`. That topic has one consumer: the **responder** Lambda
([services/responder/src/respond.ts](../services/responder/src/respond.ts)).

*This flow is integration-tested; the responder has not yet run in
production.*

The responder reserves a slot against its daily reply cap, reads the trip's
recent events from the graph, strips any privacy-zone coordinates from that
context, and calls the Anthropic API (model `claude-sonnet-5` by default)
with a system prompt that ends: *"Never repeat raw GPS coordinates in your
reply."* If the asking event had been a photo, the image would ride along.
The model's answer becomes a new envelope:

```json
{
  "schema": 1,
  "eventId": "b6e09c2d-4f7a-8b1c-9d3e-5a6b7c8d9e0f",
  "type": "bot_reply",
  "createdAt": "2026-07-11T14:15:41.007Z",
  "tzOffsetMin": -240,
  "tripId": "9c2f4a71-…",
  "streamSessionId": null,
  "text": "Flat water this early usually stays through midmorning — your track shows you've been on the harborwalk since 9:22 with one photo stop. Watch the float docks on the way back; if anything is moving out there, that's where you'll see it.",
  "meta": { "replyTo": "5b8c3d92-1e4f-4a7b-9c0d-2e5f6a8b0c1d" }
}
```

The `eventId` is not random: it is derived by hashing
`bot-reply:<asking eventId>`, so if the Lambda crashes and the job is
redelivered, the retry produces the *same* reply ID and the produce endpoint
answers `duplicate: true` instead of double-posting.

The reply is emitted through the front door — the responder POSTs it to
`/v1/produce` with its own owner token
([services/responder/src/emit.ts](../services/responder/src/emit.ts)),
because events are the only write path. So the reply itself is archived,
graphed (with a `REPLIES_TO` edge back to the question), and published like
any other event. The responder also writes an inbox row so the phone can
fetch it:

```json
{ "pk": "INBOX", "sk": "01KX6NRT8Q2W4E6R8T0Y2A4C6E",
  "envelope": { "…": "the bot_reply envelope above" },
  "ttl": 1786371341 }
```

The app polls `GET /v1/consume?cursor=…` about two seconds after every
successful send, so the reply appears as a chat card in the Inbox tab almost
immediately. (One known seam: the inbox write is not deduplicated the way the
reply event is — a redelivered bot job writes a second inbox row under a fresh
sort key, so the phone can show the same reply twice.) In the graph:

```text
(:Event:Reply {type:"bot_reply"})─REPLIES_TO→(:Event:Note {text:"@bot dead-calm…"})
```

`bot_reply` is on the publish whitelist, so the exchange also shows up on the
friend-facing trip page.

### 12:31 p.m. — crossing the home privacy zone

Heading back, Mike cuts through his own neighborhood. The West End is his
one configured privacy zone — the real one, committed as a test fixture at
[services/shared/fixtures/zone-west-end.json](../services/shared/fixtures/zone-west-end.json)
(the file wraps this object in a `_provenance` note; the zone itself):

```json
{
  "id": "0197f4a1-9999-4000-8000-000000000001",
  "name": "West End (Boston)",
  "kind": "home",
  "center": { "lat": 42.3651, "lon": -71.0645 },
  "radiusM": 800,
  "polygon": [[-71.071, 42.3608], [-71.0703, 42.364], "…more vertices"],
  "maskTo": { "lat": 42.36664, "lon": -71.06196,
              "name": "North Station commuter rail platform" }
}
```

Zones come in two flavors, and the difference decides what the phone does:

- A zone **without** `maskTo` drops fixes *at capture* — they are never
  saved, never uploaded, and the resulting gap in the route is the feature.
  What never leaves the phone cannot leak.
- A zone **with** `maskTo` (like this one) lets fixes upload with their real
  coordinates, because the decoy needs data to stand on. The masking happens
  at every *exit* instead.

So the 12:31 fixes reach Kafka, the archive, and the graph with true West End
coordinates — those stores are the owner-only backend. Every friend-facing
surface asks [services/shared/src/zones.ts](../services/shared/src/zones.ts)
for a verdict on each coordinate pair and obeys it:

```json
{ "kind": "mask", "zone": { "name": "West End (Boston)", "…": "…" },
  "lat": 42.36664, "lon": -71.06196 }
```

On the published route, all consecutive in-zone points collapse to a single
point at the North Station platform. The bot's context sees the masked
coordinates. And an MCP `where_at` call for this moment answers with the
decoy, not the home address:

```json
{ "time": "2026-07-11T16:33:00Z",
  "nearestFix": { "eventId": "c3d8…", "lat": 42.36664, "lon": -71.06196,
                  "createdAt": "2026-07-11T16:32:47.910Z", "dtSec": 12.1 },
  "nearbyEvents": [ "…" ] }
```

A boundary point counts as inside, and drop beats mask when zones overlap —
the scrub errs private in every ambiguous case.

### 12:50 p.m. — lunch, and a machine notices

Mike stops for a 45-minute lunch in the North End, well outside his privacy
zone. Two systems react to him standing still:

**The phone** enters "camp" mode after five minutes below walking speed:
GPS shuts off and battery drain drops to near zero until motion resumes.

**The Flink job** notices the dwell. Apache Flink is a stream processor — a
program that runs continuously over a Kafka topic, keeping state between
events. The job `wos-stream-intelligence`
([StayPointDetector.java](../flink/src/main/java/dev/wanderingos/flink/StayPointDetector.java))
clusters consecutive fixes within 150 meters of a running centroid; when a
cluster spans at least 10 minutes and then breaks, it emits a **stay** — a
derived event, on its own topic `wos.derived.v1`, with a deterministic
`eventId` so reprocessing cannot duplicate it:

```json
{
  "schema": 1,
  "eventId": "f2a8c4e6-…",
  "type": "stay",
  "createdAt": "2026-07-11T16:50:12.000Z",
  "tzOffsetMin": null,
  "tripId": "9c2f4a71-…",
  "streamSessionId": null,
  "text": null,
  "meta": { "lat": 42.36300, "lon": -71.05450,
            "start": "2026-07-11T16:50:12.000Z",
            "end": "2026-07-11T17:34:48.000Z", "durationMin": 45 }
}
```

(The Flink job costs about $5.30 a day to run, so it is deployed but stopped
by default; `just live-up` starts it for a live trip. This beat assumes it is
running.)

The graph-writer consumes `wos.derived.v1` too, but stays get special
treatment: a stay *spans* the track rather than sitting on it, so its node
gets `INCLUDES` and `ON` edges only — it never joins the NEXT or TRACK
chains. The same job also emits a rolling `live_stats.v1` record every
minute (not an envelope — a separate small shape):

```json
{ "schema": "live_stats.v1", "tripId": "9c2f4a71-…",
  "windowEnd": "2026-07-11T17:35:00.000Z", "kmSoFar": 6.812,
  "paceMinPerKm": null, "counts": { "location_stream": 412, "photo": 1, "note": 2 } }
```

The live-publisher merges the newest stats window into `live.json`. Pace is
`null` here because nobody moved during the window; a `null` pace is dropped
rather than copied, so `live.json` simply omits the field. On the friend's map,
a dwell marker appears at the café. An MCP `get_stays` call answers:

```json
{ "stays": [ { "eventId": "f2a8c4e6-…", "lat": 42.3630, "lon": -71.0545,
    "startedAt": "2026-07-11T16:50:12.000Z", "durationMin": 45,
    "nearbyEvents": 3 } ] }
```

One subtlety worth knowing: the archiver only reads `wos.events.v1`, so stays
are never written to the S3 archive — they are derived data, recomputable
from the fixes that are.

### 6:02 p.m. — ending the day

Back home, Mike taps End Trip. The app emits two final markers while the trip
is still active (so both carry its `tripId`): a `trip_summary` whose text is
his one-line recap, then the `trip_end`.

The `trip_end` ripples through every store:

- **Ledger**: trip state flips to `archived`, `endedAt` is set, and the
  active-trip pointer is deleted.
- **Graph**: the `:Trip` node gets `status: "archived"` and `endedAt`.
- **Live page**: `trip_end` skips the debounce and forces
  `live.json` to `"status": "archived"` immediately — the bus is faster than
  the graph-writer, and a friend refreshing at that moment should not see a
  live badge on a finished trip.

Later that evening Mike runs the final-pass publish — `just publish --trip
9c2f4a71-…` — which rebuilds the page from scratch: every photo re-encoded,
every file overwritten, privacy zones re-applied from the server's current
list. *(Integration-tested; the final-pass publisher has not yet published a
real trip in production.)* The result is the trip's permanent `data.json`:

```json
{
  "trip": {
    "id": "9c2f4a71-5e8d-4b3a-8f6e-2d1c0b9a8e7f",
    "name": "Boston · Jul 2026",
    "startedAt": "2026-07-11T13:14:02.318Z",
    "endedAt": "2026-07-11T22:02:47.510Z",
    "summary": "Harborwalk loop: dead-calm water, one photo stop, long lunch in the North End.",
    "status": "archived",
    "stats": { "km": 9.2, "days": 1, "events": 463 }
  },
  "route": { "type": "LineString",
             "coordinates": [[-71.06196, 42.36664], [-71.060042, 42.363331], "…"] },
  "stays": [
    { "coords": [-71.0545, 42.3630], "start": "2026-07-11T16:50:12.000Z",
      "end": "2026-07-11T17:34:48.000Z", "durationMin": 45 }
  ],
  "events": [
    { "id": "3a1b7c9d-…", "type": "trip_start", "t": "2026-07-11T13:14:02.318Z",
      "text": "Boston · Jul 2026", "coords": null, "asset": null, "replyTo": null },
    { "id": "7d4e2f81-…", "type": "photo", "t": "2026-07-11T14:12:19.734Z",
      "text": "Dead calm at Long Wharf", "coords": [-71.050410, 42.360120],
      "asset": { "src": "assets/7d4e2f81-….jpg",
                 "thumb": "assets/7d4e2f81-….thumb.jpg", "w": 1600, "h": 1200 },
      "replyTo": null },
    { "id": "b6e09c2d-…", "type": "bot_reply", "t": "2026-07-11T14:15:41.007Z",
      "text": "Flat water this early usually stays through midmorning — …",
      "coords": null, "asset": null, "replyTo": "5b8c3d92-…" }
  ]
}
```

Notice the first route coordinate: the walk *out of the West End* begins at
the North Station decoy, because the scrub runs on every publish. And notice
`stats.events: 463` against three entries in `events` — the count reports
everything captured (including all 400-odd GPS ticks), while the `events`
array carries only the whitelisted content types.

The friend's browser at the share URL now shows the finished page: route,
photo, the bot exchange, one dwell. An assistant asking the MCP server
`get_trip` gets the archived header with per-label counts and the day list;
`get_timeline` pages through the same events, scrubbed the same way. And if
the graph were lost tomorrow, `just replay --reset` would rebuild every node
and edge above from the S3 archive alone (`--reset` clears the graph-writer's
already-graphed markers, which would otherwise skip the replayed events; the
stay would additionally need the Flink job running during the replay, because
stays are never archived).

## Part 2 — Reference

### Every event type

The canonical `type` enum has 17 values
([services/shared/src/schema.ts](../services/shared/src/schema.ts)). All
types produced through `/v1/produce` land on `wos.events.v1` and are consumed
by the archiver, the graph-writer, and the live-publisher (plus the Flink job
when it is running); the table's "Consumed by" column calls out only what is
*additional or different*. "Published" means the type appears in the `events`
array of friend-facing pages
([services/publisher/src/schema.ts](../services/publisher/src/schema.ts)).

| Type | Emitted by | Consumed by | Notes |
|---|---|---|---|
| `note` | iOS app | standard consumers; graph-writer routes `@bot…` text to `wos.bot.jobs.v1` | Published. Graph label `:Note`. |
| `location` | iOS app (single fix) | standard | Never published as an event; feeds the TRACK spine and the route line. `:Location:Geo`. |
| `location_stream` | iOS app (continuous tracking, batched ≤20 per POST) | standard; primary Flink input | Same as `location`, plus `streamSessionId` groups a session. |
| `photo` | iOS app | standard | Published, with re-encoded 1600 px + 320 px assets; EXIF stripped. `:Photo`. |
| `video` | iOS app | standard | Never published. Practical upload cap ≈ 4 MB (no compression pipeline); larger videos stay on the phone. `:Video`. |
| `audio` | iOS app (voice memo, optional transcript in `text`) | standard | Published (text only; no asset pipeline for audio). `:Audio`. |
| `sensor_snapshot` | iOS app | standard | Never published. `:Sensor`. |
| `bluetooth` | iOS app (BLE byte streams) | standard | Never published. `:Bluetooth`. |
| `llm_exchange` | iOS app (on-device LLM chat) | standard | Deliberately never published — owner deliberation, not trip narrative. Still reachable through MCP queries. `:Llm`. |
| `trip_start` | iOS app | standard | Published. Creates trip state in ledger and graph; skips the live-publish debounce. `:Marker`. |
| `trip_end` | iOS app | standard | Published. Archives the trip everywhere; forces `live.json` to `archived` immediately. `:Marker`. |
| `trip_summary` | iOS app | standard | Published. Sets the trip's summary text. `:Marker`. |
| `trip_pause` | **reserved — nothing emits it yet** | consumers handle it | Whitelisted for publish; the responder treats paused spans as non-gaps. `:Marker`. |
| `trip_resume` | **reserved — nothing emits it yet** | consumers handle it | Same status as `trip_pause`. `:Marker`. |
| `workout` | **reserved — nothing emits it yet** | consumers handle it | Whitelisted for publish; graph label `:Workout` exists. |
| `bot_reply` | responder Lambda (via `POST /v1/produce`) | standard | Published. `meta.replyTo` links the question; graph edge `REPLIES_TO`; also copied to the phone's inbox table. `:Reply`. |
| `stay` | Flink job (on `wos.derived.v1`, not `wos.events.v1`) | graph-writer + live-publisher only — **never archived to S3** | Appears as the page's `stays` array, not in `events`. In the graph: `INCLUDES`/`ON` edges only, off both spines. `:Stay:Geo:Derived`. |

The three reserved types are wired end to end on the consuming side — graph
labels, publish whitelist, responder gap logic — but no client emits them
today.

### The ledger row lifecycle

The ledger is one DynamoDB table holding several row species. The event row
(`pk = EV#<eventId>`, `sk = META`) is written by three different hands — the
produce Lambda, the archiver, and the graph-writer — each owning its own
fields so no consumer can clobber another's idempotency marker:

| Field(s) | Stamped by | When |
|---|---|---|
| `status: "received"`, `type`, `tripId`, `createdAt`, `receivedAt`, `seq`, `s3Key` (attachments), `gsi1pk`/`gsi1sk` | produce Lambda | conditional put on accept ([services/api/src/ledger.ts](../services/api/src/ledger.ts)) |
| `status: "produced"` | produce Lambda | after Kafka acknowledges the write |
| `archivedAt`, `s3EventKey` | archiver | after the S3 put |
| `graphedAt` | graph-writer | after the graph transaction commits (and, for `@bot` events, after the bot job is produced — that order means a crash re-produces the job rather than losing it) |

Duplicate handling is built on this row. A retried POST whose row says
`produced` is a true duplicate and returns `duplicate: true`. A row that
exists but never reached `produced` means the Lambda crashed between the
ledger put and the Kafka send; the retry re-produces with the *original*
`seq` and `receivedAt` so the replayed bytes are identical. The graph-writer
checks its own field (`graphedAt`) before doing work; the archiver skips the
check, because re-writing the same bytes to the same S3 key is a no-op.
Either way, redelivered Kafka batches are harmless.

Two facts worth knowing when reading the table raw. First, the archiver's
stamp is an unconditioned update, so if a row was deleted (the CI smoke test
cleans up after itself) a late archiver stamp can re-create a partial row
holding only `pk`, `sk`, `s3EventKey`, `archivedAt` — harmless, but it looks
odd. Second, the global secondary index `gsi1` (trip ID → receipt order) is
written on every put but nothing queries it yet; it is capacity for a future
trip-ordered listing.

The other row species in the same table:

- `TRIP#<tripId>` / `STATE` — trip name, window, `status`
  (`live`/`archived`), the graph-writer's chain pointers, and per-label
  counters (`count_Photo`, …).
- `ACTIVE` / `TRIP` — which trip is active, used to stamp `tripId` onto
  legacy uploads that lack one.
- `TRIP#<tripId>` / `PUBLISH` — the live-publisher's 45-second debounce
  timestamp and last-seen Flink stats.
- `ATLAS` / `PUBLISH` — the same row shape on its own partition key (outside
  the `TRIP#<id>` namespace, so no trip name can ever collide with it)
  debounces the homepage atlas's stray regeneration (PRD §9.7) — no new
  table, and the `WOS_DEBOUNCE_SEC` kill-switch lever covers it too. This
  row carries one extra field, `pendingSince`: strays have no
  `trip_end`-style finalizer, so a touch absorbed by the window is deferred
  (flag set), and any later consumer invocation flushes the regeneration
  once the window has elapsed — deferred, never dropped.

### The published files

Both publishers write the same three kinds of per-trip object into the blog
bucket under `trips/<tripId>/`, plus one bucket-wide listing, and CloudFront
serves them with per-path cache rules:

| File | Content | Cache |
|---|---|---|
| `data.json` | The full page: trip header, route `LineString`, stays, whitelisted events with asset references (shape shown at the 6:02 p.m. beat; schema in [services/publisher/src/schema.ts](../services/publisher/src/schema.ts)) | 30 seconds |
| `live.json` | The heartbeat: status, head event, rolling stats | no-cache |
| `assets/<eventId>.jpg` + `.thumb.jpg` | Re-encoded photos (1600 px / 320 px), EXIF-free | immutable, 1 year |
| `trips/index.json` (bucket-wide, one file for all trips) | The trip listing the viewer's footer switcher reads — one entry per published trip, upserted on every publish | 30 seconds |
| `atlas/data.json` (bucket-wide, `atlas.v1`) | The homepage atlas (PRD §9.7): every visible trip summarized from its already-scrubbed `data.json` (route ≤ 100 pts, bbox, counts) plus every untripped stray (whitelisted types, zone-scrubbed coords or `null`, ≤ 200-char text excerpts). Trip half upserted on every publish; strays half regenerated by the live-publisher (debounced with a trailing-edge `pendingSince` flush, dedicated `ATLAS/PUBLISH` marker) | 30 seconds |
| `atlas/assets/<eventId>.jpg` + `.thumb.jpg` | Stray photos, same re-encode/EXIF-strip pipeline as trip assets | immutable, 1 year |

The `trips/index.json` entry the Boston narrative above would produce, as of
the 9:15 a.m. publish — deliberately the thinnest possible surface, five
fields and nothing else:

```json
{
  "trips": [
    {
      "id": "9c2f4a71-…",
      "name": "Boston · Jul 2026",
      "startedAt": "2026-07-11T13:14:02.318Z",
      "endedAt": null,
      "status": "live"
    }
  ]
}
```

A real `live.json` — this exact object sits in the production blog bucket
(checked July 2026) as part of the demo dataset
([web/public/fixtures/sf-live](../web/public/fixtures/sf-live/live.json))
that the viewer offers before any real trip is published:

```json
{
  "status": "live",
  "lastEventAt": "2026-07-02T16:43:41.886Z",
  "headEventId": "59ff3c68-eb7b-86e9-8b4f-e2e49a0bd3de",
  "stats": { "km": 3, "days": 1, "events": 212 }
}
```

`paceMinPerKm` appears only while the Flink job is emitting stats. All
coordinates in published files are GeoJSON order (`[lon, lat]`), rounded to
six decimals. All of these schemas are *strict*: unknown keys are rejected
outright, which structurally guarantees that a new envelope field can never
leak onto a friend-facing page by accident — and doubly matters for
`trips/index.json` and `atlas/data.json`, the published files that span every
trip (the atlas spans every stray too, making it the widest surface of all).

### The privacy model

The model has one rule — friend-facing surfaces never see device metadata or
true privacy-zone coordinates — enforced at different layers depending on
what is being protected.

**Zones** ([services/shared/src/zones.ts](../services/shared/src/zones.ts))
are a circle (required, for old clients) plus an optional polygon and an
optional `maskTo` decoy point. The verdict for any coordinate is `clear`,
`drop`, or `mask`; drop beats mask on overlap, and boundary points count as
inside.

| What | Where it is enforced |
|---|---|
| Drop-zone coordinates | On the phone, at capture — never saved, never uploaded. The route gap is deliberate. |
| Mask-zone coordinates | At every exit: the publisher scrub (before route decimation, so hidden points cannot influence simplification), every MCP tool result, and the bot's prompt context. True values exist only in Kafka, S3, and the graph. |
| Photo EXIF (GPS, device serial) | The publisher's re-encode discards all metadata; [a test](../services/publisher/test/assets.exif.test.ts) stamps real GPS tags onto a fixture first, then proves the outputs carry none. (The test needs `exiftool` and skips itself when the tool is missing; since July 2026 the backend CI workflow installs it, so the proof runs on every push.) |
| Raw video/audio attachments | Never re-encoded, so their embedded metadata survives — MCP therefore presigns them for the owner tier only. |
| Device metadata (`meta.device`) | Excluded from graph nodes by the property allowlist, and rejected by the strict published-page schemas. It exists only in the S3 archive and on the Kafka bus — owner-only stores. |
| `llm_exchange` content | Excluded from the publish whitelist as a deliberate decision — adding a type there retroactively exposes it on every republish. |
| Test/smoke events (`meta.smoke`/`meta.test`) | CI/deploy smoke and integration-test events are graphed like any other event but carry a `test: true` node property (added by the [labels.ts](../services/graph-writer/src/labels.ts) allowlist). Every friend-facing **read/publish** layer withholds them — the publisher (`data.json`, `live.json`, atlas trips + strays) via `isTestEvent` on the archive path and `WHERE NOT coalesce(e.test, false)` on the graph path, and the MCP browsing/query tools likewise. This is a read-time filter: the events stay in the graph and the permanent S3 archive (`just replay` rebuilds them), so an archive-sourced rebuild no longer resurfaces smoke artifacts. **MCP `get_event` by id still returns them** — the post-deploy smoke asserts on exactly that. |
| Bearer tokens | Only SHA-256 hashes are stored (SSM parameter `/wos/tokens`); a raw token exists nowhere server-side. |
| Bot replies | Coordinates are scrubbed from the model's input, and the system prompt additionally forbids echoing raw GPS in the reply text. |

What never leaves the backend at all: true coordinates inside mask zones,
`meta.device`, raw non-image attachments (owner-only via MCP), and anything
inside a drop zone — which never even leaves the phone.

## Where to look next

- Canonical graph queries — the track, dwells, day timelines, the
  question-and-reply chain: [docs/queries.md](queries.md)
- The one event contract every service imports:
  [services/shared/src/schema.ts](../services/shared/src/schema.ts) and
  [services/shared/src/envelope.ts](../services/shared/src/envelope.ts)
- The product spec behind these shapes (envelope §3.2, graph §6, publishing
  §9, privacy §7.3): [docs/PRD.md](PRD.md)
- Golden captures of the frozen v0.1.0 app wire shape the API must accept
  forever: [services/shared/fixtures](../services/shared/fixtures)

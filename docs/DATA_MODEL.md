# Data model

Everything the app captures is an event. Each event is stored in four forms:

| Store | Form | Written by |
|---|---|---|
| Kafka topic `wos.events.v1` | The JSON envelope | [produce API](../services/api/README.md) |
| S3 archive | The same JSON, kept permanently | [archiver](../services/archiver/README.md) |
| Neo4j graph | A node linked to its trip, day and neighbours. Can be rebuilt from the archive | [graph-writer](../services/graph-writer/README.md) |
| Blog bucket | The public part of it, in a trip's page files | [publishers](../services/publisher/README.md) |

A DynamoDB table, the ledger, tracks how far each event has got.

![From a tap on the phone to an event on the bus](diagrams/story-capture.svg)

## The envelope

[services/shared/src/schema.ts](../services/shared/src/schema.ts) defines the event format, and every service imports it.

```json
{
  "schema": 1,
  "eventId": "27fd71fb-b726-4a9e-a8fd-0ac4bb925ea2",
  "type": "note",
  "createdAt": "2026-07-05T19:13:16.942Z",
  "tzOffsetMin": -240,
  "tripId": null,
  "streamSessionId": null,
  "text": "Low tide, boats on the sand",
  "meta": {},
  "seq": "01KWSV61C39H5F1W0VN674VP6D",
  "receivedAt": "2026-07-05T19:13:18.211Z"
}
```

| Field | Set by | Meaning |
|---|---|---|
| `eventId` | client | UUID, which the API stores in lower case. Sending the same id again is safe. An imported workout and its route fixes get ids derived from the workout's HealthKit UUID, so a second import repeats them |
| `createdAt` | client | Time of capture. Every ordering uses it, so late uploads sort correctly |
| `tzOffsetMin` | client | Offset from UTC, used to assign local days |
| `streamSessionId` | client | Groups the fixes of one tracking session, or of one imported workout route |
| `meta` | client | Type-specific data: coordinates, photo size, device details |
| `seq` | API | Sortable id assigned on receipt. Breaks ties in `createdAt` and sets replay order |
| `receivedAt` | API | Time of receipt |

For attachments the API adds `s3Key`, `mime` and `bytes` to `meta`. Version 0.1.0 of the app sent an older shape, which the API still accepts and converts; see [services/shared](../services/shared/README.md).

## Worked example: one day

A day trip in Boston, from 9:14 a.m. to 6:02 p.m. Eastern time (UTC−4). Ids are shortened after their first use.

### 9:14 Start Trip

The app suggests the name "Boston · Jul 2026", saves a `trip_start` event on the phone and uploads it:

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

The API checks the token, validates the event, adds `seq` and `receivedAt`, writes the ledger row, sends the event to Kafka and answers:

```json
{ "eventId": "3a1b7c9d-…", "duplicate": false, "seq": "01KX6JD0AB59QZ3C7F8G2H4J6K" }
```

The trip id is the Kafka message key, so a trip's events stay in order on one partition. Three consumers read the topic independently:

![One topic, independent consumers](diagrams/story-fanout.svg)

- **Archiver:** writes `events/2026/07/11/3a1b7c9d-…/event.json`. The date is the UTC date of capture.
- **Graph-writer:** creates the trip, its first day and the event node.

  ```text
  (:Trip {tripId:"9c2f4a71-…", name:"Boston · Jul 2026", status:"live"})
     -[:INCLUDES]-> (:Event:Marker {type:"trip_start", t:1783775642318, …})
     -[:FIRST]----> (the same node)
     -[:COVERS]---> (:Day {date:"2026-07-11"}) <-[:ON]- (the event)
  ```

- **Live-publisher:** writes the trip page. `trip_start` and `trip_end` skip its 45-second debounce. Another event that arrives inside the 45 seconds marks the trip pending, and a one-minute schedule rebuilds the page. Had the trip started with "Publish while live" off, the page would wait for `trip_end`.

The event's ledger row afterwards:

```json
{
  "pk": "EV#3a1b7c9d-…", "sk": "META",
  "eventId": "3a1b7c9d-…", "type": "trip_start", "tripId": "9c2f4a71-…",
  "status": "produced",
  "createdAt": "2026-07-11T13:14:02.318Z", "receivedAt": "2026-07-11T13:14:03.921Z",
  "located": false,
  "seq": "01KX6JD0AB59QZ3C7F8G2H4J6K",
  "archivedAt": "2026-07-11T13:14:05.102Z",
  "s3EventKey": "events/2026/07/11/3a1b7c9d-…/event.json",
  "graphedAt": "2026-07-11T13:14:06.480Z"
}
```

The page is at `/trips/9c2f4a71-…/` with a LIVE badge. Its `live.json`:

```json
{
  "status": "live",
  "lastEventAt": "2026-07-11T13:14:02.318Z",
  "headEventId": "3a1b7c9d-2e4f-4a6b-8c0d-1e3f5a7b9c1d",
  "stats": { "km": 0, "days": 1, "events": 1 }
}
```

### 9:22 Walking with tracking on

The Stroll profile records a fix every 12 m. The app uploads fixes in batches, after 60 seconds, at 20 fixes, or with the next capture. A batch is one multipart part named `events` holding a JSON array:

```json
[
  {"createdAt":"2026-07-11T13:22:09.114Z","eventId":"a4c1…","meta":{"latitude":42.36470,"longitude":-71.06310,"horizontalAccuracy":4.8,"speed":1.4},"schema":1,"streamSessionId":"6e2d…","tripId":"9c2f4a71-…","type":"location_stream","tzOffsetMin":-240}
]
```

Each fix becomes its own event and graph node. Nodes are linked into two chains:

- `NEXT` joins every event except stays, in order of capture.
- `TRACK` joins events that have coordinates, and records the distance between them.

The graph-writer keeps the last event of each chain in the trip's ledger row, so an event that arrives in order is appended without reading the graph:

```text
(fix 9)─NEXT  {dtSec: 9.4}──────────────→(fix 10)
(fix 9)─TRACK {dtSec: 9.4, meters: 12.6}→(fix 10)
```

Fixes that arrive together and in order are appended in one transaction, with the same nodes and links.

An event that arrives late is spliced between its neighbours, in both chains, in one transaction:

```text
before:  (fix 17)──────────NEXT {dtSec: 31.0}──────────→(fix 18)
after:   (fix 17)─NEXT {12.2}→(late fix)─NEXT {18.8}→(fix 18)
```

Late fixes that arrive together and belong between the same two events are spliced in together, in the order of their times.

The viewer polls `live.json` every 30 seconds, so the route grows about a minute behind the walk.

### 10:12 A photo

The app scales the photo to 2048 px and sends it in a second multipart part, named `attachment`. The API stores the file in the assets bucket and puts a pointer in the event:

```json
"meta": { "width": 2048, "height": 1536,
          "s3Key": "assets/7d4e2f81-…/attachment.jpg",
          "mime": "image/jpeg", "bytes": 1382211 }
```

The app sends a file over 4 MiB, such as a video, to S3 through a link from `POST /v1/uploads` and names it in the event as `attachment.uploadKey`. The API moves it to the same `assets/<eventId>/` key and sets the same three fields; [services/api](../services/api/README.md#attachments) has the requests.

The photo has no coordinates, so the graph-writer links it to the nearest fix within 15 minutes:

```text
(:Event:Photo {eventId:"7d4e2f81-…"})─AT {dtSec: 8.2}→(:Event:Location:Geo)
```

For the trip page, the publisher re-encodes the photo to 1600 px and 320 px JPEGs, which removes its embedded metadata.

### 10:14 A question for the bot

> @bot dead-calm harbor this morning, anything worth watching for on the walk back?

This is an ordinary `note`. Because its text starts with `@bot`, the graph-writer also sends it to the topic `wos.bot.jobs.v1`. The [responder](../services/responder/README.md) gathers recent events from the graph, removes coordinates inside privacy zones, calls the Anthropic API and posts the answer to `/v1/produce` as a new event:

```json
{
  "schema": 1,
  "eventId": "b6e09c2d-4f7a-8b1c-9d3e-5a6b7c8d9e0f",
  "type": "bot_reply",
  "createdAt": "2026-07-11T14:15:41.007Z",
  "tzOffsetMin": -240,
  "tripId": "9c2f4a71-…",
  "streamSessionId": null,
  "text": "Flat water this early usually stays through midmorning. Watch the float docks on the way back.",
  "meta": { "replyTo": "5b8c3d92-…" }
}
```

The reply's `eventId` is a hash of the question's id (`botReplyIdFor` in `services/shared`), so a repeated job produces the same event. In the graph, the reply node keeps the question's id as `replyTo` (a node stored before that property was added may lack it), and it has a `REPLIES_TO` edge to the question when the question was stored first. A delete of the question deletes the reply too.

The responder also writes an inbox row, which the phone fetches through `GET /v1/consume`. The route leaves out a reply that was deleted, by itself or with its question or trip. The sort key is the reply's `seq`, and rows expire after 30 days:

```json
{ "pk": "INBOX", "sk": "01KX6NRT8Q2W4E6R8T0Y2A4C6E", "envelope": { "…": "the reply" }, "ttl": 1786371341 }
```

### 12:31 Through a privacy zone

The route crosses a zone with a decoy point, like the one in [zone-west-end.json](../services/shared/fixtures/zone-west-end.json):

```json
{
  "id": "0197f4a1-9999-4000-8000-000000000001",
  "name": "West End (Boston)",
  "kind": "home",
  "center": { "lat": 42.3651, "lon": -71.0645 },
  "radiusM": 800,
  "polygon": [[-71.071, 42.3608], [-71.0703, 42.364], "…more vertices"],
  "maskTo": { "lat": 42.36664, "lon": -71.06196, "name": "North Station commuter rail platform" }
}
```

Kafka, the archive and the graph keep the true coordinates. Anything leaving them is masked: on the page, the part of the route inside the zone becomes a single point at North Station, and the MCP tool `where_at` answers:

```json
{ "time": "2026-07-11T16:33:00Z",
  "nearestFix": { "eventId": "c3d8…", "lat": 42.36664, "lon": -71.06196,
                  "createdAt": "2026-07-11T16:32:47.910Z", "dtSec": 12.1 },
  "nearbyEvents": [ "…" ] }
```

In a zone without `maskTo`, the phone would have discarded the fixes and the route would show a gap.

### 12:50 A 45-minute lunch

After five minutes without movement the app stops GPS until motion resumes. The [Flink job](../flink/README.md), if it is running, counts the silence between two fixes as time at the first one. When that adds up to at least 10 minutes within 150 m, it writes a `stay` to the topic `wos.derived.v1`:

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

- A stay gets `INCLUDES` and `ON` edges and joins neither chain. Its node keeps `endT`, the epoch milliseconds of `end`.
- Its id is computed from the trip, start and end, so processing the same fixes again gives the same stay.
- Stays are not archived. They can be recomputed from the archived fixes, and a page rebuilt from the archive keeps those it shows.
- The live-publisher adds a stay to the page as soon as it arrives. The last one of a trip comes seconds after `trip_end`.
- Deleting an event that was captured with coordinates between a stay's start and end removes the stay from the graph and the pages. Moving an event leaves the stays as Flink computed them.

Every minute the job also writes live statistics to the same topic, which the live-publisher merges into `live.json`:

```json
{ "schema": "live_stats.v1", "tripId": "9c2f4a71-…",
  "windowEnd": "2026-07-11T17:35:00.000Z", "kmSoFar": 6.812,
  "paceMinPerKm": null, "counts": { "location_stream": 412, "photo": 1, "note": 2 } }
```

### 18:02 End Trip

The app stops location tracking and sends the fixes it still held. Then it sends a `trip_summary` with the optional recap, and a `trip_end` 2 ms later. The `trip_end` carries the phone's position when the app can get one, so Flink runs the last stay up to it. When the `trip_end` arrives:

- The ledger and the graph mark the trip `archived` and set `endedAt`.
- `live.json` changes to `"status": "archived"` at once.

Publishing the trip again rebuilds `data.json` with the current privacy zones:

```json
{
  "trip": {
    "id": "9c2f4a71-5e8d-4b3a-8f6e-2d1c0b9a8e7f",
    "name": "Boston · Jul 2026",
    "startedAt": "2026-07-11T13:14:02.318Z",
    "endedAt": "2026-07-11T22:02:47.510Z",
    "tzOffsetMin": -240,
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
    { "id": "7d4e2f81-…", "type": "photo", "t": "2026-07-11T14:12:19.734Z",
      "text": "Dead calm at Long Wharf", "coords": [-71.050410, 42.360120],
      "coordsFrom": "route",
      "asset": { "src": "assets/7d4e2f81-….jpg",
                 "thumb": "assets/7d4e2f81-….thumb.jpg", "w": 1600, "h": 1200 },
      "replyTo": null },
    { "id": "b6e09c2d-…", "type": "bot_reply", "t": "2026-07-11T14:15:41.007Z",
      "text": "Flat water this early usually stays through midmorning. …",
      "coords": [-71.050120, 42.360480], "coordsFrom": "route",
      "asset": null, "replyTo": "5b8c3d92-…" }
  ]
}
```

`stats.events` counts everything captured, including fixes. The `events` array holds only published types. The photo and the reply have no coordinates of their own: theirs come from the fix each has an `AT` edge to, and `coordsFrom` says so.

### The next day: fixing a caption, the photo's time and place, and deleting a note

Captures stay editable, in the app and on the trip page in owner mode. Edits and deletes are new events that name the old one. The second edit leaves the caption (`text: null`) and gives the photo the time and place it was taken:

```json
{ "type": "event_edit", "eventId": "c81d…", "tripId": "9c2f4a71-…", "createdAt": "2026-07-12T14:20:11.402Z",
  "text": "Dead calm at Long Wharf, before the ferries", "meta": { "targetEventId": "7d4e2f81-…" }, "…": "…" }
{ "type": "event_edit", "eventId": "e3f7…", "tripId": "9c2f4a71-…", "createdAt": "2026-07-12T14:20:52.880Z",
  "text": null, "meta": { "targetEventId": "7d4e2f81-…", "newCreatedAt": "2026-07-11T14:09:30.000Z",
                         "place": { "lat": 42.35986, "lon": -71.04878 } }, "…": "…" }
{ "type": "event_delete", "eventId": "d90a…", "tripId": "9c2f4a71-…", "createdAt": "2026-07-12T14:21:37.118Z",
  "text": null, "meta": { "targetEventId": "5b8c3d92-…" }, "…": "…" }
```

1. The API merges each into a ledger row for its target, then sends it to Kafka. Text, time and place each keep the newest edit that set them. A new time more than five minutes in the future or outside the trip is refused with `400`.
2. The MCP server scans the ledger at most once a minute. From the next scan on, the note and its reply are absent from its answers, also while the graph still holds them. The edits reach it through the graph.
3. The live-publisher rebuilds the page at once from the graph and those rows. The photo has its new caption, time and place, and its entry in `data.json` loses `coordsFrom`, whether or not the graph has the edits. A deleted photo, voice note or video also leaves the blog bucket and the CloudFront cache. The deleted note is the question to `@bot` from 10:14, so its reply leaves the page with it. While the graph is unreachable, the graph-writer forwards the three events although it cannot write them, and the page is rebuilt from the archive and those rows.
4. The graph-writer changes the caption on the photo's node. It moves the node to 10:09:30 local time and gives it the new coordinates: the photo becomes `:Geo`, joins the route at its new time, and stops borrowing its place through `AT`. It removes the note's reply, then the note, each time linking the neighbours to each other. A reply that reaches it after the delete is not written.
5. The archiver stores the three events. The original note, its reply and the photo stay in the private archive, and a replay ends with the same result.
6. The phone that sent the delete takes the reply out of its Inbox once the API has accepted it.

The phone shows an edit made on it at once, and stores the server's text, time and place beside the event until the server has answered. If the API refuses the edit, or the owner discards it, the event on the phone goes back to them. An edit or a delete made on the website reaches the phone when the event's screen opens there and asks `GET /v1/events/{eventId}`. For an Apple Watch workout, the import asks as well before it reads the workout's route. [app/README.md](../app/README.md#an-edited-event-on-the-phone) has the rules.

Deleting the fix from 12:50 removes the lunch stay as well, because Flink computed the stay from that fix. The API stores the fix's capture time with the delete, as `fixT` on its `REV#` row. It comes from the fix's `EV#` row, which keeps the time and whether the event came with coordinates as captured. A stay arriving later, from a running Flink job or a replay, is dropped when it encloses that time, and the publishers and the MCP server apply the same check. Moving an event leaves the stays as Flink computed them.

### Later: deleting the whole trip

One event removes a trip and everything in it. The app and the website's owner mode send it for a trip that has ended, once the owner has confirmed:

```json
{ "type": "trip_delete", "eventId": "f1b6…", "tripId": "9c2f4a71-…", "createdAt": "2026-07-20T09:02:44.310Z",
  "text": null, "meta": {}, "…": "…" }
```

1. The API writes `deletedAt` and `visibility: "hidden"` to the trip's ledger row, then sends the event to Kafka. From then on the publishers withhold the trip with the reason `deleted`, and within a minute MCP answers every caller, the owner included, as for a trip that does not exist.
2. The graph-writer writes the tombstone again and forwards the event to the live-publisher before it touches the graph, then removes the trip's events, days and stays, then the trip node.
3. The live-publisher takes the page down without waiting for its debounce, removes the trip from `trips/index.json` and `atlas/data.json`, and clears `/trips/9c2f4a71-…/*` from CloudFront. It reads only the tombstone, so this also happens while the graph is unreachable; in that case the trip leaves the graph when a replay sends the event again.
4. The archiver stores the event. The archive keeps the trip's events, and the assets bucket keeps its photos, voice notes and videos. A replay writes `deletedAt` again from the archived `trip_delete` and sends none of the trip's other events, so the trip stays deleted.

The phone that sent the `trip_delete` removes its own copies of the trip's events once the API has accepted it. A phone that did not send it learns of the deletion when `GET /v1/trips/{tripId}` answers `410`: it stops recording the trip, keeps the trip's unsent events and sends none of them. An event that it sends before then goes to the archive and is ignored everywhere else. On both phones the replies to the trip's questions leave the Inbox.

## Reference

### Every event type

Unless noted, the producer is the iOS app, and the archiver, graph-writer and live-publisher consume the event. "Published" means it appears in the `events` array of a trip page.

| Type | Graph label | Published | Notes |
|---|---|---|---|
| `note` | `:Note` | yes | Text starting with `@bot` also goes to `wos.bot.jobs.v1` |
| `location` | `:Location` | no | A single fix. Feeds the route |
| `location_stream` | `:Location` | no | A fix from continuous tracking, or a point of an imported workout's route, which carries `meta.source` `apple_watch`. Main input of the Flink job |
| `photo` | `:Photo` | yes | Published as re-encoded JPEGs |
| `video` | `:Video` | yes | Up to 250 MB. A file over 4 MB arrives through an upload link. With Media quality Optimized, the app sends a 720p H.264 MP4 of up to a minute whose only metadata is a frame as cover art. Published with its caption, a cleaned copy of an H.264 file of up to 100 MB, and its cover art as the poster |
| `audio` | `:Audio` | yes | Voice note. The caption is in `text` and the app's transcript in `meta.transcript`, which the graph keeps as `transcript`. Published with both and a cleaned copy of the recording |
| `sensor_snapshot` | `:Sensor` | no | |
| `bluetooth` | `:Bluetooth` | no | |
| `llm_exchange` | `:Llm` | no | On-device AI chat. Kept off pages because it is private thinking; readable through MCP, outside a trip by the owner alone |
| `trip_start` | `:Marker` | yes | Creates the trip. `meta.publishWhileLive: false` holds the trip's page until `trip_end` |
| `trip_end` | `:Marker` | yes | Archives the trip. The app stops location tracking and sends the last fixes before it |
| `trip_summary` | `:Marker` | yes | Sets the trip's summary |
| `trip_pause`, `trip_resume` | `:Marker` | yes | Location tracking stops in between. The bot treats a paused span as intentional silence, and Flink ends a stay at the pause |
| `event_edit` | none | no | New text, time or place for an earlier event, named in `meta.targetEventId`. Sent by the app and by the website's owner mode |
| `event_delete` | none | no | Removes an earlier event everywhere except the archive, and the bot replies to it. Sent by the app and by the website's owner mode |
| `trip_delete` | none | no | Removes a whole trip everywhere except the archive, along with the trip's events that arrive later. Sent by the app and by the website's owner mode |
| `workout` | `:Workout` | yes | An Apple Watch workout the app imported. `meta`: `activityType`, `durationMin`, `distanceM`, `endedAt`, `indoor`, `source`. Sent without coordinates: the `AT` fix places it, unless an edit gives it a place |
| `bot_reply` | `:Reply` | yes | Sent by the responder. Also written to the inbox. Deleted with its question, `meta.replyTo` |
| `stay` | `:Stay` | in `stays` | Sent by Flink on `wos.derived.v1`. Not archived |

`trip_pause`, `trip_resume` and `trip_end` carry the phone's position in `meta` when the app can get one, with the fix's own time in `meta.timestamp`. [app/README.md](../app/README.md#pausing-and-ending-a-trip) has the rule.

Adding a type to the published list, `PUBLISHED_EVENT_TYPES` in [strays.ts](../services/shared/src/strays.ts), exposes it on every existing trip at its next publish, and its events outside the trips on the homepage and through MCP. [services/shared](../services/shared/README.md#edits-and-deletes) lists which types can be edited or deleted.

### The graph

![Chains, days, anchors and published files](diagrams/story-graph-shapes.svg)

| Node | Properties |
|---|---|
| `:Trip` | `tripId`, `name`, `startedAt`, `endedAt`, `summary`, `tz`, `status` |
| `:Day` | `key` (`<tripId>#<date>`), `date`, `tz` |
| `:Event` | `eventId`, `type`, `createdAt`, `t` (epoch ms), `tzOffsetMin`, `seq`, `text`, `streamSessionId`, `lat`, `lon`, `alt`, `hAcc`, `s3Key`, `mime`, `durationMin`, `endT` (end of a stay, epoch ms), `activityType`, `gapStart`, `gapEnd`, `replyTo` (bot replies), `transcript` (voice notes and videos) |

Every event node has `:Event`, the label from the table above, and any of these:

| Label | Meaning |
|---|---|
| `:Geo` | Has its own coordinates |
| `:Imported` | Imported or backdated |
| `:Derived` | Computed, such as a stay |
| `:Synthetic` | A smoke-test event. Public queries exclude it |

| Edge | Properties | Meaning |
|---|---|---|
| `(:Trip)-[:INCLUDES]->(:Event)` | | Membership |
| `(:Trip)-[:FIRST]->(:Event)` | | Earliest event |
| `(:Trip)-[:COVERS]->(:Day)`, `(:Event)-[:ON]->(:Day)` | | Local calendar day |
| `(:Event)-[:NEXT]->(:Event)`, `(:Day)-[:NEXT]->(:Day)` | `dtSec` between events | Order of capture |
| `(:Geo)-[:TRACK]->(:Geo)` | `dtSec`, `meters` | Route |
| `(:Event)-[:AT]->(:Geo)` | `dtSec` | Nearest fix within 15 minutes, for events without coordinates |
| `(:Reply)-[:REPLIES_TO]->(:Event)` | | Bot answer to its question, when the question was stored before the reply. The reply's `replyTo` names the question whichever came first, on nodes stored since that property was added |

[queries.md](queries.md) has example queries.

### The ledger table

| Key (`pk` / `sk`) | Contents |
|---|---|
| `EV#<eventId>` / `META` | One event's progress, with its capture time and whether it came with coordinates |
| `TRIP#<tripId>` / `STATE` | Name, dates, `status`, `visibility`, the last and first event of each chain, and counts per label. `publishWhileLive: false` from a `trip_start` sent with the switch off, `holdReleasedAt` once the owner released that hold, and `deletedAt` for a deleted trip |
| `TRIP#<tripId>` / `PUBLISH` | The live-publisher's marker for the trip page: last publish time, latest Flink statistics, the end time once the trip has one, and the pending mark |
| `REV#<tripId>` / `<eventId>` | The merged edits and deletes of one event: `text`, `newCreatedAt` and `place`, each with the `createdAt` and `seq` of the edit that set it (`editedAt`/`editSeq`, `timeEditedAt`/`timeEditSeq`, `placeEditedAt`/`placeEditSeq`); `deletedAt`; and with a delete [the capture time of the event](../services/shared/README.md#stays-and-deleted-location-points), `fixT` or `captureT`. `REV#UNTRIPPED` for events outside a trip |
| `ACTIVE` / `TRIP` | The trip given to v0.1.0 uploads, which carry no trip id |
| `ATLAS` / `PUBLISH` | The live-publisher's marker for the homepage map: last update and the pending mark |
| `HEALTH` / `DEPENDENCIES` | Result of the last check of Kafka, the graph and the Kafka triggers |

Each service writes its own fields on the event row:

| Field | Written by | When |
|---|---|---|
| `status: "received"`, `seq`, `receivedAt`, `located` and the event's identity | API | On accepting the event, if the id is new |
| `status: "produced"` | API | After Kafka confirms the write |
| `archivedAt`, `s3EventKey` | archiver | After the S3 write |
| `graphedAt` | graph-writer | After the graph write, and after the bot job for `@bot` events |
| `located` on a row the API wrote before it recorded the flag | graph-writer | Before an edit first changes the event's place, from the event as captured |

Duplicates are resolved from this row:

- A repeated upload of a `produced` event answers `duplicate: true`.
- A repeated upload of a `received` event is sent to Kafka again with its original `seq` and `receivedAt`.
- The graph-writer skips events that have `graphedAt`. The archiver rewrites the same object.
- The archiver and graph-writer update only existing rows, so a deleted row stays deleted.

The live-publisher writes the two `PUBLISH` rows:

| Field | Meaning |
|---|---|
| `lastPublishedAt` | Start of the last rebuild. The next 45 seconds are the debounce window |
| `headEventId`, `stats`, `endedAt` | Trip marker only: newest event on the page, latest Flink statistics, and the end time once a `trip_end` arrived or a page was built that has it |
| `pendingSince` | When the page fell behind: the first batch the debounce skipped, or the start of a rebuild that found `rev` changed when it wrote the row, or that read the archive because the graph did not answer. Present while a rebuild is due |
| `gsi1pk`, `gsi1sk` | `PUBLISH#PENDING` and the row's `pk`. Present together with `pendingSince` |
| `retryAt` | Earliest time of the next rebuild attempt by the schedule. Set before each attempt, and kept when the attempt fails or the graph does not answer |
| `fromArchive` | True on a pending page whose last rebuild read the archive because the graph did not answer. The next attempt compares the graph with the archive and builds the page from the graph if that has every archived event |
| `rev` | Counter that every write to the row raises. A rebuild records its page as current only if `rev` is unchanged since it read the row |

The index `gsi1` has two uses:

| `gsi1pk` | `gsi1sk` | Rows |
|---|---|---|
| `TRIP#<tripId>`, or `TRIP#UNTRIPPED` | `seq` | Every event row |
| `PUBLISH#PENDING` | The row's `pk` | The `PUBLISH` rows with a rebuild due, which the live-publisher's schedule queries every minute |

### Published files

| File in the blog bucket | Contents | Cached for |
|---|---|---|
| `trips/<tripId>/data.json` | Trip, route, stays, events | 30 seconds |
| `trips/<tripId>/live.json` | Status, latest event, statistics | not cached |
| `trips/<tripId>/assets/<eventId>.jpg`, `.thumb.jpg` | Photos and video posters | 1 year |
| `trips/<tripId>/assets/<eventId>.m4a` | Voice notes | 1 year |
| `trips/<tripId>/assets/<eventId>.mp4` | Videos | 1 year |
| `trips/index.json` | Id, name, dates, status and latest event time of every visible trip | 30 seconds |
| `atlas/data.json` | The homepage map: each trip's route in at most 100 points, plus events outside any trip | 30 seconds |
| `atlas/assets/` | Photos, voice notes, videos and video posters of events outside any trip | 1 year |

- Coordinates are `[longitude, latitude]`, rounded to six decimals.
- An event in `data.json` has `coordsFrom: "route"` when its coordinates are those of the nearest fix. An event with its own coordinates, or with none, has no such key.
- A bot reply has `replyTo`, its question's `eventId`, when the same file lists the question. Otherwise `replyTo` is `null` in `data.json`, and `atlas/data.json` leaves the key out.
- A trip that never ended keeps the status `live`. The viewer stops showing it as live six hours after `lastEventAt`.
- The [schemas](../services/publisher/src/schema.ts) reject unknown keys, so a new envelope field cannot reach a page by accident.

## Privacy

Public surfaces show no device metadata and no true coordinates inside a privacy zone.

### Zones

A zone is a circle, an optional polygon that replaces the circle, and an optional decoy point, `maskTo`. [zones.ts](../services/shared/src/zones.ts) gives one of three verdicts for a coordinate:

| Verdict | When | On the phone | On public surfaces |
|---|---|---|---|
| `clear` | Outside every zone | Uploaded | Shown |
| `drop` | In a zone without `maskTo` | Location fixes are discarded. Other captures are sent without coordinates | Coordinates removed |
| `mask` | In a zone with `maskTo` | Uploaded as captured once the server has had the zone for two minutes. Before then, handled as `drop` | Moved to the decoy |

- `drop` wins where zones overlap, and a point on the boundary counts as inside.
- Public surfaces use the server's current list, so a new zone also covers past trips once they are published again.
- A place set by an edit counts as a captured one: public surfaces move it to the decoy or remove it.
- For a stay, public surfaces widen every zone by 250 m. The phone sends no fixes from inside a zone without a decoy, so a night at a hotel there would otherwise appear as a stay at its edge.

### Where each rule is enforced

| Data | Enforcement |
|---|---|
| Coordinates in zones | The phone at capture, the publishers before simplifying the route, every MCP result, and the bot's context |
| Photo and video poster metadata | Removed by re-encoding on publish |
| Voice note and video metadata | Removed on publish by copying the recording into a new file without tags, timed metadata or dates |
| Uploaded video and audio files | An Optimized video carries only its cover art. An Original video and a voice note keep the metadata the phone wrote, except the place of a library clip whose place must not be sent, so MCP links to uploaded files only for the owner |
| Device metadata (`meta.device`) | Kept in Kafka and S3 only. Graph properties come from an allowlist, and page schemas reject unknown keys |
| Deleted events | The ledger's `REV#` rows, read on every publish and by the MCP server's ledger scan, which is cached for about a minute, and removal from the graph. MCP answers every caller as if the event did not exist, except to an owner-token `query_graph` query that computes values before the graph-writer has removed the event. Bot replies to a deleted event, and stays around one with coordinates, go with it. `GET /v1/consume` leaves those replies out, and the bot does not answer a question that was deleted before its turn. After an edit of its time or place, such a stay can remain until the graph-writer has applied the delete |
| Hidden trips | `visibility: "hidden"` on the trip's ledger row. Publishers refuse to write the trip, and MCP answers as if it did not exist, except to an owner-token `query_graph` query that computes values, such as `toString(g.lat)`, which reads the trip's track, times, name and text (PRD §7.3) |
| Held trips | `publishWhileLive: false` on the trip's ledger row, with no `endedAt` and no `holdReleasedAt`. Publishers refuse to write the trip until it ends or is released, and MCP answers every caller but the owner as if it did not exist, `graph://stats` included. Until a trip's `trip_start` is stored (`startedAt` on the row), the live-publisher builds no page for it, `just publish --atlas` leaves it off the homepage map and MCP treats it as held |
| Deleted trips | `deletedAt` on the trip's ledger row, written with `visibility: "hidden"` before the `trip_delete` reaches Kafka. The shared rule reads it before the other fields: publishers refuse to write the trip, and MCP answers every caller as if it did not exist, except to an owner-token `query_graph` query that computes values before the graph-writer has removed the trip. The graph-writer removes the trip from the graph and ignores its later events, and a replay writes `deletedAt` again from the archive before it sends anything. `GET /v1/consume` leaves out the bot's replies about the trip, and the bot answers no question from it |
| Trips without a ledger row | MCP answers every caller but the owner as if the trip did not exist until the ledger scan, cached for about a minute, has the trip's `STATE` row |
| Events outside every trip | The publisher puts those of a published type on the homepage, with the first 200 characters of their text. MCP gives every caller but the owner the same events and the same part of each, with a photo at the size it was uploaded, and answers for the others as if they did not exist, `graph://stats` included |
| Bot replies | Zone coordinates are removed from the prompt, and the bot is told not to repeat raw coordinates |

---
name: publish-a-trip
description: Publish or republish a trip's public web page with just publish — the final-pass render of data.json, live.json, and privacy-safe photos, voice notes and videos to the blog bucket.
---
# Publish a trip

`just publish` rebuilds one trip's page: it loads the trip from the graph, or from the S3 archive if the graph fails, applies the current privacy
zones, re-encodes photos and video posters without EXIF, copies voice notes and videos without their metadata, and overwrites `trips/<tripId>/` in the blog bucket. Run it
again after adding a privacy zone.

## Read first
- services/publisher/README.md: the steps, the output files and what is removed for privacy.

## Commands
```bash
just publish --trip <tripId>
just publish --trip <tripId> --from-archive   # skip the graph
just publish --atlas                          # rebuild the home-page map of every visible trip
```
It needs AWS credentials and these variables:

| Variable | Value |
|---|---|
| `WOS_WEB_BUCKET`, `WOS_ASSETS_BUCKET`, `WOS_ZONES_TABLE` | Required |
| `WOS_GRAPH_URI`, `WOS_GRAPH_USER`, `WOS_GRAPH_PASSWORD` | To read from the graph |
| `WOS_ARCHIVE_BUCKET` | To read from the S3 archive. Set the graph, the archive or both |
| `WOS_LEDGER_TABLE` | To respect hidden, held and deleted trips. Without it, hidden and held trips count as visible |
| `WOS_WEB_URL` | To print the public URL |

The bucket names are outputs of WosCoreStack and WosWebStack. The page appears at `https://travel.michaelwheeler.ai/trips/<tripId>/`.

## Gotchas
- Published types are `note`, `photo`, `audio`, `video`, `workout`, `bot_reply` and the trip markers. Location fixes appear only as the route. AI prompts are never published.
- A trip with no publishable events fails with an error and leaves the existing page in place.
- A trip started with "Publish while live" off is held until its `trip_end`, and `just publish` refuses it with `NOT published: <tripId> is held until it ends`. To publish it before then, release the hold: `curl -X POST https://api.travel.michaelwheeler.ai/v1/trips/<tripId>/publish -H "Authorization: Bearer $WOS_TOKEN"` with an owner token. The trip then publishes, and updates live like any other.
- A trip removed by `trip_delete` is refused with `NOT published: <tripId> was deleted by a trip_delete`: the run deletes what is left of its page and writes nothing. The publish route answers `410` for it. Without `WOS_LEDGER_TABLE`, the archive alone cannot rebuild a deleted trip, and the run fails as for an unknown trip.
- `just publish --atlas` leaves out a trip whose `trip_start` has not reached the server, because that event can hold the trip, and logs `atlas rebuild skipped a trip without a trip_start`. The trip joins the map with its first page. A trip that has been published stays on the map.
- A voice note or video whose file cannot be cleaned (no file, over 100 MB, unreadable, in a codec other than H.264 and AAC such as HEVC, or with a named track) is published with its caption and any transcript and no player. The warning `media publish failed` gives the reason, and the publisher README says what to do about each one. A refused file is recorded in its original's tags: later publishes leave it unread and log `media refused earlier` at info level in place of the warning.
- A video without cover art, or whose cover art cannot be decoded, is published with no poster (`asset: null`). The second case logs `video poster failed`.

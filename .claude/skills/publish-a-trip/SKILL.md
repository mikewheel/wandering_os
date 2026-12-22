---
name: publish-a-trip
description: Publish or republish a trip's public web page with just publish — the final-pass render of data.json, live.json, and privacy-safe photos and voice notes to the blog bucket.
---
# Publish a trip

`just publish` rebuilds one trip's page: it loads the trip from the graph, or from the S3 archive if the graph fails, applies the current privacy
zones, re-encodes photos without EXIF, copies voice notes without their metadata, and overwrites `trips/<tripId>/` in the blog bucket. Run it
again after adding a privacy zone.

## Read first
- services/publisher/README.md: the steps, the output files and what is removed for privacy.

## Commands
```bash
just publish --trip <tripId>
just publish --trip <tripId> --from-archive   # skip the graph
just publish --atlas                          # rebuild the home-page map of every trip
```
It needs AWS credentials and these variables:

| Variable | Value |
|---|---|
| `WOS_WEB_BUCKET`, `WOS_ASSETS_BUCKET`, `WOS_ZONES_TABLE` | Required |
| `WOS_GRAPH_URI`, `WOS_GRAPH_USER`, `WOS_GRAPH_PASSWORD` | To read from the graph |
| `WOS_ARCHIVE_BUCKET` | To read from the S3 archive. Set the graph, the archive or both |
| `WOS_LEDGER_TABLE` | To respect hidden and deleted trips. Without it, hidden trips count as visible |
| `WOS_WEB_URL` | To print the public URL |

The bucket names are outputs of WosCoreStack and WosWebStack. The page appears at `https://travel.michaelwheeler.ai/trips/<tripId>/`.

## Gotchas
- Published types are `note`, `photo`, `audio`, `workout`, `bot_reply` and the trip markers. Location fixes appear only as the route. Video and AI prompts are never published.
- A trip with no publishable events fails with an error and leaves the existing page in place.
- A trip removed by `trip_delete` counts as hidden: the run deletes what is left of its page and writes nothing. The printed advice to re-publish from the phone does not apply, because the publish route answers `410` for a deleted trip. Without `WOS_LEDGER_TABLE`, the archive alone cannot rebuild a deleted trip, and the run fails as for an unknown trip.
- A voice note whose recording cannot be cleaned (missing, over 100 MB, unreadable, not AAC, or with a named track) is published with its caption and transcript and no player. The warning `media publish failed` gives the reason.

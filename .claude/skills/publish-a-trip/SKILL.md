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
just publish --atlas                          # rebuild the home-page map of every trip
```
It needs AWS credentials and these variables:

| Variable | Value |
|---|---|
| `WOS_WEB_BUCKET`, `WOS_ASSETS_BUCKET`, `WOS_ZONES_TABLE` | Required |
| `WOS_GRAPH_URI`, `WOS_GRAPH_USER`, `WOS_GRAPH_PASSWORD` | To read from the graph |
| `WOS_ARCHIVE_BUCKET` | To read from the S3 archive. Set the graph, the archive or both |
| `WOS_LEDGER_TABLE` | To respect hidden trips. Without it, hidden trips count as visible |
| `WOS_WEB_URL` | To print the public URL |

The bucket names are outputs of WosCoreStack and WosWebStack. The page appears at `https://travel.michaelwheeler.ai/trips/<tripId>/`.

## Gotchas
- Published types are `note`, `photo`, `audio`, `video`, `workout`, `bot_reply` and the trip markers. Location fixes appear only as the route. AI prompts are never published.
- A trip with no publishable events fails with an error and leaves the existing page in place.
- A voice note or video whose file cannot be cleaned (no file, over 100 MB, unreadable, in a codec other than H.264 and AAC such as HEVC, or with a named track) is published with its caption and any transcript and no player. The warning `media publish failed` gives the reason, and the publisher README says what to do about each one.
- A video without cover art is published with no poster (`asset: null`).

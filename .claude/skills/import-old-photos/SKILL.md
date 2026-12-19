---
name: import-old-photos
description: Turn a folder of old geotagged photos into a browsable retroactive trip with just import-photos (photo import, backfill a past trip from the camera roll).
---
# Import old photos

`just import-photos` reads the capture time and GPS position from each photo's EXIF data and posts a compressed copy (JPEG, 2048 px on the long
edge) to the API as a photo event. The folder becomes one trip. The originals stay on your machine.

## Read first
- tools/README.md: the `import-photos` command.

## Commands
```bash
just import-photos ~/Photos/iceland --name "Iceland · Sep 2023" --dry-run   # print the plan
just import-photos ~/Photos/iceland --name "Iceland · Sep 2023" \
  --endpoint https://api.travel.michaelwheeler.ai/v1/produce --token <owner-token>
just publish --trip <tripId>   # the import prints the trip id
```
- `--endpoint` and `--token` default to `WOS_PRODUCE_URL` and `WOS_OWNER_TOKEN`.
- `--concurrency` sets the number of parallel uploads (default 3).

## Gotchas
- Put every photo for the trip in the folder before importing. Ids come from the photo contents, so re-running the same folder adds nothing, and adding a photo later creates a second trip.
- It reads `.jpg`, `.jpeg`, `.heic` and `.png` files directly inside the folder. HEIC needs macOS. Photos with no EXIF capture time are skipped with a warning.
- All photos are converted before the first upload, so an unreadable one stops the import with nothing sent.
- A photo whose EXIF has no timezone keeps its local time, labelled as UTC.
- Imported trips have no stays (periods spent in one place) until you replay them through the Flink job: `just live-up`, `just replay --trip <tripId>`, wait for it to finish, `just live-down`.

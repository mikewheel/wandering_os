# Media test files

Short recordings for the cleaner in [src/media.ts](../../src/media.ts). [media.test.ts](../media.test.ts) reads them as they are. [media.exif.test.ts](../media.exif.test.ts) stamps a copy of each with a location, make, model, software and serial number before cleaning it, and needs exiftool. CI has no encoder, so the files are committed.

| File | Holds | Made with |
|---|---|---|
| `tone.m4a` | 3 s of a 440 Hz tone, AAC mono, with an iTunes `ilst` tag | `afconvert -f m4af -d aac tone.wav tone.m4a`, from a 3 s 440 Hz sine written as a 44.1 kHz 16-bit mono WAV |
| `clip-h264.mov` | 3 s of 320×240 H.264 with AAC sound; creation date, location, make, model and software in `Keys` and `udta`; a timed metadata track with one location sample a second | `swift make-clip.swift clip-h264.mov h264 3 320 240` |
| `clip-portrait.mov` | the same for 2 s, with a 90° rotation so that it plays as 240×320 | `swift make-clip.swift clip-portrait.mov h264 2 320 240 15 plain portrait` |
| `clip-hevc.mov` | the same as `clip-h264.mov` with HEVC video, which the cleaner refuses | `swift make-clip.swift clip-hevc.mov hevc 3 320 240` |
| `clip-cover.mp4` | `clip-hevc.mov` re-encoded to H.264 at 320×240, keeping only the metadata `.forSharing()` allows, with the frame at 0.5 s as iTunes cover art | `swift export-clip.swift clip-hevc.mov clip-cover.mp4 720 sharing artwork itunes` |

The location the clips carry, +42.3601 −071.0589, is a public point in Boston.

## Scripts

Both run on macOS with the Xcode command-line tools, as `swift <script> <arguments>`.

- `make-clip.swift <out.mov> <h264|hevc> <seconds> <width> <height> [fps] [plain|noise] [portrait]` writes a movie with AVAssetWriter: a moving gradient (or noise) picture, a 440 Hz tone, the metadata an iPhone writes and a timed location track.
- `export-clip.swift <in> <out.mp4|out.mov> <passthrough|medium|540|720|1080|hevc1080> <sharing|none> [artwork|noart] [itunes]` re-encodes a clip with AVAssetExportSession, optionally filtering its metadata with `.forSharing()` and embedding a frame as cover art.

A regenerated file has different creation dates and so different bytes. The tests compare durations, sizes and tags rather than bytes, so a regenerated file passes as long as it holds the same things.

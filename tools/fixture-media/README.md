# Fixture recordings

Recordings for the viewer's sample trips and sample atlas. [src/fixtures.ts](../src/fixtures.ts) copies each one into [web/public/fixtures](../../web/public/fixtures) under the name the publisher gives a published file, `assets/<eventId>.m4a` for a voice note and `assets/<eventId>.mp4` for a video, and writes the event's `media` from the `Recording` entry that names the file.

| File | Contents | Used by |
|---|---|---|
| `tone.m4a` | A 3-second tone, AAC in an MPEG-4 audio file, 15,834 bytes | The voice note in `sf-archived` and the stray voice note in `atlas` (`VOICE_NOTE`) |
| `clip-h264.mp4` | A 3-second 320 × 240 test pattern at 15 frames a second, H.264 with an AAC tone, 82,688 bytes | The video in `sf-video` (`CLIP`) |

`clip-h264.mp4` comes from the publisher's test script, `swift make-clip.swift clip-h264.mov h264 3 320 240` in [services/publisher/test/fixtures](../../services/publisher/test/fixtures), copied into a new MP4 by the publisher's cleaner (`cleanMedia` in [services/publisher/src/media.ts](../../services/publisher/src/media.ts)). The cleaner drops the tags and the location track and sets the header dates to zero. The script draws the video's poster with `drawClipFrame`, which computes the clip's first frame.

To replace a recording:

1. Keep the formats of a published file, AAC sound and H.264 picture in an MP4 file, which current browsers play.
2. Set the entry's `durationSec` to the file's length rounded to 0.1 s, and for a video its `w` and `h`.
3. For a video, change the poster to match the new first frame.
4. Run `npx tsx tools/src/fixtures.ts` from the repo root.

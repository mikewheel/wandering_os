# Fixture recordings

Recordings for the viewer's sample trips. [src/fixtures.ts](../src/fixtures.ts) copies each one into [web/public/fixtures](../../web/public/fixtures) under the name the publisher gives a published file, `assets/<eventId>.m4a`, and writes the event's `media` from the `Recording` entry that names the file.

| File | Contents | Used by |
|---|---|---|
| `tone.m4a` | A 3-second tone, AAC in an MPEG-4 audio file, 15,834 bytes | The voice note in `sf-archived` (`VOICE_NOTE`) |

To replace a recording:

1. Keep the formats of a published file, AAC sound and H.264 picture in an MP4 file, which current browsers play.
2. Set the entry's `durationSec` to the file's length rounded to 0.1 s.
3. Run `npx tsx tools/src/fixtures.ts` from the repo root.

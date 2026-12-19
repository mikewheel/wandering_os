# Test events

Sample event messages for `EnvelopeSerdeGoldenTest`, which checks that the job can parse every format found on the bus and in the archive.

| File | Source |
|---|---|
| `legacy-*.json` | Byte-for-byte copies of the files in [services/shared/fixtures](../../../../../services/shared/fixtures), captured from version 0.1.0 of the app. The API accepts that format permanently. |
| `canonical-location.json` | `legacy-location.json` as the API writes it to `wos.events.v1`, with coordinates under `lat` and `lon` |
| `canonical-location-legacy-meta.json` | The same event with coordinates under the older `latitude` and `longitude` keys |

Both canonical files have to parse to the same coordinates. If a file in `services/shared/fixtures` changes, copy it here again.

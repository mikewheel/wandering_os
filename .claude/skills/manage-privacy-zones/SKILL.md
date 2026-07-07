---
name: manage-privacy-zones
description: Create, edit, move, or seed privacy zones and their decoy (maskTo) points — the parts the app can't do: polygon geofences and mask-to-point decoys — via the /v1/privacy-zones API or the Zones DynamoDB item. Covers the schema, the geometry invariants, seeding a boundary from an authoritative source, and a starting point for building first-class in-app support.
---
# Manage privacy zones

Privacy zones (PRD §4.6) are permanent scrub filters around sensitive places.
A fix inside a zone is either dropped (never captured — the route gap is the
feature) or, if the zone has a `maskTo`, relocated to a public decoy point. The
same zone list is enforced at four layers: client capture-drop, publisher, MCP,
and `live.json`. Enforcement is **retroactive** — every layer re-reads the
server copy, so changing a zone re-scrubs already-archived data.

**Why this skill exists — the app can only do half of it.** The iOS editor
(`ZoneEditorSheet`) creates/edits **radius** zones and their name/kind/radius.
It does **not** let you set a **polygon** geofence or a **`maskTo`** decoy — those
exist on the wire contract and are enforced everywhere, but can currently only
be written from the backend. This skill is how you do that half, and a spec
starting point for making it first-class in the UI.

## Read first (don't trust memory — verify against these)
- `services/shared/src/zones.ts` — the **zod schema is the single contract**
  (`zoneSchema`, `zoneListSchema`) plus the geometry (`pointInZone`,
  `zoneVerdict`). Import it; never redefine the shape.
- `services/api/src/zones.ts` — `GET`/`PUT /v1/privacy-zones` (owner-only,
  full-list replace, `If-Match` version guard, 409 on mismatch).
- `app/BasicEventProducer/Core/PrivacyZone.swift` — the client mirror (Codable
  shape, `ZoneFilter` geometry, capture-drop). Kept vertex-for-vertex in sync
  with the server geometry.
- `app/BasicEventProducer/Features/PrivacyZones/` — the UI. `PrivacyZonesView`
  (map: polygon overlay + radius circle + decoy dot), `ZoneEditorSheet` (detail
  sheet), `PrivacyZone+Map.swift` (`polygonCoordinates`, `maskCoordinate`).
- `services/shared/fixtures/zone-west-end.json` — the reference/golden zone (a
  real polygon + `maskTo`). Keep it in sync with production (see below).
- PRD §4.6 and `docs/DATA_MODEL.md` — the normative model, JULY4 S1/S2 rules.

## The zone shape (and its invariants)
```jsonc
{
  "id": "0197f4a1-9999-4000-8000-000000000001", // MUST be a UUID string
  "name": "West End (Boston)",
  "kind": "home",                                // home | lodging
  "center": { "lat": 42.3651, "lon": -71.0645 },
  "radiusM": 800,                                // required; circle fallback
  "polygon": [[-71.071, 42.3608], ...],          // optional [lon,lat] ring, ≥3
  "maskTo": { "lat": 42.366389, "lon": -71.062389, "name": "North Station …" }
}
```
- **`id` must be a UUID and never change.** The shipped app decodes zone ids as
  `UUID`; one non-UUID id nils the **whole** list on sync (JULY4 S1). When
  editing a zone, reuse its id; when adding, mint a fresh UUID once.
- **`polygon` REPLACES the circle** in `pointInZone` when present (≥3 vertices).
  The circle stays required so old clients that ignore polygons degrade to
  over-dropping. Vertices are `[lon, lat]` (GeoJSON order). **Single ring only**
  — no holes, no MultiPolygon; take the largest ring if a source has several.
- **`maskTo` = mask; absent = drop.** With a decoy, in-zone captures relocate to
  it at every exit layer; without, they drop on-device. The **decoy itself is
  always capturable** (it's a public claim), so it should sit **inside** the
  zone. On overlap between a drop and a mask zone, **drop wins** (errs private).
  Boundary/edge points count as **inside** (errs private).
- **Friend-facing surfaces never expose** zone coordinates or device metadata
  (MCP, published pages, `live.json`). Only the owner tier sees them.

## Where it lives & two ways to change it
Storage: DynamoDB table `WosCoreStack-ZonesTableF161C99C-*` (account
`458443189947`, `us-east-1`), a single item `pk=OWNER, sk=ZONES` of shape
`{ zones: [...], version: N, updatedAt }`. **`PUT`/`PutItem` replaces the entire
list** — always read, modify, write the whole thing.

### Path A — the API (preferred; zod-validated)
Needs an owner token (`just mint-token --role owner --label <name> --ttl 1h`)
and the API URL (CFN output `ApiCustomDomain`/`ApiUrl`).
```bash
API=$(AWS_PROFILE=wandering_os aws cloudformation describe-stacks \
  --query "Stacks[].Outputs[?OutputKey=='ApiCustomDomain'||OutputKey=='ApiUrl'].OutputValue" --output text | head -n1)
TOKEN=<owner token>
# GET → {zones, version}; echo version back as If-Match on PUT (409 on mismatch)
curl -fsS -H "Authorization: Bearer $TOKEN" "$API/v1/privacy-zones"
curl -fsS -X PUT "$API/v1/privacy-zones" -H "Authorization: Bearer $TOKEN" \
  -H 'If-Match: "5"' -H 'Content-Type: application/json' --data-binary @zones.json
# zones.json is { "zones": [ <zone>, ... ] } — the FULL list.
```

### Path B — direct DynamoDB (no token; bypasses zod, so keep the shape valid)
Needs `AWS_PROFILE=wandering_os`. Read-modify-write with a version guard.
```bash
export AWS_PROFILE=wandering_os
T=WosCoreStack-ZonesTableF161C99C-GDBDXPHPBGHH
NOW=$(date -u +%Y-%m-%dT%H:%M:%S.000Z)
# Example: move the decoy of the first zone, bump version 5 -> 6.
aws dynamodb get-item --table-name "$T" --key '{"pk":{"S":"OWNER"},"sk":{"S":"ZONES"}}' --output json \
| jq --arg now "$NOW" '.Item
    | .zones.L[0].M.maskTo.M.lat.N = "42.366389"
    | .zones.L[0].M.maskTo.M.lon.N = "-71.062389"
    | .version.N = "6" | .updatedAt.S = $now' > item.json
aws dynamodb put-item --table-name "$T" --item file://item.json \
  --condition-expression 'attribute_exists(pk) AND #v = :cur' \
  --expression-attribute-names '{"#v":"version"}' \
  --expression-attribute-values '{":cur":{"N":"5"}}'
```
To write a **plain JSON** zone list via Path B, marshal it to AttributeValues
generically (top level is a bare attribute map, not wrapped in `{M:…}`):
```bash
jq -n --slurpfile p zones.json --arg now "$NOW" '
  def m: if type=="object" then {M: map_values(m)}
         elif type=="array" then {L: map(m)}
         elif type=="number" then {N: (.|tostring)}
         elif type=="string" then {S: .}
         elif type=="boolean" then {BOOL: .}
         elif .==null then {NULL: true} else error end;
  { pk:"OWNER", sk:"ZONES", zones:$p[0].zones, version:6, updatedAt:$now } | map_values(m)'
```

## Seeding a polygon zone from an authoritative boundary
1. **Get the ring** as GeoJSON `[lon,lat]`. For a public boundary via ArcGIS,
   the org's hosted `services.arcgis.com/.../query` layer is often **token-gated**
   (HTTP 499) — resolve the item to its real FeatureServer instead. The West End
   came from BPDA's public layer:
   `https://gis.bostonplans.org/hosting/rest/services/Hosted/Boston_Neighborhood_Boundaries/FeatureServer/5/query?where=name='West End'&outSR=4326&f=geojson`
   (find the layer id via `.../FeatureServer?f=json`; the item id is
   `fefd5fb156d9419e80a3944a62bd64ab`). If the geometry is a **MultiPolygon**,
   take the **largest ring** (`coordinates[i][0]`) — the schema is single-ring.
2. **Mint the id once** (a UUID) and never regenerate it.
3. **Verify the geometry** before writing — a too-tight ring silently leaks:
```bash
python3 - <<'PY'  # every check should print True
import json
z=json.load(open("zone.json"))["zone"]; ring=z["polygon"]
def inside(lon,lat,r):
    c=False;n=len(r);j=n-1
    for i in range(n):
        xi,yi=r[i];xj,yj=r[j]
        if ((yi>lat)!=(yj>lat)) and (lon<(xj-xi)*(lat-yi)/(yj-yi)+xi): c=not c
        j=i
    return c
print("home center inside:", inside(z["center"]["lon"], z["center"]["lat"], ring))
if z.get("maskTo"): print("decoy inside:", inside(z["maskTo"]["lon"], z["maskTo"]["lat"], ring))
PY
```
   Also sanity-check that no point you expect to stay *captured* falls inside the
   new ring (and vice-versa).
4. **Write** the full list (Path A or B). Then relaunch/`just flash` the app — it
   pulls the server copy on launch (`PrivacyZoneStore.init`). Server scrub is
   already retroactive.

## Keep the fixture (and tests) in sync
`services/shared/fixtures/zone-west-end.json` is the golden reference and the
seed source. When you change the canonical zone in production, mirror it here.
- The only test that **loads** the fixture is
  `services/mcp/test/journey-july4.int.test.ts` — it derives `NORTH_STATION`
  from `WEST_END.maskTo`, so moving the decoy stays internally consistent **as
  long as the decoy is inside the ring**. It runs in backend CI (Docker).
- iOS tests (`PolygonZoneTests`, `PrivacyZoneMapOverlayTests`,
  `PrivacyZoneEditorTests`) use **inline** coordinates, not the fixture, so
  they're unaffected by fixture edits.
- Any fixture change touches `services/**` → **backend CI runs** on the PR.

## Gotchas (consolidated)
- UUID `id`, never regenerate — a bad id nils the whole list on the phone.
- Full-list replace + `If-Match`/conditional version — GET, merge, PUT; 409/`ConditionalCheckFailed` means someone else wrote, so re-read and retry.
- Polygon replaces the circle; `radiusM` stays required as the old-client fallback.
- Single ring only; MultiPolygon/holes not supported — take the largest ring.
- Decoy should be inside the zone and is always capturable; drop beats mask; edges count as inside.
- Path B bypasses zod — a malformed shape can nil the list or fail enforcement. Prefer Path A, or validate against `zoneSchema` before writing.
- Never surface zone coords on friend-facing surfaces.

## Making it first-class (spec starting point)
The **wire contract already supports polygon + maskTo** (zod in
`services/shared`, Swift `Codable` in `PrivacyZone.swift`) — so first-class
support is **UI + validation only, no contract change**. To build it:
- **`ZoneEditorSheet`**: add a **decoy picker** (map long-press to set/clear
  `maskTo`; a toggle between drop and mask) and a **polygon editor** (draw
  vertices, or an "import boundary" flow pasting GeoJSON / a neighborhood
  lookup). Display helpers already exist: `polygonCoordinates`, `maskCoordinate`,
  and `inZoneBehavior`.
- **Validate client-side** with the existing geometry (`ZoneFilter.pointInZone`)
  before `push()` — decoy inside the ring, ring ≥3, keep the id.
- **Reuse the read-only foundation** already shipped: the map draws the polygon
  overlay + the decoy dot, and the editor shows the resolve point. That's the
  display half; this feature is the write half.
- Keep the sync path (`PrivacyZoneStore.push()` → `PUT` full list with
  `If-Match`) and the invariants above.

---
name: manage-privacy-zones
description: Create, edit, move, or seed privacy zones and their decoy (maskTo) points — the parts the app can't do (polygon geofences and mask-to-point decoys) — via the /v1/privacy-zones API or the Zones DynamoDB item. Covers the schema, the geometry invariants, seeding a boundary from an authoritative source, and a starting point for building first-class in-app support.
---
# Manage privacy zones

A privacy zone hides coordinates around a sensitive place. Location fixes inside it are dropped, or moved to a public decoy point when the zone
has a `maskTo`. The app, the publishers (pages and `live.json`) and the MCP server all enforce the same list. The server-side layers read it
fresh, so a changed zone applies to old data the next time a trip is published or queried.

The iOS editor creates circular zones and edits names, kinds and radii. Polygons and decoys are written through the API or DynamoDB, as below.

## Read first
- `services/shared/src/zones.ts`: the zod schema (`zoneSchema`, `zoneListSchema`) and the geometry (`pointInZone`, `zoneVerdict`).
- `services/api/src/zones.ts`: `GET` and `PUT /v1/privacy-zones`, owner token only.
- `app/BasicEventProducer/Core/PrivacyZone.swift`: the Swift copy of the shape and geometry.
- `services/shared/fixtures/zone-west-end.json`: a complete example with a polygon and a decoy.

## Zone shape
```jsonc
{
  "id": "0197f4a1-9999-4000-8000-000000000001", // any non-empty string; the app generates UUIDs
  "name": "West End (Boston)",
  "kind": "home",                                // home | lodging
  "center": { "lat": 42.3651, "lon": -71.0645 },
  "radiusM": 800,                                // used when there is no polygon
  "polygon": [[-71.071, 42.3608], ...],          // optional [lon, lat] ring, 3 or more points
  "maskTo": { "lat": 42.366389, "lon": -71.062389, "name": "North Station …" } // optional decoy
}
```
- Keep a zone's `id` when you edit it. The app matches zones by id.
- A `polygon` takes precedence over the circle. Keep `center` and `radiusM` in the zone as well.
- The polygon is a single ring. Holes and MultiPolygons are unsupported, so take the largest ring from such a source.
- Put the decoy inside the zone. The decoy point itself is always shown.
- Points on the boundary count as inside. Where a drop zone overlaps a decoy zone, the point is dropped.

## Change the list through the API
`PUT` replaces the whole list, so fetch it, edit it and send all of it back. Use an owner token
(`just mint-token --role owner --label <name> --ttl 1h`).
```bash
API=https://api.travel.michaelwheeler.ai
TOKEN=<owner token>
curl -fsS -H "Authorization: Bearer $TOKEN" "$API/v1/privacy-zones"   # {zones, version}
# zones.json holds { "zones": [ <zone>, ... ] }; If-Match is the version you just read
curl -fsS -X PUT "$API/v1/privacy-zones" -H "Authorization: Bearer $TOKEN" \
  -H 'If-Match: "5"' -H 'Content-Type: application/json' --data-binary @zones.json
```
A 409 means the list changed after you read it. Fetch it again and repeat the edit.

## Change the list in DynamoDB
Use this when the API is unavailable. It skips schema validation, so check the shape yourself. The list is one item with key `pk=OWNER, sk=ZONES`
and attributes `zones`, `version` and `updatedAt`.
```bash
export AWS_PROFILE=wandering_os
T=$(aws cloudformation describe-stacks --stack-name WosCoreStack \
  --query "Stacks[0].Outputs[?OutputKey=='ZonesTableName'].OutputValue" --output text)
NOW=$(date -u +%Y-%m-%dT%H:%M:%S.000Z)
# Example: move the first zone's decoy and raise the version from 5 to 6.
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
To build `item.json` from a plain JSON zone list:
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

## Seed a polygon from a public boundary
1. Get the ring as GeoJSON `[lon, lat]`. The West End zone comes from Boston's public neighborhood layer:
   `https://gis.bostonplans.org/hosting/rest/services/Hosted/Boston_Neighborhood_Boundaries/FeatureServer/5/query?where=name='West End'&outSR=4326&f=geojson`.
   Hosted `services.arcgis.com` layers often need a token (HTTP 499). Look for the city's own FeatureServer instead.
2. Give the zone a new UUID, and keep it from then on.
3. Check the geometry before writing, because a ring that is too tight exposes real locations. Every line should print `True`:
```bash
python3 - <<'PY'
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
4. Write the full list, then relaunch the app so it fetches the new zones.
5. If you changed the West End zone, update `zone-west-end.json` to match. `services/mcp/test/journey-july4.int.test.ts` loads it and needs the decoy inside the ring.

## Gotchas
- Zone coordinates must stay off every friend-facing surface: MCP answers, published pages and `live.json`.
- Republish a trip after adding a zone that covers it (`just publish --trip <tripId>`).

## Building polygon and decoy editing into the app
The event contract and the app's `PrivacyZone` type already carry both fields, and the map and editor already display them. The work is in
`ZoneEditorSheet`:
- A decoy picker: long-press the map to set or clear `maskTo`.
- A polygon editor: draw points, or paste a GeoJSON boundary.
- Validation before `PrivacyZoneStore.push()`: 3 or more points, the decoy inside the ring (`ZoneFilter.pointInZone`), and an unchanged id.

# Golden fixtures — provenance

- `legacy-*.json` are **byte-identical copies** of `services/shared/fixtures/*.json`
  (the real captured v0.1.0 app wire payloads that the produce λ must accept
  forever, per PRD §3.2 back-compat and CLAUDE.md invariants). Copied
  2026-07-02 for WB-8; the Flink build never references files outside `flink/`
  at runtime. If the source fixtures ever change (they should not), re-copy and
  note it here.
- `canonical-location.json` and `canonical-location-legacy-meta.json` are
  synthesized by hand for WB-8: they are what the produce λ emits onto
  `wos.events.v1` after §3.2 back-compat synthesis of `legacy-location.json` —
  one with canonical `lat`/`lon` meta keys, one with the legacy
  `latitude`/`longitude` keys passed through verbatim. Both must parse to the
  same coordinates.

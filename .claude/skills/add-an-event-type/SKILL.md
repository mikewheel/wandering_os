---
name: add-an-event-type
description: Add a new event type (capture modality) to the platform — schema, consumers, graph labels, publish whitelist, web colors, tests, and the PRD.
---
# Add an event type

`services/shared` defines the event contract, and every producer and consumer imports it. A new type touches the schema, the graph label table,
the web viewer, the iOS app and their tests, plus the publish whitelist if friends should see it. Write the failing test first at each layer.

## Read first
- services/shared/README.md: the event envelope and the list of types.
- docs/DATA_MODEL.md: the reference table of who emits and consumes each type, and whether it is published.
- docs/PRD.md §3.2: the normative definition of the envelope.
- app/README.md, "Adding a new capture type": the iOS side.

## Checklist
1. Add the type to `CANONICAL_TYPES` in services/shared/src/schema.ts and extend services/shared/test/schema.test.ts.
2. Add its graph label to `MODALITY` in services/graph-writer/src/labels.ts. To store a new property on the graph node, add it to `nodePropsFor` in the same file. Extend labels.test.ts, which must cover every branch. A type that changes other nodes instead of becoming one, like `event_edit`, `event_delete` and `trip_delete`, goes into the `NodeType` exclusion in the same file, and the graph-writer handles it before the node write.
3. Decide whether to publish it. A type in `PUBLISHED_EVENT_TYPES` (services/shared/src/strays.ts) becomes visible on every existing trip page at its next republish, and outside the trips on the homepage and to every MCP caller, so treat this as a privacy decision. A type that carries a file is published as text until `buildPublishedTrip` (services/publisher/src/core.ts) and `publishAtlasStrays` (atlas.ts) have a branch that publishes its file, as photos, voice notes and videos do.
4. If published, add it to web/src/types.ts, web/src/lib/colors.ts and web/src/lib/ownerRules.ts, and to the fixtures in web/public/fixtures. The compiler points to each missing entry once the type is in `EvType`.
5. Decide whether its text can be edited, whether it can be moved to a new time and place, and whether it can be deleted: `canEditText`, `canMove`, `canClearPlace` and `canDelete` in services/shared/src/revisions.ts. Two clients mirror the rules they use: app/BasicEventProducer/Models/EventRevisions.swift, and, for a published type, web/src/lib/ownerRules.ts, which also holds the owner's button labels. web/src/lib/ownerRules.test.ts fails until the web copy agrees.
6. If the app emits it, follow the four steps in app/README.md.
7. Update the type list in docs/PRD.md §3.2 and the table in docs/DATA_MODEL.md.
8. Run `npm test --workspaces --if-present -- --coverage`, `npm run typecheck` and `flink/gradlew -p flink test`.

## Gotchas
- Leave the legacy fixtures in services/shared/fixtures unchanged. They define the v0.1.0 wire shape, which the API accepts forever.
- Every consumer must tolerate duplicate delivery. If the type needs special handling in one, write the duplicate-delivery test before the handler.
- The Flink job counts every type except `event_edit`, `event_delete` and `trip_delete` as activity at its capture time (`EventRecord.isActivity`). A new type that describes other events or a whole trip belongs in that exception, with a test in flink/src/test/java/dev/wanderingos/flink/StayRulesTest.java.
- Deploy the server side before a client that emits the type, because the API rejects types it does not know. `workout` went this way: every consumer handled it before the app imported Apple Watch workouts.

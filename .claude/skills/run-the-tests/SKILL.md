---
name: run-the-tests
description: Run the test suites (all of them or one workspace) — TypeScript services, infra synth, web unit + Playwright, Flink, iOS — and know which need Docker or exiftool.
---
# Run the tests

## Read first
- docs/TESTING.md: what each suite covers and needs, and the coverage gates.

## Commands
```bash
npm test --workspaces --if-present -- --coverage   # every TypeScript suite, with CI's coverage thresholds
npm run typecheck                                  # CI also runs this
npm test --workspace services/<name>               # one service
npm test --workspace infra                         # CDK assertions on tags, cost rules and secrets
npm test --workspace web                           # viewer unit tests
npm run test:e2e --workspace web                   # Playwright, Chromium and WebKit (first: cd web && npx playwright install --with-deps chromium webkit)
flink/gradlew -p flink test                        # Flink job (Java 17)
xcodebuild test -project app/BasicEventProducer.xcodeproj -scheme BasicEventProducer \
  -destination 'platform=iOS Simulator,id=<simulator-id>' CODE_SIGNING_ALLOWED=NO   # iOS app (Mac with Xcode)
```
`xcrun simctl list devices available` prints simulator ids. An id names one simulator, while a name such as "iPhone 17 Pro" can match several runtimes or none.

## Gotchas
- Tests that need a missing tool are skipped, so a passing run may not have covered everything. Check the skipped count.
- Docker runs the Neo4j and Redpanda tests in services/shared, graph-writer, mcp, publisher and responder, and the DynamoDB Local tests in services/api, live-publisher, mcp and shared. To use your own Neo4j for graph-writer, mcp, publisher and responder, set `WOS_GRAPH_URI`, `WOS_GRAPH_USER` and `WOS_GRAPH_PASSWORD`.
- `exiftool` (`brew install exiftool`) runs the metadata tests for photos, voice notes and videos in services/publisher, and for photos in tools.
- Coverage thresholds apply only with `--coverage`. Seven files need every branch covered: shared/envelope.ts, mcp/scrub.ts, scrub.ts and media.ts in publisher, and chains.ts, runs.ts and labels.ts in graph-writer.
- The first Docker run downloads images and can take several minutes.
- Playwright serves the viewer build on port 4173 and reuses a server already listening there. Set `WOS_E2E_PORT` to run the suite from two checkouts at once.

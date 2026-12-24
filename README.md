# Wandering OS

Wandering OS is a personal travel log. An iPhone app records a trip as it happens: where you are, photos, voice memos and notes. Friends can follow along on a web page with a map and timeline, or connect an AI assistant and ask questions about the trip. Mentioning `@bot` in a note gets a reply from Claude in the app's inbox.

Captures made offline stay on the phone until you send them. Every event is kept permanently, and places marked as private never appear on the public pages.

- Trip pages: <https://travel.michaelwheeler.ai>
- For AI assistants (MCP): `https://travel.michaelwheeler.ai/mcp`, with [example questions](services/mcp/README.md)

![Architecture: the iPhone app sends events through an API and Kafka to the archive, the graph, the published pages and the bot](docs/diagrams/architecture.svg)

## Repository layout

| Folder | Contents | Starts at |
|---|---|---|
| [app/](app/README.md) | iPhone capture app (SwiftUI) | `BasicEventProducerApp.swift` |
| [services/](services/README.md) | API, Kafka consumers and MCP server (TypeScript on Lambda) | one handler per service |
| [web/](web/README.md) | Trip viewer and atlas homepage (React, MapLibre) | `src/main.tsx` |
| [flink/](flink/README.md) | Stream job that detects stays and live stats (Java) | `StreamIntelligenceJob.java` |
| [infra/](infra/README.md) | AWS resources (CDK) | `bin/wos.ts` |
| [bootstrap/](bootstrap/README.md) | First-deploy and recovery scripts | `just bootstrap-preflight` |
| [tools/](tools/README.md) | Command-line tools: replay, photo import, tokens, publishing | `just --list` |
| [docs/](docs/README.md) | Setup guide, data model, operations, product spec | [GETTING_STARTED.md](docs/GETTING_STARTED.md) |
| [.github/workflows/](.github/workflows/README.md) | Tests and deploys | |
| [.claude/skills/](.claude/skills/README.md) | Step-by-step runbooks for coding agents and people | |

Open tasks are in [TODO.md](TODO.md).

## Setup

### Work on the code

Install Node 26 (24.15 or later also works; 25 is not supported), Java 17, Docker and [just](https://just.systems). `brew install exiftool` enables the photo-metadata tests.

```bash
npm ci                                      # run again after every pull
npm test --workspaces --if-present          # TypeScript; needs Docker
(cd web && npm test)                        # trip viewer
flink/gradlew -p flink test                 # stream job
(cd web && npm run dev)                     # viewer on sample trips, no backend needed
```

To try the app without a backend, run `python3 tools/mock_server.py` and enter its address in the app's Settings.

### Run it for real

[GETTING_STARTED.md](docs/GETTING_STARTED.md) has each step in full.

1. **Accounts.**
   - AWS account, created by the `cloud-account-foundry` repo, with a local AWS profile named `wandering_os`
   - Confluent Cloud: a **Basic** cluster in AWS us-east-1. Other cluster types charge by the hour even when idle.
   - Neo4j AuraDB instance
   - Anthropic organization with a spend-capped workspace and a service account for the bot, which signs in as its AWS role
2. **Deploy.** Each command prints the next one.

   ```bash
   just bootstrap-preflight            # checks tools and credentials
   just bootstrap-deploy-core          # storage and the GitHub deploy role
   just bootstrap-ci-vars              # settings for GitHub Actions
   just bootstrap-flink-jar            # builds and uploads the stream job
   just bootstrap-deploy-backend --confluent-bootstrap <server:9092>
   just bootstrap-ci-vars              # again, for the new stacks
   just bootstrap-secrets              # Confluent and AuraDB credentials
   just bootstrap-responder-token      # lets the bot post replies
   gh workflow run web-deploy.yml --ref main
   ```

   The bot's Anthropic sign-in is set up in the Claude Console once the stacks exist ([GETTING_STARTED §4.8](docs/GETTING_STARTED.md#48-connect-the-responder-to-anthropic)).

3. **Get a token.** `just mint-token --role owner --label <name>` prints it once. Save it in a password manager.
4. **Check the pipeline.** `just bootstrap-smoke` sends a test event all the way through.
5. **Install the app.** Plug in the iPhone and run `just flash`. In Settings, enter the token and the addresses from [GETTING_STARTED §7](docs/GETTING_STARTED.md). With a free Apple ID the app stops opening after 7 days; run `just flash` again.

### Everyday commands

| Task | Command |
|---|---|
| Ship a backend change merged to `main` | `gh workflow run backend-deploy.yml --ref main` |
| Ship a viewer change | `gh workflow run web-deploy.yml --ref main` |
| Detect stays during a trip (about $5.30 a day) | `just live-up`, then `just live-down` |
| Publish the final version of a trip | `just publish --trip <id>` |
| Import a folder of old photos as a trip | `just import-photos <folder> --name "Iceland · Sep 2019"` |
| Rebuild the graph from the archive | [GETTING_STARTED §18.4](docs/GETTING_STARTED.md) |
| Follow one event through every stage's logs | `just trace <eventId>` |
| See spending | `just cost-report` |

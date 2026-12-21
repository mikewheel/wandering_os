# Documentation

| Read this | For |
|---|---|
| [GETTING_STARTED.md](GETTING_STARTED.md) | Setting up from an empty AWS account, the first trip, and day-to-day operation |
| [DATA_MODEL.md](DATA_MODEL.md) | What an event is and how it is stored in S3, the graph and the published pages |
| [DELIVERY.md](DELIVERY.md) | How code is tested and deployed |
| [OBSERVABILITY.md](OBSERVABILITY.md) | Logs, alarms and where to look when something breaks |
| [SECURITY_IAM.md](SECURITY_IAM.md) | Tokens, roles, secrets and privacy controls |
| [TESTING.md](TESTING.md) | Every test suite and what it needs to run |
| [queries.md](queries.md) | Example graph queries |
| [diagrams/](diagrams/README.md) | All architecture diagrams and how to edit them |
| [PRD.md](PRD.md) | The product spec. Code comments cite its section numbers. |

Runbooks for single tasks, such as publishing a trip or rotating a token, are in [.claude/skills/](../.claude/skills/README.md). They are written for coding agents and work as checklists for people too.

## Designs and records

| Document | Contents |
|---|---|
| [BACKFILL_PLAN.md](BACKFILL_PLAN.md) | Adding past places from memory and the photo library |
| [AUTH_IDP_PLAN.md](AUTH_IDP_PLAN.md) | Replacing bearer tokens with an identity provider |
| [CI_OIDC_NATIVE_MIGRATION.md](CI_OIDC_NATIVE_MIGRATION.md) | Moving the GitHub sign-in provider to a native CloudFormation resource |
| [APPLE_FOUNDATION_MODELS_PROVIDERS.md](APPLE_FOUNDATION_MODELS_PROVIDERS.md) | Running the in-app LLM on other model providers |
| [PUBLISH_TRIGGER_PLAN.md](PUBLISH_TRIGGER_PLAN.md) | Design of publishing from the phone |
| [UNPUBLISH_PLAN.md](UNPUBLISH_PLAN.md) | Design of hiding a published trip |
| [MAJOR_UPGRADES_PLAN.md](MAJOR_UPGRADES_PLAN.md) | What moving TypeScript, the Anthropic SDK, Node, MapLibre and Flink to their next major versions takes |
| [runbooks/confluent-cluster-migration.md](runbooks/confluent-cluster-migration.md) | Moving the event bus from a Standard cluster on GCP to a Basic one on AWS |
| [JULY4-E2E-REPORT.md](JULY4-E2E-REPORT.md) | Findings from the first end-to-end test. Code comments cite its S1–S11 labels. |

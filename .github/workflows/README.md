# GitHub Actions workflows

Nine workflows. Four run tests automatically. Five change production and change it only when dispatched by hand, so merging a pull request deploys nothing.

![CI on pull requests and main, and the manual deploy workflows](../../docs/diagrams/delivery-ci.svg)

## Tests

| Workflow | Runs on | Does |
| --- | --- | --- |
| [app-ci.yml](app-ci.yml) | Pull requests touching `app/` | Builds the iOS app and runs its unit tests in a simulator. macOS runners cost ten times the Linux rate, so it skips pushes to `main`. |
| [backend-ci.yml](backend-ci.yml) | Pull requests and pushes to `main` touching `services/`, `infra/`, `tools/`, `bootstrap/`, the `justfile`, `web/src/securityHeaders.ts` (which the CDK app imports), the root `package.json`, `package-lock.json` or `tsconfig.base.json` | Type check, tests of every npm workspace with coverage thresholds, `cdk synth` |
| [flink-ci.yml](flink-ci.yml) | Pull requests and pushes to `main` touching `flink/` | `./gradlew test shadowJar` on Java 17: the tests and the JAR that `flink-deploy.yml` ships |
| [web-ci.yml](web-ci.yml) | Pull requests and pushes to `main` touching `web/`, `services/api/src/multipart.ts` (with which the browser tests read what the page sends), the root `package.json`, `package-lock.json` or `tsconfig.base.json` | Unit tests and build; Playwright tests against the fixture trips; the voice note and video tests again in WebKit on macOS |

All four can also be dispatched by hand.

## Deploys

| Workflow | Does |
| --- | --- |
| [backend-deploy.yml](backend-deploy.yml) | Reads the Kafka address from SSM, runs `cdk deploy --all`, then runs the [smoke test](../../tools/src/smoke.ts) |
| [web-deploy.yml](web-deploy.yml) | Builds the viewer, syncs it to the site bucket and invalidates CloudFront. Leaves `trips/*` and `atlas/*`, which the publishers own, and the scripts and styles of earlier builds. |
| [flink-deploy.yml](flink-deploy.yml) | Builds the JAR, uploads it and updates the Flink application. Fails if the application is running; run `just live-down` first. |
| [confluent-deploy.yml](confluent-deploy.yml) | Plans [infra/confluent](../../infra/confluent/README.md)'s Terraform, signed in to Confluent as the project's identity pool, and applies it when dispatched with `apply=true`. A merge that changes `infra/confluent` runs the plan alone. |
| [flink-live-smoke.yml](flink-live-smoke.yml) | Starts the Flink application, checks it for restarts, then stops it. Exits without changes if the application is already running. |

```sh
gh workflow run backend-deploy.yml --ref main
gh run watch
```

Each job runs only on `main` and only when `WOS_DEPLOY_ROLE` is set. It assumes that role through OIDC; [WosCiStack](../../infra/docs/wos-ci-stack.md) defines the role. The four `*-deploy.yml` jobs run in the GitHub environment `prod`.

## Variables and secrets

`just bootstrap-ci-vars` sets every variable from stack outputs.

| Name | Kind | Used by |
| --- | --- | --- |
| `WOS_DEPLOY_ROLE` | variable | all five deploy workflows |
| `WOS_API_URL`, `WOS_MCP_URL`, `WOS_LEDGER_TABLE`, `WOS_ARCHIVE_BUCKET` | variable | `backend-deploy.yml` smoke test |
| `WOS_WEB_BUCKET`, `WOS_WEB_DISTRIBUTION` | variable | `web-deploy.yml` |
| `WOS_ARTIFACTS_BUCKET` | variable | `flink-deploy.yml` |
| `WOS_OWNER_TOKEN` | secret, set by hand | `backend-deploy.yml` smoke test |
| `CONFLUENT_ENVIRONMENT_ID`, `CONFLUENT_IDENTITY_POOL_ID` | variable, set by cloud-account-foundry | `confluent-deploy.yml` |

If `WOS_API_URL`, `WOS_LEDGER_TABLE`, `WOS_ARCHIVE_BUCKET` or `WOS_OWNER_TOKEN` is missing, the smoke test prints `SMOKE SKIPPED` and the job still passes.

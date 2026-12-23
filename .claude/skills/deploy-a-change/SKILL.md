---
name: deploy-a-change
description: Deploy or ship a code change to production, redeploy a stack, or roll back a bad deploy — merge for CI, then a manual workflow_dispatch deploy (never hand-run cdk deploy).
---
# Deploy a change

Shipping takes two steps: merge a pull request to `main`, where the `*-ci.yml` workflows test it, then dispatch the matching `*-deploy.yml`
workflow. Merging deploys nothing. The deploy workflows sign in to AWS as the `wos-github-deploy` role through GitHub OIDC.

## Read first
- docs/DELIVERY.md: what each workflow does, and the rollback procedure.
- .github/workflows/: the workflows themselves are short.

## Commands
```bash
gh workflow run backend-deploy.yml --ref main   # every CDK stack, then the smoke test
gh workflow run web-deploy.yml --ref main       # the trip viewer
gh workflow run flink-deploy.yml --ref main     # the stream job JAR
gh run watch                                    # follow the run
curl https://api.travel.michaelwheeler.ai/v1/health   # `sha` is the deployed commit
```
To roll back, merge a `git revert <commit>` and dispatch the same deploy workflow. A revert that removes a whole stack, such as
WosObservabilityStack, needs that stack deleted first (docs/DELIVERY.md §5).

## Gotchas
- Deploy workflows do not run tests. Check that CI is green on `main` before dispatching.
- A dispatch from any ref other than `main` is skipped.
- Use the workflow instead of running `cdk deploy` yourself. It deploys to the right account and passes the stored Kafka address, which a plain `cdk deploy` resets to a placeholder. If CI itself is broken, use the first-deploy skill.
- CI is filtered by path: `services/`, `infra/`, `tools/`, `bootstrap/`, the `justfile`, the root `package.json`, `package-lock.json` and `tsconfig.base.json` run backend-ci; `web/` and those three root JSON files run web-ci; `flink/` runs flink-ci. `app/` runs app-ci on pull requests only. The app has no deploy workflow; install it with `just flash`.
- `flink-deploy` needs the Flink app to be stopped. It uploads the JAR and then fails if the app is running, so run `just live-down` first. The new JAR runs from the next `just live-up`.
- Reverting a Flink version upgrade needs a first start by hand: an older Flink cannot restore the snapshots a newer one wrote, and `just live-up` starts from the newest snapshot. docs/DELIVERY.md §5 has the steps.
- `web-deploy` deletes old viewer files from the bucket but keeps `trips/*` and `atlas/*`, which the publishers write, and the scripts and styles of earlier builds in `assets/*`, which pages left open across a deploy still load.
- The smoke test prints `SMOKE SKIPPED` and passes when a setting is missing. It needs the repo variables `WOS_API_URL`, `WOS_LEDGER_TABLE` and `WOS_ARCHIVE_BUCKET` and the secret `WOS_OWNER_TOKEN`. `WOS_MCP_URL` adds the MCP check.

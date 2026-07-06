---
name: deploy-a-change
description: Deploy or ship a code change to production, redeploy a stack, or roll back a bad deploy — the merge-to-main CI path (never hand-run cdk deploy).
---
# Deploy a change

After go-live, merging a PR to `main` is the only way to deploy. GitHub Actions
picks the workflow whose path filter matches the changed files, tests, then
deploys through the `wos-github-deploy` OIDC role. There is deliberately no
hand-run `cdk deploy` recipe anywhere.

## Read first
- docs/DELIVERY.md — §1 "The every-merge path" (the four-workflow table), plus the FAQ (rollback, broker-address history, why no laptop deploys).
- .github/workflows/ — backend.yml, web.yml, flink.yml, app.yml (they are short).

## Commands
- Deploy: open a PR, merge to `main`. That's it.
- Redeploy without a code change: `gh workflow run backend.yml --ref main` (also `web.yml`, `flink.yml`).
- Roll back: `git revert <commit>` merged through a PR — CI ships the previous code. No automated rollback exists.
- Verify: `curl https://api.travel.michaelwheeler.ai/v1/health` → check `sha`.

## Gotchas
- Never run `cdk deploy` by hand — it skips the account guard and drifts from CI. Break-glass repairs go through `just bootstrap-*` (see the first-deploy skill).
- Which workflow runs is path-filtered: `services/**`/`infra/**`/`tools/**`/root `package.json` → backend, `web/**` → web, `flink/**` → flink, `app/**` → build/test only (CI never deploys the app).
- The web sync uses `--delete` but excludes `trips/*` — published trip pages are written by `just publish`, not CI.
- A new Flink JAR uploads on merge but only takes effect at the next `just live-up` (or a stop/start cycle).
- The post-deploy smoke needs repo vars `WOS_API_URL`/`WOS_LEDGER_TABLE` and secret `WOS_OWNER_TOKEN` (`WOS_MCP_URL` additionally enables the MCP assertion); missing any of the three prints `SMOKE SKIPPED` and stays green — do not mistake that for a pass.

# Runbook: migrate the Kafka bus to a Basic cluster (AWS us-east-1)

**Why:** the live cluster `lkc-577vdm8` (env `env-g3rr83`) is a **Standard**
cluster on **GCP** — a flat **~$504/mo** base fee. July's invoice was $112 only
because a $399.25 `FREETRIAL400` credit absorbed most of it; that credit is
spent, so the August run-rate is **~$535/mo** for a workload whose actual data
cost was **$0.77**. The design calls for a **Basic** cluster on **AWS
us-east-1** (no base fee) — expected **~$1–8/mo**.

**Why it's safe:** the iOS app talks to `/v1/produce`, **not** Kafka, so no app
change or reflash. S3 is the system-of-record and AuraDB is untouched, so
there's nothing to lose. The cluster is nearly idle, so there's no meaningful
in-flight backlog.

**Confluent constraint:** you cannot change a cluster's tier/cloud/region in
place — you stand up a new Basic cluster and cut over.

---

## Phase 0 — Prep

- Confirm the S3 archive (`WOS_ARCHIVE_BUCKET`) is intact. Nothing here touches it.
- Record the current bootstrap for a clean rollback:
  ```bash
  aws ssm get-parameter --name /wos/kafka/bootstrap --query Parameter.Value --output text
  ```

## Phase 1 — Stand up the Basic cluster (Terraform)

Managed by [`infra/confluent/`](../../infra/confluent/). This replaces the old
"click through the console" step with a reviewable plan.

```bash
cd infra/confluent
export CONFLUENT_CLOUD_API_KEY=...      # Cloud API key, OrganizationAdmin
export CONFLUENT_CLOUD_API_SECRET=...
terraform init -backend-config=backend.hcl
terraform apply                          # creates env, Basic cluster, SA, key, 4 topics
```

Outputs you'll use next: `kafka_api_key`, `kafka_api_secret`, `bootstrap_servers`.

> Manual alternative (no Terraform): in the console create a **Basic** cluster,
> cloud **AWS**, region **us-east-1**; add topics `wos.events.v1` (6),
> `wos.derived.v1` (3), `wos.bot.jobs.v1` (3), `wos.graphed.v1` (6); create a Kafka cluster API key.

## Phase 2 — Repoint the backend

**Credentials** (runtime resolve — no redeploy):
```bash
just bootstrap-secrets
#   API key:    <- terraform output -raw kafka_api_key
#   API secret: <- terraform output -raw kafka_api_secret
# Press Return at the AuraDB and Anthropic prompts to keep their values.
```

**Bootstrap address** (baked into ESMs + producer env at deploy — needs redeploy):
```bash
terraform -chdir=infra/confluent output -raw ssm_put_command | bash
gh workflow run backend-deploy.yml --ref main
```
Flink's `bootstrap.servers` updates on the same backend deploy and takes effect
on the next `just live-up`.

## Phase 3 — Verify (before deleting anything)

- Produce one smoke event through the API and confirm the archiver lands it in
  S3 + the ledger and consumer lag drains to zero (`tools/bin/live-smoke.sh`).
- Confirm no consumer is still pointed at the old bootstrap (check a consumer
  λ's env / a fresh produce round-trips end-to-end).

## Phase 4 — Backfill (optional)

The graph in AuraDB is already intact, so this is only to prove the replay path
on the new cluster or rebuild from scratch:
```bash
just replay
```

## Phase 5 — Stop the bleeding

1. **Delete the old cluster `lkc-577vdm8`** (and its `env-g3rr83` if empty) in
   the Confluent console. This is the step that actually halts the ~$504/mo —
   Phases 1–4 don't stop the old charge, and every hour both clusters live costs
   ~$0.75.
2. Re-set the **$10 billing/usage alert** on the environment (PRD §16.4) so a
   mis-tier can never ride silently again.
3. Enable `prevent_destroy` on the cluster in `infra/confluent/main.tf`.

## Rollback

If Phase 3 fails: `just bootstrap-secrets` with the old key/secret, put the SSM
param back to the Phase 0 value, and re-run `backend-deploy.yml`. The old
cluster is still alive until Phase 5, so rollback is immediate and lossless.

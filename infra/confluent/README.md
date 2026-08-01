# Confluent Cloud — Wandering OS event bus (Terraform)

Infrastructure-as-code for the Kafka bus. This exists because the cluster was
originally created by hand in the Confluent console and got provisioned as a
**Standard** cluster on **GCP** — a flat **~$504/mo** base fee that drove the
July invoice even though actual data throughput was **$0.77**. The design
(docs/GETTING_STARTED.md §3.1, PRD §16) calls for a **Basic** cluster on **AWS
us-east-1**, which has **no base fee and scales to zero when idle**.

Codifying the cluster here makes the tier a reviewed, one-line choice
(`basic {}`) instead of a console click nobody sees — a `terraform plan` shows
exactly what will be billed before you apply.

## What this manages

| Resource | Value |
|---|---|
| `confluent_environment` | `wandering-os-prod` |
| `confluent_kafka_cluster` | **Basic**, AWS, us-east-1, single-zone |
| `confluent_service_account` + `confluent_role_binding` | `wos-app-manager`, `CloudClusterAdmin` scoped to this cluster |
| `confluent_api_key` | one Kafka key (creates topics here; runs the app) |
| `confluent_kafka_topic` ×3 | `wos.events.v1` (6), `wos.derived.v1` (3), `wos.bot.jobs.v1` (3) |

## Prerequisites

1. **Terraform ≥ 1.6** (repo tested on 1.14).
2. A Confluent **Cloud** API key with **OrganizationAdmin** (it creates
   environments, service accounts, and role bindings) — this is *not* a Kafka
   cluster key. Create one in the console (Cloud API keys) or
   `confluent api-key create --resource cloud`, then:
   ```bash
   export CONFLUENT_CLOUD_API_KEY=...
   export CONFLUENT_CLOUD_API_SECRET=...
   ```
3. Remote state (optional but recommended): copy `backend.hcl.example` to
   `backend.hcl` and fill in your cloud-account-foundry state bucket.

## Usage

```bash
terraform init -backend-config=backend.hcl   # omit the flag to use local state
terraform plan
terraform apply
```

**First apply may retry once.** Confluent RBAC/API-key propagation is eventually
consistent. A `time_sleep` covers the common case; if topic creation still 403s,
just run `terraform apply` again.

## Wiring the outputs into the running system

The cluster is only half the job — the AWS backend has to be pointed at it. Two
independent changes (see the full cutover in
[docs/runbooks/confluent-cluster-migration.md](../../docs/runbooks/confluent-cluster-migration.md)):

1. **Credentials → `WosBusStack` secret (runtime, no redeploy).** Run
   `just bootstrap-secrets` and paste the new key/secret at the hidden prompts:
   ```bash
   terraform output -raw kafka_api_key      # -> "API key:" prompt
   terraform output -raw kafka_api_secret   # -> "API secret:" prompt
   ```
   (The recipe also re-prompts for AuraDB + Anthropic — re-enter the existing
   values unchanged, or Ctrl-C after the Kafka `stored.` line.)

2. **Bootstrap address → SSM + redeploy (deploy-time).** The bootstrap host is
   baked into every consumer's event-source mapping and the producer λ env at
   deploy time, so this one needs a redeploy:
   ```bash
   terraform output -raw ssm_put_command | bash   # writes /wos/kafka/bootstrap
   gh workflow run backend-deploy.yml --ref main   # re-reads SSM into every stack
   ```
   Note `bootstrap_servers` already has the `SASL_SSL://` scheme stripped —
   that's the bare `host:9092` the app and ESMs expect.

## Notes

- **prevent_destroy** is commented out on the cluster for easy first-apply
  iteration. Enable it in `main.tf` once cutover is verified, to protect the
  live bus.
- **Least privilege (follow-up):** this uses one `CloudClusterAdmin` key for
  everything (matches the current single-secret model). The tighter split —
  Topic `READ,WRITE` prefixed `wos.`, Consumer group `READ` prefixed `wos-`
  (GETTING_STARTED §3.1) — can be modeled with `confluent_kafka_acl` later.
- **Cost:** the Basic cluster is already the PRD §16 cost-table default (no base
  price; low single-digit $/mo at this volume). This module brings reality into
  line with that entry.
- **Tags:** Confluent resources don't take the CDK FinOps tags; cost attribution
  is per-cluster. Native Stream Catalog tags are an optional follow-up.

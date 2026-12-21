# Kafka cluster (Confluent Cloud)

Terraform for the event bus: a **Basic** Confluent Cloud cluster on AWS us-east-1, its topics and the API key the services use. Basic bills for usage and has no hourly base fee.

## Resources

| Resource | Value |
|---|---|
| Environment | `wandering-os-prod` |
| Cluster | `wos-events-bus`: Basic, AWS, us-east-1, single zone |
| Service account and role | `wos-app-manager`, `CloudClusterAdmin` on this cluster only |
| API key | One key. It creates the topics here, and every producer and consumer uses it. |
| Topics | `wos.events.v1` (6 partitions), `wos.derived.v1` (3), `wos.bot.jobs.v1` (3), `wos.graphed.v1` (6) |

## Files

| File | Contents |
|---|---|
| [main.tf](main.tf) | All resources |
| [variables.tf](variables.tf) | Names, cloud and region, with defaults |
| [outputs.tf](outputs.tf) | Broker address, API key and the command that stores the address in SSM |
| [versions.tf](versions.tf), [providers.tf](providers.tf) | Provider versions, S3 state backend, credentials |
| [backend.hcl.example](backend.hcl.example) | Settings for the S3 state backend |

## Before the first run

1. Install Terraform 1.10 or later.
2. Create a Confluent **Cloud** API key with the OrganizationAdmin role, under "Cloud API keys" in the Confluent console. A key for a single Kafka cluster does not work here.

   ```bash
   export CONFLUENT_CLOUD_API_KEY=...
   export CONFLUENT_CLOUD_API_SECRET=...
   ```

3. Copy `backend.hcl.example` to `backend.hcl`. The state bucket is `wandering-os-terraform-state`, created by `cloud-account-foundry`. The state contains the Kafka API secret, so keep it in that bucket.

## Create the cluster

```bash
export AWS_PROFILE=wandering_os
terraform init -backend-config=backend.hcl
terraform plan
terraform apply
```

If creating the topics fails with a 403, run `terraform apply` again. A new Confluent key can take more than a minute to become active.

## Connect the backend to it

[GETTING_STARTED §18.3](../../docs/GETTING_STARTED.md#183-replace-the-kafka-cluster) has the full procedure. The values come from these outputs:

| Output | Used for |
|---|---|
| `kafka_api_key`, `kafka_api_secret` | The first two prompts of `just bootstrap-secrets` |
| `ssm_put_command` | Writes the broker address to `/wos/kafka/bootstrap`. A backend deploy then applies it. |

```bash
terraform output -raw kafka_api_key
terraform output -raw ssm_put_command | bash
```

Once the cluster is in use, enable `prevent_destroy` in [main.tf](main.tf).

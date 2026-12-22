# Kafka cluster (Confluent Cloud)

Terraform for the event bus: a **Basic** Confluent Cloud cluster on AWS us-east-1, its topics and the API key the services use. Basic bills for usage and has no hourly base fee.

## Resources

| Resource | Value |
|---|---|
| Environment | `wandering-os-prod`. cloud-account-foundry manages it; this Terraform takes its ID from `CONFLUENT_ENVIRONMENT_ID`. |
| Cluster | `wos-events-bus`: Basic, AWS, us-east-1, single zone |
| Service account and role | `wos-app-manager`, `CloudClusterAdmin` on this cluster only |
| API key | One key. It creates the topics here, and every producer and consumer uses it. |
| Topics | `wos.events.v1` (6 partitions), `wos.derived.v1` (3), `wos.bot.jobs.v1` (3), `wos.graphed.v1` (6) |

The cluster, the service account and the API key have `prevent_destroy`.

## Sign-in

[confluent-deploy.yml](../../.github/workflows/confluent-deploy.yml) runs this Terraform with no stored Confluent key.

- It signs in to Confluent as the project's identity pool, `CONFLUENT_IDENTITY_POOL_ID`, which cloud-account-foundry made. The pool accepts only this repo's runs on `main` in the GitHub environment `prod`, started by a push or a dispatch.
- The pool is EnvironmentAdmin of the environment and owns `wos-app-manager`.
- The topics use the Kafka API key instead, since Basic clusters don't accept OAuth ([providers.tf](providers.tf)).
- The deploy role `wos-github-deploy` reads and writes the state, in the bucket `wandering-os-terraform-state` that cloud-account-foundry made.

## Changing it

1. Change the Terraform in a pull request. Pull requests can't sign in to Confluent, so they get no plan.
2. Merge it. The push runs `confluent-deploy.yml`, which lists the planned changes in the run summary and applies nothing.
3. Apply:

   ```bash
   gh workflow run confluent-deploy.yml --ref main -f apply=true
   ```

   The run plans again and applies that plan. It stops before applying a plan that deletes or replaces anything, or that finds an object gone from Confluent or unreadable by the identity pool.

If creating topics fails with a 403, run it again. A new Confluent key can take more than a minute to become active.

## Files

| File | Contents |
|---|---|
| [main.tf](main.tf) | All resources |
| [variables.tf](variables.tf) | The environment and the sign-in, then names, cloud and region with defaults |
| [outputs.tf](outputs.tf) | Broker address, API key and the command that stores the address in SSM |
| [providers.tf](providers.tf) | The sign-in, and the provider configuration the topics use |
| [versions.tf](versions.tf) | Terraform and provider versions, S3 state backend |
| [.terraform.lock.hcl](.terraform.lock.hcl) | Provider checksums for Linux (Actions) and macOS. The workflow won't add any, so after changing a provider version run `terraform providers lock -platform=linux_amd64 -platform=darwin_arm64`. |
| [backend.hcl.example](backend.hcl.example) | Settings for the S3 state backend, for use on a laptop |

## Connect the backend to it

[GETTING_STARTED §18.3](../../docs/GETTING_STARTED.md#183-replace-the-kafka-cluster) has the full procedure. The values come from these outputs, which need only AWS access to the state:

| Output | Used for |
|---|---|
| `kafka_api_key`, `kafka_api_secret` | The first two prompts of `just bootstrap-secrets` |
| `ssm_put_command` | Writes the broker address to `/wos/kafka/bootstrap`. A backend deploy then applies it. |

```bash
cp backend.hcl.example backend.hcl
export AWS_PROFILE=wandering_os
terraform init -backend-config=backend.hcl
terraform output -raw kafka_api_key
terraform output -raw ssm_put_command | bash
```

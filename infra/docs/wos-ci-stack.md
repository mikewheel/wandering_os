# WosCiStack

Lets GitHub Actions deploy without stored AWS keys. It creates the GitHub OIDC identity provider and the role `wos-github-deploy`, which the deploy workflows assume for up to one hour. Source: [lib/ci-stack.ts](../lib/ci-stack.ts).

![Who can assume the deploy role and what it may do](../../docs/diagrams/stack-ci.svg)

[infra/README.md](../README.md#aws-account-and-ci-role) explains how the account and this stack are first created.

## Who can assume the role

The trust policy accepts GitHub tokens with audience `sts.amazonaws.com` and one of two subjects:

| Subject | Presented by |
| --- | --- |
| `repo:<githubRepo>:ref:refs/heads/main` | Jobs on `main` with no GitHub environment (`flink-live-smoke.yml`) |
| `repo:<githubRepo>:environment:prod` | Jobs with `environment: prod` (the `*-deploy.yml` workflows) |

The repository name comes from the `githubRepo` context key. It must match the name in GitHub's tokens, `owner@id/name@id`. If deploys cannot sign in, follow [GETTING_STARTED §18.7](../../docs/GETTING_STARTED.md#187-github-actions-cannot-deploy).

## Permissions

| Statement | Allows | Used for |
| --- | --- | --- |
| `AssumeCdkBootstrapRoles` | Assume `cdk-*` roles | `cdk deploy`. CloudFormation changes resources through these roles. |
| `ReadKafkaBootstrapParam` | Read `/wos/kafka/bootstrap` | Passing the broker address to `cdk deploy` |
| `ConfluentTerraformState`, `ConfluentTerraformLock` | Read and write `wandering-os/confluent/terraform.tfstate` and its `.tflock` in the state bucket | Running [infra/confluent](../confluent/README.md)'s Terraform |
| `ConfluentTerraformStateList` | List the state bucket | The same. Without it S3 answers 403 for a missing object. |
| `WebAndArtifactSync` | Read, write, delete and list objects in the site and artifact buckets | Uploading the site and the Flink JAR |
| `WebInvalidate` | Create CloudFront invalidations | Clearing the old site from the cache |
| `FlinkAppControl` | Describe, update, start and stop the Flink application | `flink-deploy.yml`, `flink-live-smoke.yml` |
| `FlinkLiveSmokeMetrics` | Read CloudWatch metrics | Detecting a crash loop in `flink-live-smoke.yml` |
| `SmokeLedgerPollAndCleanup` | Get and delete ledger items | Post-deploy smoke test |
| `SmokeArchiveCleanup` | Delete `events/*` in the archive bucket | Post-deploy smoke test |
| `SmokeGraphSecretRead` | Read the AuraDB secret (aura mode) | Post-deploy smoke test, to delete its graph node |

## Outputs

`DeployRoleArn`, stored in the `WOS_DEPLOY_ROLE` GitHub variable. Deploy jobs skip themselves while that variable is empty.

## The helper Lambda

The CDK's `OpenIdConnectProvider` construct manages the provider through a small Lambda, which appears in the template. An AWS account allows one provider per URL, so nothing else in the account can create one for GitHub. Other repos in the account sign in through this one, so it stays when the stack is deleted.

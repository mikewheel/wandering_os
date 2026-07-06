# WosCiStack — keyless GitHub Actions deploys

WosCiStack is the CloudFormation stack that lets GitHub Actions deploy Wandering OS without any long-lived AWS keys. It defines two resources: an identity provider that teaches AWS to trust GitHub's OpenID Connect (OIDC) tokens — short-lived, signed tokens that prove which repository, branch, and environment a workflow run came from — and one IAM role, `wos-github-deploy`, that only those tokens can assume. (The synthesized template also carries a small helper Lambda the CDK generates to manage the identity provider.) The stack is defined in [infra/lib/ci-stack.ts](../lib/ci-stack.ts).

## How it fits

![WosCiStack trust and grants](../../docs/diagrams/stack-ci.svg)

Diagram index, sources, and editable Lucid versions: [docs/diagrams](../../docs/diagrams/README.md)

Every production change lands the same way: a merge to `main` runs CI (the `*-ci.yml` workflows, which never touch AWS), and an operator then dispatches one of the `*-deploy.yml` workflows — since July 2026 deploys are manual `workflow_dispatch` runs, not automatic on merge. The dispatched workflow exchanges its OIDC token for one hour of `wos-github-deploy` credentials, and the CDK running under that role asks CloudFormation to update the stacks. The deploy role itself does almost none of the resource work — it assumes the CDK bootstrap roles (`cdk-*`), and CloudFormation acts through those. There is deliberately no hand-run `cdk deploy` path; first-time and break-glass deploys go through `just bootstrap-*` (see [docs/GETTING_STARTED.md](../../docs/GETTING_STARTED.md)).

This stack consumes one prop from [WosCoreStack](wos-core-stack.md) (the ledger table, to scope a smoke-test grant) and produces a single output, the deploy role ARN, that the GitHub workflows read.

## Resources

| Logical name | AWS service | What it is for |
| --- | --- | --- |
| `GithubOidc` | IAM (OIDC identity provider) | Registers `https://token.actions.githubusercontent.com` (audience `sts.amazonaws.com`) so AWS can verify GitHub's workflow tokens. |
| `DeployRole` | IAM (role) | `wos-github-deploy` — the role GitHub Actions assumes to deploy. One-hour maximum session. |

## Who can assume the role

The trust policy accepts exactly two token subjects, both scoped to the `githubRepo` config value (default `mikewheel/basic_event_producer_ios`):

- `repo:<repo>:ref:refs/heads/main` — a workflow running on the `main` branch.
- `repo:<repo>:environment:prod` — a workflow job bound to the GitHub environment named `prod`.

No other repository, branch, fork, or pull request can assume it. The July 2026 switch to manual deploys changed nothing here: a dispatched `*-deploy.yml` run on `main` presents the same subjects, and each deploy job additionally guards itself with `if: github.ref == 'refs/heads/main'`, so a dispatch against any other ref is skipped.

## What the role can do (IAM in plain English)

Four policy statements, from narrowest to loosest:

1. **Assume the CDK bootstrap roles** (`arn:aws:iam::<account>:role/cdk-*`). This is the main deploy permission: the CDK hands the actual create/update/delete work to CloudFormation, which acts through those pre-provisioned `cdk-*` roles. The deploy role never modifies infrastructure directly.
2. **Read one SSM parameter**, `/wos/kafka/bootstrap` (SSM Parameter Store is AWS's key-value configuration store). The backend deploy workflow re-reads the address of the platform's Kafka broker — the Confluent Cloud event bus every service publishes to — from its SSM home and re-passes it as CDK context on every deploy (see decisions below).
3. **Read and delete items in the ledger table only** (`dynamodb:GetItem`, `dynamodb:DeleteItem`, scoped to the table's ARN). Used by the post-deploy smoke test, which runs as this role after the CDK finishes: it posts a fixture event, polls the event's ledger row until it is marked graphed, then deletes the row.
4. **S3 object read/write/delete/list plus `cloudfront:CreateInvalidation` on resource `*`.** Used to sync the built website and the Flink jar into their buckets and to invalidate the CDN cache. This is the loosest statement in the stack; the code comment's rationale is that access is scoped in practice by bucket policy and the blog and artifacts buckets exist only in this one account.

## Inputs and outputs

**Props** ([`CiStackProps`](../lib/ci-stack.ts)): the shared `WosConfig` plus the `core` stack (for the ledger table ARN). The one config field it reads is a CDK context value from [infra/lib/config.ts](../lib/config.ts):

| Context key | Default | Used for |
| --- | --- | --- |
| `githubRepo` | `mikewheel/basic_event_producer_ios` | The repository the trust policy accepts tokens from. |

**Outputs**:

| Output | Value | Feeds GitHub Actions variable |
| --- | --- | --- |
| `DeployRoleArn` | ARN of `wos-github-deploy` | `WOS_DEPLOY_ROLE` |

[bootstrap/set-ci-vars.sh](../../bootstrap/set-ci-vars.sh) copies the output into the repository variable; [backend-deploy.yml](../../.github/workflows/backend-deploy.yml), [web-deploy.yml](../../.github/workflows/web-deploy.yml), and [flink-deploy.yml](../../.github/workflows/flink-deploy.yml) all pass it as `role-to-assume`.

## Why it is built this way

- **Why OIDC instead of stored access keys?** There is nothing to leak or rotate. GitHub signs a fresh token per workflow run; AWS checks the signature, repository, and branch, and issues credentials that expire within an hour.
- **Why two trusted subjects?** GitHub jobs bound to an environment (the deploy jobs use `environment: prod`) present `environment:prod` as the token subject instead of the branch ref. Trusting only `refs/heads/main` would lock those jobs out, so both subjects are listed ([infra/lib/ci-stack.ts](../lib/ci-stack.ts)).
- **Why can a deploy role read an SSM parameter?** CDK context is not persisted anywhere server-side. The Confluent broker address lives in SSM at `/wos/kafka/bootstrap`, and every deploy re-passes it as `-c confluentBootstrap=<value>`; before this existed, a deploy that omitted the flag silently reset the event bus to a signup placeholder. The read happens as the deploy role itself, before any `cdk-*` role is assumed.
- **Why can it delete ledger rows?** Only so the smoke test can clean up after itself. The grant is scoped to that single table. It was added on 2026-07-05 — every earlier smoke run had failed before reaching the poll step, so the missing permission was invisible until then.
- **Why is the S3/CloudFront statement on `*`?** Bucket names are CloudFormation-generated and this stack deploys before some of the buckets it will later sync exist; the code accepts the wildcard because bucket policies do the real scoping and the account contains nothing else. It is still the first candidate to tighten.

## As deployed (July 2026)

Live in AWS account 458443189947, us-east-1, as `WosCiStack`. The role is exercised on every dispatched deploy — all post-go-live production changes have deployed through it (until July 2026 that meant every merge to `main`; deploys are now manual dispatches). The stack adds nothing to the AWS bill: IAM providers and roles are free, in keeping with the account's cost posture ($1.04 actual spend for July 2026 at the time of the survey, against a $60 monthly budget owned by [WosCoreStack](wos-core-stack.md)).

## Build, test, deploy

- Tests (in-memory synthesis, no AWS credentials): `cd infra && npm test`. The synth tests assert the OIDC trust conditions and that the role's only DynamoDB grant is the ledger-scoped smoke permission ([infra/test/synth.test.ts](../test/synth.test.ts)).
- Synthesize templates: `cd infra && npm run synth`.
- The stack itself deploys like everything else: via a dispatched `backend-deploy.yml` run, or via `just bootstrap-*` for first-time setup — which is also when `bootstrap/set-ci-vars.sh` mirrors `DeployRoleArn` into `WOS_DEPLOY_ROLE`.

## Where to look next

- [infra/lib/ci-stack.ts](../lib/ci-stack.ts) — the stack definition.
- [docs/CI_OIDC_NATIVE_MIGRATION.md](../../docs/CI_OIDC_NATIVE_MIGRATION.md) — a proposal
  (July 2026, not scheduled) to replace the custom-resource identity provider with the
  native `AWS::IAM::OIDCProvider`, which would drop the CDK helper Lambda and its log group.
- [.github/workflows/backend-deploy.yml](../../.github/workflows/backend-deploy.yml) — the main consumer: broker re-read, `cdk deploy --all`, post-deploy smoke.
- [wos-core-stack.md](wos-core-stack.md) — the ledger table and artifacts bucket the role touches.
- [docs/PRD.md](../../docs/PRD.md) §13 (CI/CD design).

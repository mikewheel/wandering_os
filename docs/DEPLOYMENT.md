# Deployment runbook — from clean AWS account to draining the SF outbox

Everything below is the operator work the PRD assigns to a human (signups,
consoles, secrets). All code paths it references are already in the repo and
tested. Order matters.

## 0. Prerequisites

- AWS account with admin credentials configured locally (`aws sts get-caller-identity` works), region **us-east-1**.
- Node 22+, `npm ci` at repo root green.
- `just` (`brew install just`) — optional, every recipe is also a plain command.

## 1. Confluent Cloud (D-2 default, ~10 min)

1. Sign up at confluent.cloud (Basic cluster, AWS us-east-1 — $400/30-day credit at signup).
2. Create the topics (PRD §5.3):
   | topic | partitions |
   |---|---|
   | `wos.events.v1` | 6 |
   | `wos.derived.v1` | 3 |
   | `wos.bot.jobs.v1` | 3 |
3. Create an API key (cluster-scoped). Note the **bootstrap server** (`pkc-….us-east-1.aws.confluent.cloud:9092`), **key**, **secret**.

## 2. Neo4j AuraDB (D-3 default)

1. console.neo4j.io → new **AuraDB Professional** instance, 1 GB, **AWS us-east-1** (≈$66/mo — §16.2). Save the connection URI + password.
2. Also create an **AuraDB Free** instance — the CI/dev integration target (local tests use a Neo4j testcontainer instead; the Free instance is for CI without Docker or for `WOS_GRAPH_URI`-pointed runs).

## 3. Anthropic

console.anthropic.com → API key; set a **$10/mo workspace spend cap** (§16.6 #4).

## 4. Deploy

```bash
cd infra && npx cdk bootstrap                        # once per account/region
npx cdk deploy WosCoreStack --require-approval never
npx cdk deploy --all --require-approval never \
  -c confluentBootstrap=pkc-….us-east-1.aws.confluent.cloud:9092
```

> **First-deploy ordering**: `WosFlinkStack` fails with "unable to get the
> specified fileKey" until the Flink JAR exists — MSF validates it at
> application creation. After `WosCoreStack` lands, set the
> `WOS_ARTIFACTS_BUCKET` repo variable, dispatch the `flink` workflow once
> (uploads the shadowJar), then re-run the backend deploy.

Then fill the secrets the stacks created (placeholders until you do):

```bash
aws secretsmanager put-secret-value --secret-id <WosBusStack ConfluentSecret arn> \
  --secret-string '{"username":"<confluent api key>","password":"<confluent api secret>"}'
aws secretsmanager put-secret-value --secret-id <WosGraphStack AuraSecret arn> \
  --secret-string '{"uri":"neo4j+s://….databases.neo4j.io","username":"neo4j","password":"…"}'
# Anthropic key secret — created by WosBotStack
```

Redeploy `WosApiStack WosGraphStack WosBotStack` after updating secrets (env
vars resolve secret values at deploy time).

## 5. Tokens

```bash
just mint-token --role owner --label mike     # prints the token ONCE
just mint-token --role friend --label <name>  # one per friend
```

Hashes land in SSM `/wos/tokens`; raw tokens go in your password manager.

## 6. GitHub Actions (CI deploys)

`WosCiStack` outputs `DeployRoleArn`. In the repo settings → Variables:

- `WOS_DEPLOY_ROLE` = that ARN (deploy jobs are skipped until this exists)
- `WOS_WEB_BUCKET` / `WOS_WEB_DISTRIBUTION` = WosWebStack outputs
- `WOS_ARTIFACTS_BUCKET` = WosCoreStack output

## 7. Phone

Settings → produce endpoint `https://<api>/v1/produce`, consume
`https://<api>/v1/consume`, owner token, blog base URL
`https://<cloudfront-domain>`. **Send all** on the Outbox — the ~170 SF events
drain, the archiver + graph-writer fan out, and the trip appears in the graph
(§5.8 acceptance).

## 8. Post-deploy smoke

```bash
WOS_API_URL=https://<api> WOS_OWNER_TOKEN=<token> npm run smoke --workspace tools
```

POSTs a fixture event, polls the ledger to `graphed`, asserts via MCP, cleans up (§15).

## 9. Flink lifecycle (only while a trip is live)

```bash
just live-up      # starts wos-stream-intelligence (≈$5.30/day while running)
just live-down    # stop WITH savepoint → $0
```

## Kill-switch runbook (§16.7, verbatim order)

1. `just live-down`
2. live-publisher debounce 45 s → 5 min (`WOS_DEBOUNCE_SEC=300` on the λ)
3. MCP attachment links → CloudFront signed URLs (backlog, promoted when needed)
4. Rate-limit friend tokens (`WOS_RATE_LIMIT_PER_HOUR` on the MCP λ)
5. Pause the Aura instance — published pages keep serving (data.json is static)
6. Nuclear: CloudFront behavior swap to a static "back soon" page

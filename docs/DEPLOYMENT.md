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

Then fill the secrets the stacks created (placeholders until you do). Each
`--secret-id` is read straight from its stack's CloudFormation output, so
there's nothing to copy-paste — fill in the secret **values** only:

```bash
aws secretsmanager put-secret-value \
  --secret-id "$(aws cloudformation describe-stacks --stack-name WosBusStack \
    --query "Stacks[0].Outputs[?OutputKey=='KafkaSecretArn'].OutputValue" --output text)" \
  --secret-string '{"username":"<confluent api key>","password":"<confluent api secret>"}'

aws secretsmanager put-secret-value \
  --secret-id "$(aws cloudformation describe-stacks --stack-name WosGraphStack \
    --query "Stacks[0].Outputs[?OutputKey=='GraphSecretArn'].OutputValue" --output text)" \
  --secret-string '{"uri":"neo4j+s://….databases.neo4j.io","username":"neo4j","password":"…"}'

# Anthropic key (WosBotStack) — stored as the raw key, not JSON
aws secretsmanager put-secret-value \
  --secret-id "$(aws cloudformation describe-stacks --stack-name WosBotStack \
    --query "Stacks[0].Outputs[?OutputKey=='AnthropicSecretArn'].OutputValue" --output text)" \
  --secret-string '<anthropic api key>'
```

Redeploy `WosApiStack WosGraphStack WosBotStack` after updating secrets (env
vars resolve secret values at deploy time).

### 4.1 Custom domain — one manual DNS step

`WosDnsStack` deploys the delegated hosted zone for
`travel.michaelwheeler.ai` into this account; the parent zone
(`michaelwheeler.ai`) lives in the **management account** (166047286217). The
stack's `NameServers` output lists four name servers — the one manual step:

1. In the management account's `michaelwheeler.ai` hosted zone, add an **NS
   record named `travel`** pointing at those four servers.
2. Flip `"domainReady": true` in `infra/cdk.json` (via PR) and let the deploy
   run. That adds the ACM cert (`travel` + `api.travel`, DNS-validated — gated
   on the flag because validation can't complete before the delegation is
   live), the CloudFront alias, and the API custom domain.

The result: blog at `https://travel.michaelwheeler.ai`, API at
`https://api.travel.michaelwheeler.ai`, MCP at
`https://travel.michaelwheeler.ai/mcp`. Until then the raw URLs work —
CloudFront `https://d2na1bvnmer5k1.cloudfront.net/`, execute-api
`https://0gvffzr8i6.execute-api.us-east-1.amazonaws.com`, and the MCP Function
URL from the WosMcpStack output.

**Cost delta (§16 invariant — new always-on resources):** Route 53 hosted
zone $0.50/mo, WAF web ACL + the `/mcp` rate rule ~$6/mo, ACM certs free —
add ~$6.50/mo to the §16.1 steady-state table (lowkey floor ~$72–85 →
~$79–92).

## 5. Tokens

Token minting moved to the day-2 runbook — it needs CLI credentials in the
account, and the owner token then fans out to the phone, the browser, the
`WOS_OWNER_TOKEN` repo secret, and the responder's own secret. Follow
[GETTING_STARTED.md](GETTING_STARTED.md) §1–2. (Short version:
`just mint-token --role owner --label mike` prints the token ONCE; hashes land
in SSM `/wos/tokens`, raw tokens go in your password manager.)

## 6. GitHub Actions (CI deploys)

Set the repo Variables from their stack outputs — these five each map to a
named CloudFormation output, so `gh` can read them directly (deploy jobs are
skipped until `WOS_DEPLOY_ROLE` exists):

```bash
cfnout() { aws cloudformation describe-stacks --stack-name "$1" \
  --query "Stacks[0].Outputs[?OutputKey=='$2'].OutputValue" --output text; }

gh variable set WOS_DEPLOY_ROLE     --body "$(cfnout WosCiStack  DeployRoleArn)"
gh variable set WOS_WEB_BUCKET      --body "$(cfnout WosWebStack BlogBucketName)"
gh variable set WOS_WEB_DISTRIBUTION --body "$(cfnout WosWebStack DistributionId)"
gh variable set WOS_API_URL         --body "$(cfnout WosApiStack ApiUrl)"
gh variable set WOS_MCP_URL         --body "$(cfnout WosMcpStack McpUrl)"
```

Two more the smoke needs — `WOS_ARTIFACTS_BUCKET` and `WOS_LEDGER_TABLE` — come
from `WosCoreStack`, but that stack does **not** expose them as named outputs
yet (only auto-keyed CDK cross-stack exports), so `cfnout` can't fetch them.
Read the physical names from the console (**CloudFormation → WosCoreStack →
Resources**, the `ArtifactsBucket…` bucket and `LedgerTable…` table) and set
them manually:

```bash
gh variable set WOS_ARTIFACTS_BUCKET --body "<artifacts bucket name>"
gh variable set WOS_LEDGER_TABLE      --body "<ledger table name>"
```

Plus one **secret**, `WOS_OWNER_TOKEN`, which arms the post-deploy smoke —
minted in [GETTING_STARTED.md](GETTING_STARTED.md) §2.

## 7. Phone

Settings-field walkthrough, the Outbox **Send all** drain of the ~170 SF
events, and the browser login live in
[GETTING_STARTED.md](GETTING_STARTED.md) §3–4.

## 8. Post-deploy smoke

```bash
WOS_API_URL="$(aws cloudformation describe-stacks --stack-name WosApiStack \
  --query "Stacks[0].Outputs[?OutputKey=='ApiUrl'].OutputValue" --output text)" \
  WOS_OWNER_TOKEN=<token> npm run smoke --workspace tools
```

POSTs a fixture event, polls the ledger to `graphed`, asserts via MCP, cleans up (§15).
(`ApiUrl` is the raw execute-api endpoint; swap in `ApiCustomDomain` once §4.1 is live.)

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

## Fresh-account limits (day 2)

A brand-new AWS account starts with a **low Lambda concurrency ceiling**, so
`mcpReservedConcurrency` is left unset (the WAF rate rule on `/mcp` is the
front-line control). Once you've requested a concurrency-limit increase
(Service Quotas → Lambda → "Concurrent executions", or it rises with usage),
set it to re-enable the flood backstop:

```bash
# infra/cdk.json context, or -c on deploy
npx cdk deploy WosMcpStack -c mcpReservedConcurrency=25
```


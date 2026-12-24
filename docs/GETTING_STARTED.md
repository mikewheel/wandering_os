# Setup and operations guide

How to take an empty AWS account to a live trip, run trips day to day, and recover when something breaks.

Each deploy step is a `just` recipe wrapping a script in [bootstrap/](../bootstrap/README.md), and each recipe prints the next one:

```bash
just bootstrap-preflight                                                       # §1
just bootstrap-deploy-core                                                     # §4.1
just bootstrap-ci-vars                                                         # §4.2
just bootstrap-flink-jar                                                       # §4.3
just bootstrap-deploy-backend --confluent-bootstrap <bootstrap-server>:9092    # §4.4
just bootstrap-ci-vars                                                         # §4.5
just bootstrap-secrets                                                         # §4.6
just bootstrap-responder-token                                                 # §5.2
just bootstrap-smoke                                                           # §9
```

These steps are manual:

- AWS credentials (§2) and vendor signups (§3)
- The DNS record (§4.7)
- The responder's sign-in to Anthropic (§4.8)
- Your owner token (§5.1)
- The phone (§6, §7)

### The live surfaces

| Surface | URL | Fallback without the custom domain |
|---|---|---|
| Blog and trip viewer | `https://travel.michaelwheeler.ai` | `https://d2na1bvnmer5k1.cloudfront.net/` |
| API | `https://api.travel.michaelwheeler.ai` | `https://0gvffzr8i6.execute-api.us-east-1.amazonaws.com` |
| MCP | `https://travel.michaelwheeler.ai/mcp` | `https://d2na1bvnmer5k1.cloudfront.net/mcp` |

A new AWS account gets new fallback hostnames. Read them from the stack outputs `WosWebStack.DistributionDomainName` and `WosApiStack.ApiUrl`.

## 1. Prerequisites

- Node 26, or 24.15 or later (25 is not supported), and `npm ci` run at the repo root
- The AWS CLI, the GitHub CLI (`gh auth login` done), `just` and `jq`
- Admin access to the AWS account (§2)
- For the phone: a Mac with Xcode 26 or later and an iPhone on iOS 26

```bash
just bootstrap-preflight
```

This checks the tools, the `gh` login, and that your AWS credentials belong to account 458443189947. It changes nothing.

## 2. CLI access to the wandering_os account

| | |
|---|---|
| Project account | 458443189947 (`wandering_os`) |
| Region | us-east-1 |
| Management account | 166047286217 |
| Created by | [cloud-account-foundry](https://github.com/mikewheel/cloud-account-foundry) |

The scripts use the AWS profile `wandering_os` unless `AWS_PROFILE` or access keys are already set in the environment. To deploy a fork into another account, export `WOS_ACCOUNT_ID`.

### Option A: assume the organization role

Add this to `~/.aws/config`. `source_profile` is your management-account profile.

```ini
[profile wandering_os]
role_arn       = arn:aws:iam::458443189947:role/OrganizationAccountAccessRole
source_profile = management
region         = us-east-1
```

```bash
AWS_PROFILE=wandering_os aws sts get-caller-identity   # expect 458443189947
```

AWS does not let a root user assume a role; the error is `Roles may not be assumed by root accounts`. If your management profile holds root keys, create an IAM user in the management account for this purpose and use it as `source_profile`:

```bash
aws iam create-user --user-name organization_access
aws iam put-user-policy --user-name organization_access \
  --policy-name assume-organization-account-access-role \
  --policy-document '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Action":"sts:AssumeRole","Resource":"arn:aws:iam::*:role/OrganizationAccountAccessRole"}]}'
aws iam create-access-key --user-name organization_access
```

### Option B: root on the project account

Without management-account credentials, reset the password of the project account's root email (`mbw+wandering_os@mbw.dev`) on the AWS sign-in page, create an IAM admin user, and store its access key as the `wandering_os` profile.

## 3. External signups

Keep the Confluent and AuraDB credentials at hand for §4.6, and the Anthropic IDs for §4.8.

### 3.1 Confluent Cloud

Terraform in [infra/confluent/](../infra/confluent/README.md) creates the cluster, its topics and an API key. cloud-account-foundry gives the repo its Confluent environment and a sign-in for GitHub Actions, and `confluent-deploy.yml` runs the Terraform with it.

To create them in the Confluent console:

1. Create a Kafka cluster with these settings:

   | Setting | Value |
   |---|---|
   | Cluster type | **Basic** |
   | Provider | **AWS** |
   | Region | **us-east-1** |

   Check the type before confirming. Basic bills for usage and costs a few dollars a month at this volume. Standard, Enterprise and Dedicated clusters bill by the hour even when idle.

2. Create the topics:

   | Topic | Partitions |
   |---|---|
   | `wos.events.v1` | 6 |
   | `wos.derived.v1` | 3 |
   | `wos.bot.jobs.v1` | 3 |
   | `wos.graphed.v1` | 6 |

3. Create an API key for the cluster with "Global access", owned by "My account". One key serves every producer and consumer.

4. Note the bootstrap server (`<bootstrap-server>:9092`, on the cluster settings page), the key and the secret.

To limit what the key can do, own it with a service account that has these ACLs:

| Resource | Prefix | Operations |
|---|---|---|
| Topic | `wos.` | READ, WRITE |
| Consumer group | `wos-` | READ |

### 3.2 Neo4j AuraDB

At [console.neo4j.io](https://console.neo4j.io), create an instance and save its connection URI, username and password.

| Tier | Cost | Limits |
|---|---|---|
| Professional, 1 GB, AWS us-east-1 | About $66 a month | |
| Free | $0 | Pauses after 72 hours without use, and is deleted after 30 days paused. Rebuild it with §18.4. |

Choose a region in the eastern US. Every event takes several queries, so a database in Europe makes a full replay take the better part of an hour.

### 3.3 Anthropic

The `@bot` responder calls Claude as a service account of your Anthropic organization. In the [Claude Console](https://platform.claude.com):

1. Create a workspace for the bot and set a $10 monthly spend limit on it.
2. Under [Service accounts](https://platform.claude.com/keys/service-accounts), create a service account with the organization role Developer. Its name may contain lowercase letters, digits and hyphens.
3. Add the service account to the bot's workspace with the role Workspace Developer. Anthropic refuses a sign-in to a workspace the account is not a member of.
4. Note the organization ID (Organization settings, or `ant auth status`), the workspace ID (`wrkspc_…`) and the service account ID (`svac_…`).

The federation rule that lets the responder act as this service account names the responder's IAM role, which exists after the deploy, so §4.8 creates it. These objects are made in the Console because the Admin API, which the `ant organization:*` commands and the Terraform provider call, refuses an individual Console account.

## 4. Deploy

The first deploy runs from your laptop. Its order follows from one dependency: AWS checks that the Flink JAR is in S3 when it creates the Flink application, the JAR is built in GitHub Actions, and GitHub Actions needs the role from WosCiStack.

### 4.1 Core and CI stacks

```bash
just bootstrap-deploy-core
```

| Creates | For |
|---|---|
| `cdk bootstrap` resources | CDK itself, once per account and region |
| WosCoreStack | S3 buckets, DynamoDB tables, the SSM token list |
| WosCiStack | The role GitHub Actions deploys with |
| WosBusStack, WosGraphStack | Dependencies of WosCiStack. They point at a placeholder Kafka broker until §4.4. |

The role trusts one GitHub repository, set by `githubRepo` in [infra/lib/config.ts](../infra/lib/config.ts). It must match the repository you deploy from; §18.7 shows how to check.

Running it again is safe: once §4.4 has stored a broker address, it deploys with that one.

### 4.2 First CI variables

```bash
just bootstrap-ci-vars
```

Copies stack outputs into GitHub Actions variables and skips stacks that do not exist yet. The first run sets `WOS_DEPLOY_ROLE`, `WOS_ARTIFACTS_BUCKET`, `WOS_LEDGER_TABLE` and `WOS_ARCHIVE_BUCKET`. The deploy workflows skip their jobs until `WOS_DEPLOY_ROLE` is set.

### 4.3 Flink JAR

```bash
just bootstrap-flink-jar
```

Dispatches `flink-deploy.yml`, which builds the JAR and uploads it to the artifacts bucket, and waits for it. Without the JAR, §4.4 fails with "unable to get the specified fileKey".

### 4.4 Full backend

```bash
just bootstrap-deploy-backend --confluent-bootstrap <bootstrap-server>:9092
```

Deploys every stack and stores the broker address in the SSM parameter `/wos/kafka/bootstrap`, where later deploys read it. On a new account the deploy waits at WosDnsStack until you add the DNS record in §4.7.

### 4.5 Remaining CI variables and the viewer

```bash
just bootstrap-ci-vars                            # adds the API, MCP and web variables
gh workflow run web-deploy.yml --ref main         # uploads the trip viewer
```

### 4.6 Fill the secrets

```bash
just bootstrap-secrets
```

Prompts for the values from §3.1 and §3.2 with hidden input and writes two secrets:

| Secret | Stack output | Format |
|---|---|---|
| Confluent API key | `WosBusStack.KafkaSecretArn` | `{"username","password"}` |
| AuraDB connection | `WosGraphStack.GraphSecretArn` | `{"uri","username","password"}` |

- Lambdas read secrets when a container starts, and the Flink job reads them when it starts. Neither needs a redeploy.
- Press Return at a prompt to keep the stored value, so the same command changes a single secret later.

### 4.7 Custom domain

WosDnsStack creates a hosted zone for `travel.michaelwheeler.ai`. The parent zone, `michaelwheeler.ai`, is in the management account, so the delegation is manual.

1. While §4.4 waits for the certificate, read the new zone's name servers:

   ```bash
   ZONE=$(aws route53 list-hosted-zones-by-name --dns-name travel.michaelwheeler.ai \
     --query 'HostedZones[0].Id' --output text)
   aws route53 get-hosted-zone --id "$ZONE" --query 'DelegationSet.NameServers' --output text
   ```

2. In the management account, add an NS record named `travel` with those four servers to the `michaelwheeler.ai` zone.
3. The certificate validates within minutes and the deploy continues.

To deploy without the domain, set `domainReady` to `false` in [infra/cdk.json](../infra/cdk.json) and use the fallback URLs.

### 4.8 Connect the responder to Anthropic

The responder signs in to Anthropic as its IAM role. AWS STS issues the role a signed JWT, and Anthropic exchanges the JWT for an access token under a federation rule that names the role's ARN. [WosBotStack](../infra/docs/wos-bot-stack.md#signing-in-to-anthropic) describes the AWS side. Repeat this section in a new AWS account, and whenever the responder's role is replaced.

1. Turn on outbound web identity federation for the AWS account, once: IAM → Account settings in the console, or `aws iam enable-outbound-web-identity-federation` (AWS CLI 2.32.0 or 1.43.0 and later). STS issues tokens about a minute later. The account settings page shows the account's issuer URL, which the CLI prints too:

   ```bash
   aws iam get-outbound-web-identity-federation-info --query IssuerIdentifier --output text
   ```

2. Read the responder's role ARN:

   ```bash
   aws cloudformation describe-stacks --stack-name WosBotStack \
     --query "Stacks[0].Outputs[?OutputKey=='ResponderRoleArn'].OutputValue" --output text
   ```

3. In the Claude Console, under [Workload identity](https://platform.claude.com/keys/workload-identity), add an issuer with the issuer URL and JWKS by discovery. Then add a federation rule:

   | Field | Value |
   |---|---|
   | Issuer | The issuer just added |
   | Subject | The role ARN from step 2, exactly, with no trailing `*` |
   | Audience | `https://api.anthropic.com` |
   | Service account | The one from §3.3 |
   | Workspace | The bot's workspace from §3.3 |
   | Scope | `workspace:inference`, which covers the Messages and Models APIs |
   | Token lifetime | 600 seconds |

4. Put the IDs in the context of [infra/cdk.json](../infra/cdk.json). They identify the rule and what it names and grant nothing, so they are committed. Synth stops with an error that names any missing key.

   | Context key | Value |
   |---|---|
   | `anthropicFederationRuleId` | The rule's ID, `fdrl_…` |
   | `anthropicOrganizationId` | The organization ID |
   | `anthropicServiceAccountId` | The service account's ID, `svac_…` |
   | `anthropicWorkspaceId` | The workspace's ID, `wrkspc_…` |

5. If an ID changed, deploy: `just bootstrap-deploy-backend` during the first deploy, or merge the change and dispatch `backend-deploy.yml`.
6. Check the sign-in. Invoked with an empty batch, the responder confirms its sign-in and does nothing else, so the check uses none of the day's replies:

   ```bash
   FN=$(aws lambda list-functions \
     --query "Functions[?starts_with(FunctionName,'WosBotStack-ResponderFn')].FunctionName" --output text)
   aws lambda invoke --function-name "$FN" --cli-binary-format raw-in-base64-out \
     --payload '{"records":{}}' /dev/stdout
   ```

   AWS CLI v1 takes the payload without `--cli-binary-format raw-in-base64-out`. The responder's log (prefix `WosBotStack-ResponderLogs`) then has `anthropic sign-in confirmed`, or `anthropic sign-in failed` with the failing step and what to check. A container that has passed the check skips it until a job fails on the sign-in, and the first invocation after a deploy starts a new container. Anthropic answers every refused exchange with "Authentication failed" and gives the reason in the Console, under [Workload identity → History](https://platform.claude.com/keys/workload-identity?tab=history).

## 5. Tokens

The API and MCP server use bearer tokens. SSM parameter `/wos/tokens` stores their SHA-256 hashes, and each raw token is shown once, when it is created.

### 5.1 Your owner token

```bash
just mint-token --role owner --label mike
```

1. Save the token in your password manager. The phone (§7) and browser (§8) use it.
2. Store it for the smoke test in CI: `gh secret set WOS_OWNER_TOKEN`.

Friend tokens are optional because MCP and the trip pages are public: `just mint-token --role friend --label ada`. To revoke a token, find its hash with `just list-tokens` and run `just revoke-token --hash <prefix>`.

### 5.2 The responder's token

```bash
just bootstrap-responder-token
```

Creates an owner token for the `@bot` responder, stores it in the responder's secret and redeploys WosBotStack. The token is never displayed.

## 6. Flash the app to your phone

A free Apple ID is enough. Apps signed with one stop launching after 7 days, so flash shortly before a trip. A paid Apple Developer account extends this to a year.

### 6.1 One-time setup

On the Mac:

```bash
sudo xcode-select -s /Applications/Xcode.app/Contents/Developer
sudo xcodebuild -license accept
open app/BasicEventProducer.xcodeproj
```

In Xcode, select the BasicEventProducer target and open Signing & Capabilities:

1. Tick "Automatically manage signing".
2. Set Team to your Apple ID. The project names the owner's team, so anyone else has to choose their own.
3. If the bundle id `dev.mbw.BasicEventProducer` is unavailable, change it to something unique. The app uses HealthKit, so the first build
   registers the bundle id as an App ID for your team, with the Mac online and Xcode signed in to the Apple ID.

On the iPhone:

1. Connect by USB and tap "Trust This Computer".
2. Turn on Settings → Privacy & Security → Developer Mode and restart. The option appears after Xcode has seen the phone.

### 6.2 Build, install, launch

```bash
just flash            # Release
just flash Debug
```

If the script picks the wrong device, run `xcrun devicectl list devices` and `export WOS_DEVICE=<udid>`.

### 6.3 First launch

- For "Untrusted Developer", open Settings → General → VPN & Device Management, tap your Apple ID, then "Trust".
- The app asks for Location, Camera, Microphone, Photo Library, Bluetooth, Motion, Speech Recognition and Local Network access as you use each feature, and for Health access when you turn on the Apple Watch workout import in Settings.

### 6.4 Try the app without a backend

With the produce endpoint blank, captures stay on the phone as `pending` in the Outbox.

To test uploads, run the mock server on the same Wi-Fi network:

```bash
python3 tools/mock_server.py     # port 8080; saves attachments to ./received_blobs/
ipconfig getifaddr en0           # the Mac's address
```

Set the produce endpoint to `http://<address>:8080/produce` and the consume endpoint to `http://<address>:8080/consume`.

## 7. Log in on the phone

In the app's Settings tab:

| Field | Value |
|---|---|
| Produce (push) endpoint | `https://api.travel.michaelwheeler.ai/v1/produce` |
| Consume (pull) endpoint | `https://api.travel.michaelwheeler.ai/v1/consume` |
| Blog base URL | `https://travel.michaelwheeler.ai` |
| Auth → Bearer token (optional) | Your owner token (§5.1) |

Then open the Outbox and tap "Send all" to upload anything captured earlier. Events change to Sent, and appear on the trip page a minute or two later.

## 8. Log in on the browser

On the homepage or any trip page, open the gear menu (Owner mode), paste your owner token and save. The token stays in that browser's local storage and adds:

- "+ insert here" between cards, for backdated notes
- buttons under each card to edit its text, time or place, rename the trip, or delete the event
- "Re-publish" and "Unpublish" for the trip, and "Delete trip…" once it has ended
- on the homepage, a list of the hidden and held trips, each with "Re-publish", and "Delete…" for a hidden trip that has ended
- on the homepage, buttons under each stray capture, and in its map popup, to edit its text or delete it

The phone's Blog tab signs in by itself.

## 9. Post-deploy smoke

```bash
just bootstrap-smoke
```

Posts a test note, waits up to 90 seconds for it to reach the S3 archive and the graph, reads it back through MCP, sends a 16-byte file through an upload link, and cleans up. The file stays in the assets bucket. It prompts for the owner token unless `WOS_OWNER_TOKEN` is exported. `backend-deploy.yml` runs the same test after every deploy.

To remove the note from the graph as well, load the environment from §18.1 first. Public queries exclude smoke-test notes either way.

## 10. What runs automatically

| Trigger | What happens |
|---|---|
| Pull request or push to `main` | Tests run. Nothing deploys. |
| `gh workflow run backend-deploy.yml --ref main` | Every CDK stack deploys, then the smoke test runs |
| `gh workflow run web-deploy.yml --ref main` | The trip viewer is updated |
| `gh workflow run flink-deploy.yml --ref main` | The Flink application gets the new JAR. Run `just live-down` first. |
| An event arrives from the phone | It is archived to S3, written to the graph and added to the trip page |
| A capture mentions `@bot` | A reply is written to the Inbox |
| Flink (§13) | Runs only between `just live-up` and `just live-down` |

[DELIVERY.md](DELIVERY.md) covers deploys and rollback.

## 11. Privacy zones

A privacy zone hides a place, such as home or a hotel, from everything published. Location fixes inside a zone are discarded on the phone, and trip pages, MCP and `live.json` leave a gap there. A zone with a decoy point uploads its fixes once the server has had the zone for two minutes, and those surfaces show the decoy in their place.

- To create a zone, open Settings → Privacy → Privacy zones and long-press the map. Tap a zone to edit its name, kind, boundary and decoy.
- During a trip, "I'm staying here" creates a 400 m lodging zone around your current position.
- Edits upload on their own. "Sync now" retries.

After adding a zone, re-publish trips that pass through it so their pages are scrubbed again. [DATA_MODEL.md](DATA_MODEL.md) describes polygons and decoy points.

## 12. First trip end to end

1. `just live-up` (optional) to detect stays.
2. On the phone, tap "Start Trip", name it, and start location tracking with a profile.
3. Take a photo and caption it `@bot what am I looking at?`. The reply appears in the Inbox tab.
4. The trip page updates while you travel. It is at `https://travel.michaelwheeler.ai/trips/<tripId>/` and in the app's Blog tab.
5. Tap "End", with an optional summary. Location tracking stops.
6. `just live-down` if you started Flink.
7. Make the final pass over the page with "Re-publish" in Owner mode (§8), or from the laptop with the environment from §18.1:

   ```bash
   just publish --trip <tripId>
   ```

The homepage lists every published trip on one map. `just publish --atlas` rebuilds it.

## 13. Flink lifecycle

```bash
just live-up      # start from the latest snapshot
just live-down    # take a snapshot and stop
```

The Flink application detects stays, which appear on the trip page, and writes live statistics to the trip's `live.json`. It costs about $5.30 a day while running, and nothing stops it automatically. The "Live mode" switch in the app's Settings does the same from the phone.

`live-up` refuses to start without real Confluent credentials:

| Message | Fix |
|---|---|
| The Confluent secret still holds its placeholder | `just bootstrap-secrets` (§4.6) |
| The application has placeholder SASL properties | Dispatch `backend-deploy.yml`, then `flink-deploy.yml` |

## 14. Verify checklist

```bash
# The API is up. "sha" is the deployed commit.
curl https://api.travel.michaelwheeler.ai/v1/health

# The owner token works. Expect {"items":[…]}.
curl -H "Authorization: Bearer $WOS_OWNER_TOKEN" \
  "https://api.travel.michaelwheeler.ai/v1/consume?limit=1"

# The viewer loads.
open https://travel.michaelwheeler.ai

# MCP answers.
claude mcp add --transport http wandering-os https://travel.michaelwheeler.ai/mcp
claude "Where's Mike right now?"
```

Confirm the alert email subscription too. AWS sends the confirmation link to `alertEmail` on the first deploy, and cost alerts are not delivered until it is clicked.

## 15. Who can see what

| Surface | No token | Friend token | Owner token |
|---|---|---|---|
| Trip pages, `live.json` | read | read | read, insert notes, re-publish, unpublish, delete an ended trip |
| Homepage | read | read | read, plus the hidden and held trips, with re-publish and delete, and edits and deletes of strays |
| MCP (`/mcp`) | read | read | read, plus `query_graph`, links to video and audio files, the held trips, and every event outside the trips |
| `GET /v1/health` | yes | yes | yes |
| `POST /v1/produce` | 401 | 403 | yes |
| `POST /v1/uploads` | 401 | 403 | yes |
| `GET /v1/consume` | 401 | 403 | yes |
| `GET`, `PUT /v1/privacy-zones` | 401 | 403 | yes |
| `GET`, `POST /v1/live` | 401 | 403 | yes |
| `GET /v1/trips`, `GET /v1/trips/{tripId}` | 401 | 403 | yes |
| `GET /v1/events/{eventId}` | 401 | 403 | yes; the event's current text, time and place |
| `POST /v1/trips/{tripId}/publish` | 401 | 403 | yes |
| `DELETE /v1/trips/{tripId}` | 401 | 403 | yes; hides the trip and erases nothing |

Public surfaces omit device metadata and anything in a privacy zone. [SECURITY_IAM.md](SECURITY_IAM.md) has the details.

## 16. Kill switch

To cut costs or load quickly, work down this list:

| Step | Effect |
|---|---|
| `just live-down` | Stops Flink, the largest AWS cost |
| Set `WOS_DEBOUNCE_SEC=300` on the live-publisher Lambda | Regenerates trip pages every 5 minutes instead of every 45 seconds |
| Lower `WOS_RATE_LIMIT_PER_HOUR` on the MCP Lambda | Fewer MCP requests per caller |
| Pause the AuraDB instance in its console | MCP and new graph writes stop. Published pages keep working, and edits and deletes still reach them. New events reach some pages hours late, and the others after the resume and a replay. |
| Point CloudFront at a static page | Takes the site offline |

Change Lambda variables in the AWS console. The next backend deploy restores the values in the code.

While AuraDB is paused, the graph-writer tries each batch of up to 25 events for about ten minutes and then gives up on it:

- An edit, a deleted event or a deleted trip changes the published pages once every batch ahead of it in its Kafka partition has been given up. A partition holds the events of several trips. The wait takes minutes, or hours while one of these trips is being recorded.
- **Re-publish** applies an edit or a deleted event without that wait, but CloudFront can keep serving a deleted file until the wait is over. **Unpublish** takes the whole page down at once, cached files included.
- After the resume, the replay in §18.5 brings what was given up into the graph. Until that replay, MCP leaves out what was deleted and shows the old text, time and place of what was edited.
- New events reach a page that was waiting for a rebuild when the pause began, or that an edit or a deleted event changed during it. The live-publisher builds such a page from the S3 archive at growing intervals, up to six hours, each time with every event archived so far. Within six hours of the resume it compares the page with the graph and leaves it complete.
- After the resume, the next event of a trip rebuilds its page from the graph, without the events that were given up. The replay brings every page up to date, so run it soon after the resume.

## 17. Fresh-account limits

New AWS accounts have a low limit on concurrent Lambda executions, so `mcpReservedConcurrency` is unset and the WAF rate rule alone protects `/mcp`. After raising the limit in Service Quotas (Lambda, "Concurrent executions"), add `"mcpReservedConcurrency": 25` to the context in [infra/cdk.json](../infra/cdk.json), merge, and dispatch `backend-deploy.yml`.

## 18. Recovery

| Situation | Go to |
|---|---|
| A credential leaked or expired | §18.2 |
| The Kafka cluster is gone or moving | §18.3 |
| The AuraDB instance is gone or moving | §18.4 |
| The graph is missing events | §18.5 |
| A trip page is needed while the graph is down | §18.6 |
| GitHub Actions cannot deploy | §18.7 |
| The app will not launch | Flash it again (§6.2) |

Captures made while the backend is down stay in the phone's Outbox. "Send all" delivers them later, and sending an event twice is safe.

### 18.1 Environment for the recovery commands

Run this once per shell. Keep the test suites out of that shell: with `WOS_GRAPH_URI` set, integration tests write to the production graph.

```bash
export AWS_PROFILE=wandering_os AWS_REGION=us-east-1

out()    { aws cloudformation describe-stacks --stack-name "$1" \
             --query "Stacks[0].Outputs[?OutputKey=='$2'].OutputValue" --output text; }
secret() { aws secretsmanager get-secret-value --secret-id "$(out "$1" "$2")" \
             --query SecretString --output text; }

# just replay
export WOS_ARCHIVE_BUCKET=$(out WosCoreStack ArchiveBucketName)
export WOS_LEDGER_TABLE=$(out WosCoreStack LedgerTableName)
export WOS_KAFKA_BROKERS=$(aws ssm get-parameter --name /wos/kafka/bootstrap \
  --query Parameter.Value --output text)
export WOS_KAFKA_API_KEY=$(secret WosBusStack KafkaSecretArn | jq -r .username)
export WOS_KAFKA_API_SECRET=$(secret WosBusStack KafkaSecretArn | jq -r .password)

# just publish
export WOS_WEB_BUCKET=$(out WosWebStack BlogBucketName)
export WOS_ASSETS_BUCKET=$(out WosCoreStack AssetsBucketName)
export WOS_ZONES_TABLE=$(out WosCoreStack ZonesTableName)
export WOS_GRAPH_URI=$(secret WosGraphStack GraphSecretArn | jq -r .uri)
export WOS_GRAPH_USER=$(secret WosGraphStack GraphSecretArn | jq -r .username)
export WOS_GRAPH_PASSWORD=$(secret WosGraphStack GraphSecretArn | jq -r .password)
export WOS_WEB_URL=https://travel.michaelwheeler.ai
```

### 18.2 Rotate one credential

Create the new credential at the vendor, write it, then delete the old one:

```bash
# Put the value in a file so it stays out of your shell history.
aws secretsmanager put-secret-value --secret-id "$(out WosBusStack KafkaSecretArn)" \
  --secret-string file://secret.json
rm secret.json
```

§4.6 lists each secret's stack output and format. Running Lambda containers keep the old value until AWS recycles them, usually within minutes, so wait before deleting the old credential. If Flink is running, run `just live-down` and `just live-up`.

For your own token, mint a new one (§5.1), update the phone, browser and GitHub secret, then revoke the old one. For the responder, run `just bootstrap-responder-token` and revoke the older `responder` entry.

The responder's access to Anthropic is renewed every 10 minutes from its IAM role. To cut it off, archive the federation rule in the Console. Each warm responder container then spends the reply slot of one more `@bot` job, the one whose model call meets the refusal, and later jobs stop at the sign-in check without a slot. Restoring access takes a new rule and its ID in `infra/cdk.json` (§4.8).

### 18.3 Replace the Kafka cluster

1. Create the new cluster, topics and API key (§3.1), with Terraform or in the console. The type must be **Basic**, on AWS us-east-1.
2. Write the new key with `just bootstrap-secrets`. Press Return at the other prompts to keep their values.
3. Store the new broker address:

   ```bash
   aws ssm put-parameter --name /wos/kafka/bootstrap --overwrite \
     --value '<bootstrap-server>:9092'
   ```

4. Deploy. The workflow reads the address from SSM and updates the Lambdas, their Kafka triggers and the Flink application:

   ```bash
   gh workflow run backend-deploy.yml --ref main && gh run watch
   ```

   From a laptop, `just bootstrap-deploy-backend --confluent-bootstrap <bootstrap-server>:9092` replaces steps 3 and 4.

5. Delete old Flink snapshots before the next `just live-up`. They hold read positions from the old cluster.

   ```bash
   aws kinesisanalyticsv2 list-application-snapshots --application-name wos-stream-intelligence
   aws kinesisanalyticsv2 delete-application-snapshot --application-name wos-stream-intelligence \
     --snapshot-name <name> --snapshot-creation-timestamp <timestamp>
   ```

6. Check that every Kafka trigger is enabled, run `just bootstrap-smoke`, then tap "Send all" on the phone.

   ```bash
   aws lambda list-event-source-mappings \
     --query 'EventSourceMappings[].[UUID,State,LastProcessingResult]' --output table
   ```

The archive and graph already hold earlier events, so a new cluster can start empty. Until the triggers connect, `DependencyAlarm` emails an alert.

### 18.4 Replace the AuraDB instance

The S3 archive holds every event, and `just replay` rebuilds the graph from it.

1. Create the new instance (§3.2) and write its connection details to the graph secret (§18.2, output `WosGraphStack.GraphSecretArn`). The new graph is empty, so an event that arrives before the replay has finished rebuilds its page without the earlier events. Go on to the replay without a break.
2. Load the environment (§18.1) and check what will be replayed:

   ```bash
   just replay --dry-run
   ```

3. Stays come from Flink and are not archived. To regenerate them, run `just live-up` now and `just live-down` after the replay.
4. Replay everything. `--reset` is required: it clears what the ledger remembers about the old graph. Without it, the graph-writer skips events it has already processed.

   ```bash
   just replay --reset
   ```

5. In the Aura console, run `MATCH (e:Event) WHERE NOT e:Stay RETURN count(e)`. Compare the result with the dry-run count, less the edits, deletes, deleted events, replies to deleted questions and `trip_delete` events. The dry run already leaves out the other events of deleted trips. Then run `just bootstrap-smoke`.

### 18.5 Fill gaps in the graph

When the graph was unreachable for more than about ten minutes, the graph-writer gave up the events that arrived meanwhile. Replay without `--reset` to add them. Events already in the graph are skipped. The replay also rebuilds the pages of its trips and the homepage map, some of which lack the added events until then.

```bash
just replay                          # every trip
just replay --trip <tripId>          # one trip
just replay --since 2026-07-04       # by capture time
```

### 18.6 Publish without the graph

```bash
just publish --trip <tripId> --from-archive
```

### 18.7 GitHub Actions cannot deploy

`Not authorized to perform sts:AssumeRoleWithWebIdentity` means the role's trust policy does not match the repository, usually because the repository was renamed or forked. GitHub reports how it identifies the repository:

```bash
gh api repos/mikewheel/wandering_os/actions/oidc/customization/sub --jq .sub_claim_prefix
```

1. Set `githubRepo` in [infra/lib/config.ts](../infra/lib/config.ts) to that value without the leading `repo:`.
2. Run `just bootstrap-deploy-backend` from a laptop. It reuses the broker address stored in SSM and updates the role.
3. Run `just bootstrap-ci-vars`, then dispatch the workflow again.

To update the role alone, dispatch `bootstrap_downstream_cdk.yaml` in the `cloud-account-foundry` repo.

`just bootstrap-deploy-backend` also deploys the backend whenever Actions is unavailable.

# Getting started — from a clean AWS account to a live trip

One runbook, top to bottom: **credentials → external signups → deploy →
secrets → tokens → app on the phone → first trip.** Order matters; later steps
assume earlier ones.

Every AWS/GitHub incantation that used to be copy-paste now lives in a script
under [`bootstrap/`](../bootstrap), wrapped as a one-line `just` recipe (run
`just --list`, the `bootstrap-*` group). Each recipe prints the next one. The
steps a script *can't* do for you — web-console signups, the DNS record, the
owner token you keep in your password manager, flashing the app onto a physical
iPhone — are called out inline as **manual**.

> **The one-line spine.** With the account already set up (§2) and the signups
> done (§3), the deploy happy path is nine lines:
>
> ```bash
> just bootstrap-preflight                                             # §1
> just bootstrap-deploy-core                                           # §4.1
> just bootstrap-ci-vars                                               # §4.2
> just bootstrap-flink-jar                                             # §4.3
> just bootstrap-deploy-backend --confluent-bootstrap <server:9092>    # §4.4
> just bootstrap-ci-vars                                               # §4.5
> just bootstrap-secrets                                               # §4.6
> just bootstrap-responder-token                                       # §5.2
> just bootstrap-smoke                                                 # §9
> ```
>
> The sections below explain each line and the manual steps between them
> (owner token §5.1, flashing the app §6, phone/browser login §7–8).

### The live surfaces

| Surface | URL | Fallback until the DNS delegation lands (§4.7) |
|---|---|---|
| Blog / trip viewer | `https://travel.michaelwheeler.ai` | `https://d2na1bvnmer5k1.cloudfront.net/` |
| API | `https://api.travel.michaelwheeler.ai` | `https://0gvffzr8i6.execute-api.us-east-1.amazonaws.com` |
| MCP (public) | `https://travel.michaelwheeler.ai/mcp` | `https://d2na1bvnmer5k1.cloudfront.net/mcp` (the raw Lambda Function URL is origin-locked and answers 403) |

> Until the custom domain's one manual DNS step (§4.7) is done, use the
> **fallback** column everywhere a URL appears below.

---

## 1. Prerequisites

- An AWS account with admin access — the **wandering_os** project account
  (§2 wires your CLI to it), region **us-east-1**.
- **Node 22+**, and `npm ci` green at the repo root.
- **`aws`** CLI, **`gh`** CLI (authenticated — `gh auth login`), and **`just`**
  (`brew install just`). Every recipe is also a plain `bootstrap/*.sh` script,
  so `just` is a convenience, not a hard dependency.
- For the phone (§6): a **Mac with Xcode** and a **physical iPhone** — not
  needed for the deploy, only when you put the app on the device.

Confirm the toolchain — and that your credentials point at the right account —
in one read-only command:

```bash
just bootstrap-preflight
```

It checks Node/npm/just, that `aws` resolves to account **458443189947**, and
that `gh` is authenticated, then tells you what (if anything) to fix.

---

## 2. CLI access to the wandering_os account (do this first)

Everything downstream — `cdk deploy`, minting tokens, reading stack outputs —
needs credentials in the project account: **458443189947** (`wandering_os`),
region **us-east-1**, created by
[cloud-account-foundry](https://github.com/mikewheel/cloud-account-foundry)
under management account **166047286217**.

The `bootstrap/*` scripts default to **`AWS_PROFILE=wandering_os`**. Set up a
profile of that name (Option A) and every recipe just works; or export
credentials another way (Option A's raw env vars, SSO, etc.) and the scripts
respect whatever is already in your environment.

**Option A (recommended) — assume the org role from management-account
credentials.** Every child account the foundry makes trusts
`OrganizationAccountAccessRole` from the management account. The one-time
profile block in `~/.aws/config` lets the CLI/SDK assume it on demand:

```ini
[profile wandering_os]
role_arn       = arn:aws:iam::458443189947:role/OrganizationAccountAccessRole
source_profile = management   # whatever your management-account profile is named
region         = us-east-1
```

```bash
AWS_PROFILE=wandering_os aws sts get-caller-identity   # expect account 458443189947
```

Prefer not to keep a profile? Assume the role by hand and export the three
values it prints (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`,
`AWS_SESSION_TOKEN`) — the scripts honor those too:

```bash
aws sts assume-role \
  --role-arn arn:aws:iam::458443189947:role/OrganizationAccountAccessRole \
  --role-session-name mike
```

> **If your management-account profile holds root credentials, Option A fails**
> with `Roles may not be assumed by root accounts` — AWS forbids the root user
> from calling `sts:AssumeRole`, and no policy can change that. One-time fix:
> create a minimal IAM user in the management account whose only permission is
> assuming the org role, and use it as the `source_profile`:
>
> ```bash
> aws iam create-user --user-name organization_access
> aws iam put-user-policy --user-name organization_access \
>   --policy-name assume-organization-account-access-role \
>   --policy-document '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Action":"sts:AssumeRole","Resource":"arn:aws:iam::*:role/OrganizationAccountAccessRole"}]}'
> aws iam create-access-key --user-name organization_access
> # store the key under [organization_access] in ~/.aws/credentials,
> # then set source_profile = organization_access above
> ```
>
> The wildcard resource means this same user works for every child account the
> foundry creates, now and later.

**Option B — claim root on the child account.** Password-reset the account's
root email `mbw+wandering_os@mbw.dev` from the AWS sign-in page, log in as
root, create an IAM admin user + access key, and configure that as the
`wandering_os` profile. Use this only if management-account credentials aren't
at hand; Option A leaves no long-lived keys lying around.

---

## 3. External signups (manual — web consoles)

Three vendor accounts. Deploy (§4) creates the Secrets Manager secrets that
hold these values; you fill them in §4.6, so keep the keys handy.

### 3.1 Confluent Cloud (~10 min)

1. Sign up at confluent.cloud (Basic cluster, **AWS us-east-1** — $400/30-day
   credit at signup).
2. Create the topics (PRD §5.3):

   | topic | partitions |
   |---|---|
   | `wos.events.v1` | 6 |
   | `wos.derived.v1` | 3 |
   | `wos.bot.jobs.v1` | 3 |

3. Create a **Kafka (cluster) API key**. Note the **bootstrap server**
   (`pkc-….us-east-1.aws.confluent.cloud:9092` — you pass it to
   `bootstrap-deploy-backend` in §4.4), and the **key** + **secret** (they go
   into `WosBusStack`'s secret in §4.6).

   **Which account / permissions?** The console asks you to own the key with
   either *My account* or a *service account*, and a service account makes you
   pick ACLs across **Cluster / Consumer group / Topic / Transactional ID**.
   ACLs attach to the *service account*, not the key — the key just inherits
   them.
   - **Simplest (default):** own it with **My account**. A user-account key
     inherits your full cluster permissions, so there are no ACLs to set. This
     one key is shared by every stack (producer + all consumers).
   - **Least-privilege (service account):** this single key both produces and
     consumes across the whole system, so grant the service account:

     | resource type | pattern | prefixed? | operation |
     |---|---|---|---|
     | Topic | `wos.` | yes | READ, WRITE |
     | Consumer group | `wos-` | yes | READ |

     Nothing on **Cluster** (the producer is idempotent, not transactional —
     since Kafka 2.8/3.0 idempotent produce needs only topic WRITE, not the old
     cluster `IDEMPOTENT_WRITE`) and nothing on **Transactional ID** (no
     `transactional.id` in use). The `wos.` prefix covers `wos.events.v1` /
     `wos.derived.v1` / `wos.bot.jobs.v1`; the `wos-` prefix covers every
     consumer group (`wos-archiver`, `wos-graph-writer[-derived]`,
     `wos-responder`, `wos-live-publisher[-derived]`, `wos-flink`).

   **Pick Global access, not Granular.** When the wizard asks for the key's
   scope, *Granular access* ties the key to a single resource and its picker
   only takes one concrete topic — it can't express the `wos.` prefix (don't
   create a throwaway topic to get past that screen). *Global access* grants
   nothing on its own; the owning principal's ACLs/RBAC (above) are what
   authorize it. Choose Global for either account type.

### 3.2 Neo4j AuraDB

console.neo4j.io → new **AuraDB Professional** instance, 1 GB, **AWS
us-east-1** (≈$66/mo — PRD §16.2). Save the connection URI + password (they
go into `WosGraphStack`'s secret in §4.6).

CI and local integration tests run against a throwaway Neo4j testcontainer, so
no separate instance is needed for them. (To point a single test run at an
external graph instead, set `WOS_GRAPH_URI`/`_USER`/`_PASSWORD`.)

### 3.3 Anthropic

console.anthropic.com → API key; set a **$10/mo workspace spend cap** (PRD
§16.6 #4). This is the key the `@bot` responder uses (into `WosBotStack`'s
secret in §4.6).

---

## 4. Deploy

The first deploy is done locally with your admin credentials from §2. The
tricky part — which the recipes sequence for you — is that the Flink
application won't create until its JAR exists, and the JAR upload runs in CI,
which needs a deploy role that itself comes from a stack. So the order is:
**core + CI first → publish those two repo variables → build the Flink JAR →
deploy the rest.**

### 4.1 Core + CI stacks

```bash
just bootstrap-deploy-core
```

Runs `cdk bootstrap` (once per account/region) then deploys **WosCoreStack**
(the permanent S3 + DynamoDB + SSM) and **WosCiStack** (the GitHub OIDC deploy
role). WosCiStack is deployed now on purpose: its `DeployRoleArn` is the gate
on both the Flink JAR upload and every CI deploy.

### 4.2 First CI variables

```bash
just bootstrap-ci-vars
```

Reads each CloudFormation output and sets the matching **GitHub Actions repo
variable** — the "fetch the stack detail, pipe it to `gh`" step, done for every
variable at once. It's idempotent and order-tolerant: variables whose stacks
aren't deployed yet are **skipped loudly**. Right now it sets
`WOS_ARTIFACTS_BUCKET` (← `WosCoreStack.ArtifactsBucketName`),
`WOS_DEPLOY_ROLE` (← `WosCiStack.DeployRoleArn`), and `WOS_LEDGER_TABLE`;
`WOS_API_URL` / `WOS_MCP_URL` / the web vars come in §4.5.

> **⚙️ Deploy is armed but manual from here:** setting `WOS_DEPLOY_ROLE` lets
> the `*-deploy.yml` workflows assume the deploy role — they skip with a guard
> until this variable exists. A push to `main` runs **CI only**
> (`*-ci.yml`); deploys do **not** auto-run on merge. To ship, dispatch the
> deploy workflow against main (e.g. `gh workflow run backend-deploy.yml --ref
> main`), which then runs the smoke (§5.1). The local deploys below are just
> the first, bootstrapping pass.

### 4.3 Flink JAR (first upload)

```bash
just bootstrap-flink-jar
```

Dispatches the `flink-deploy` GitHub workflow (`workflow_dispatch`), which builds
the shadowJar and uploads it to the artifacts bucket. This must happen **before**
the full deploy: Managed Service for Flink validates the JAR the instant
WosFlinkStack creates the application (a missing JAR fails with "unable to get
the specified fileKey"). The recipe checks that the two repo variables from
§4.2 exist, then watches the run to completion.

> **⚙️ Re-uploads stay manual:** `flink-ci.yml` tests `flink/**` on every push
> to `main`, but the JAR is only re-built and re-uploaded when you dispatch
> `flink-deploy.yml` again — the same `just bootstrap-flink-jar` (or `gh
> workflow run flink-deploy.yml --ref main`). MSF picks up the new JAR on the
> next `just live-up`.

### 4.4 Full backend

```bash
just bootstrap-deploy-backend --confluent-bootstrap pkc-….us-east-1.aws.confluent.cloud:9092
```

Deploys the remaining stacks (`--all`) with the Confluent bootstrap server
from §3.1 wired into the self-managed-Kafka event sources. WosFlinkStack now
finds its JAR and succeeds.

### 4.5 Remaining CI variables

```bash
just bootstrap-ci-vars
```

Run it again — now the API/MCP/web stacks exist, so it fills `WOS_API_URL`,
`WOS_MCP_URL`, `WOS_WEB_BUCKET`, and `WOS_WEB_DISTRIBUTION`. (Re-setting the
core ones is a harmless no-op.)

### 4.6 Fill the secrets

```bash
just bootstrap-secrets
```

The stacks created three Secrets Manager secrets with placeholders. This recipe
reads each secret's ARN straight from its stack output, prompts you (hidden
input — nothing lands in your shell history) for the values from §3, and writes
them. That's the whole step: λ env vars carry only the secret ARNs, each
service resolves the values at cold start (`services/shared/src/secrets.ts`),
so no redeploy is needed — the same is true for any later rotation:

- **Confluent** key/secret → `WosBusStack` (`{"username","password"}`) — the
  λ consumers *and* the Flink job read this one secret; the MSF property map
  carries only its ARN (`secret.arn`), and the job resolves the values at
  startup, so there is no separate "set the MSF runtime properties" step
- **AuraDB** URI/user/password → `WosGraphStack` (`{"uri","username","password"}`)
- **Anthropic** key → `WosBotStack` (raw string, not JSON)

### 4.7 Custom domain — one manual DNS step

`WosDnsStack` deploys the delegated hosted zone for `travel.michaelwheeler.ai`
into this account; the parent zone (`michaelwheeler.ai`) lives in the
**management account** (166047286217). The stack's `NameServers` output lists
four name servers — the one **manual** step:

1. In the management account's `michaelwheeler.ai` hosted zone, add an **NS
   record named `travel`** pointing at those four servers:

   ```bash
   aws cloudformation describe-stacks --stack-name WosDnsStack \
     --query "Stacks[0].Outputs[?OutputKey=='NameServers'].OutputValue" --output text
   ```

2. `infra/cdk.json` already has `"domainReady": true`, which is what adds the
   ACM cert (`travel` + `api.travel`, DNS-validated), the CloudFront alias, and
   the API custom domain. Because DNS validation can't complete until the
   delegation above is live, **the full deploy (§4.4) will pause on
   WosDnsStack's cert until you add that NS record** — so if you're standing up
   a brand-new account, add the record as soon as WosDnsStack reports its name
   servers. (If you ever need to deploy *before* delegating, flip the flag to
   `false` via PR, deploy, delegate, then flip it back.)

The result: blog at `https://travel.michaelwheeler.ai`, API at
`https://api.travel.michaelwheeler.ai`, MCP at
`https://travel.michaelwheeler.ai/mcp`. Until then the fallback URLs from the
table at the top work.

> **Cost note:** the Route 53 hosted zone (~$0.50/mo) and WAF web ACL (~$6/mo)
> are in the PRD §16.1 always-on cost table; ACM certs are free.

---

## 5. Tokens

Auth is bearer-token; the owner token is the only write credential. Minting
appends the token's **sha256 hash** to SSM `/wos/tokens` (the shape the API and
MCP read) and prints the raw token **once**.

### 5.1 Your owner token (manual — you keep this one)

```bash
just mint-token --role owner --label mike
```

The raw token prints **exactly once** — put it in your password manager now.
It fans out to the phone (§7), the browser (§8), and one repo secret for the CI
smoke:

```bash
gh secret set WOS_OWNER_TOKEN   # paste the same raw token
```

Until that secret exists the post-deploy smoke skips loudly; after it, every
backend deploy POSTs a fixture and polls it to `graphed` (PRD §15). Friend
tokens work the same (`--role friend --label ada`) but are optional — the MCP
is public; they're the trusted tier reserved for the future comments feature.

### 5.2 The responder's own token

```bash
just bootstrap-responder-token
```

The `@bot` responder presents an owner token to `/v1/produce`. `WosBotStack`
created a secret for it (`OwnerTokenSecretArn`) with a random placeholder that
is **not** a valid token. This recipe mints a dedicated owner token
(`--label responder`, so its hash lands in `/wos/tokens`), writes the **raw**
value straight into that secret, and redeploys WosBotStack — the raw token is
never printed, because no human ever needs to hold it.

---

## 6. Flash the app to your phone

To capture anything you need the app on a physical device. This needs a **Mac
with Xcode**, a **physical iPhone** (this is an iPhone 12 Pro, iOS 26.5), and a
**free Apple ID** — no paid Developer Program required for personal testing.
One-time setup, then a one-line rebuild whenever you need a fresh install.

> **Do this close to the trip, not weeks ahead.** A free personal team's
> provisioning profile **expires after 7 days** and the app stops launching
> mid-trip until you re-flash (TODO T-03). A paid Apple Developer Program
> ($99/yr) gives 1-year profiles and removes the 3-app cap.

### 6.1 One-time setup

**Toolchain** (already done on this machine):

```bash
sudo xcode-select -s /Applications/Xcode.app/Contents/Developer
sudo xcodebuild -license accept
```

Launch Xcode once so it installs any additional components.

**Open the project** — it lives at `app/BasicEventProducer.xcodeproj`, **not**
the repo root (opening the wrong path fails with *"missing its project.pbxproj
file"*). No external deps, nothing to `pod install`:

```bash
open app/BasicEventProducer.xcodeproj
```

**Signing** — in the Project navigator: the **BasicEventProducer** project →
the **BasicEventProducer** target → **Signing & Capabilities**:

1. Tick **Automatically manage signing**.
2. **Team:** pick your Apple ID (or *Add an Account…* → sign in; a free Apple ID
   becomes a **Personal Team**).
3. The bundle id ships as `dev.mbw.BasicEventProducer`; if Xcode says it's
   unavailable, change it to anything unique (e.g. `dev.mbw.BasicEventProducer1`).

> The project ships with an **empty `DEVELOPMENT_TEAM`** so it opens without a
> signing error — you must set the team once, as above.

**Prepare the phone:**

1. Connect via USB; on the phone tap **Trust This Computer** and enter your passcode.
2. Enable **Developer Mode**: Settings → Privacy & Security → **Developer Mode**
   → on → restart. (Xcode prompts you on the very first install.)

### 6.2 Build, install, launch

With signing and the phone set up, one command from the repo root — no need to
open Xcode:

```bash
just flash            # Release
just flash Debug      # Debug
```

That runs [`tools/flash.sh`](../tools/flash.sh), which builds, installs, and
launches via `xcodebuild`/`devicectl`. If device auto-detection misfires (the
`devicectl` columns shift between Xcode versions), run
`xcrun devicectl list devices` and `export WOS_DEVICE=<udid>`. (Xcode ⌘R with
your iPhone as the run destination does the same thing.)

### 6.3 First launch: trust the cert + grant permissions

- The first launch shows *"Untrusted Developer"*: on the phone, Settings →
  General → **VPN & Device Management** → under *Developer App* tap your Apple
  ID → **Trust**, then re-launch.
- As you exercise each feature the app requests **Location, Microphone, Camera,
  Bluetooth, Motion & Fitness, Speech Recognition, and Local Network** — approve
  each (revisit later in Settings → *Event Producer*).

### 6.4 (optional) Prove the app before wiring it to the backend

You don't need the deployed backend to sanity-check the app:

- **No backend (default):** leave the **Produce endpoint** blank in Settings —
  every capture stores locally and shows in the **Outbox** as `pending`.
- **Local mock server:** a tiny stdlib server proves the push path end to end:

  ```bash
  python3 tools/mock_server.py        # listens on 0.0.0.0:8080
  ipconfig getifaddr en0              # your Mac's LAN IP, e.g. 192.168.1.42
  ```

  With the phone on the **same Wi-Fi**, set Produce
  `http://<LAN-IP>:8080/produce` and Consume `http://<LAN-IP>:8080/consume`,
  then capture something — the server prints the event JSON and saves blobs to
  disk. The first request triggers iOS's **Local Network** prompt; allow it.
  (Plain-HTTP LAN works because `Info.plist` relaxes App Transport Security for
  local dev.)

Once the app runs, point it at the **deployed** API in §7.

> **Free-provisioning limits (personal team):** apps expire after **7 days**
> (re-flash to refresh); up to **3 sideloaded apps** per device and **10
> devices** per account; some capabilities (push, associated domains) need a
> paid account — none of this app's features do. To compile-check without a
> device:
>
> ```bash
> xcodebuild -project app/BasicEventProducer.xcodeproj -scheme BasicEventProducer \
>   -sdk iphonesimulator -destination 'generic/platform=iOS Simulator' \
>   CODE_SIGNING_ALLOWED=NO build
> ```

---

## 7. Log in on the phone

App → **Settings** tab (labels as they appear on screen):

| Field | Value |
|---|---|
| **Produce (push) endpoint** | `https://api.travel.michaelwheeler.ai/v1/produce` |
| **Consume (pull) endpoint** | `https://api.travel.michaelwheeler.ai/v1/consume` |
| **Blog base URL** | `https://travel.michaelwheeler.ai` |
| **Auth → Bearer token (optional)** | your owner token (§5.1) |

Each endpoint field shows a **Ready** check once the URL parses. (Until the DNS
delegation: use the execute-api fallback for both endpoints and the CloudFront
fallback as the blog base.)

Then drain the backlog: **Outbox** tab → **Send all**. The ~170 San Francisco
events upload as multipart POSTs — expect a stream of 202s, rows flipping to
**Sent**, and large attachments waiting for Wi-Fi if that toggle is on.

> **⚙️ Automatic from here:** on the backend, the archiver and graph-writer
> consume every event off the bus and fan out — S3 archive + both graph spines
> — with no operator action. The live-publisher writes `data.json`/`live.json`
> as events land. A few minutes after the drain, the trip exists in the graph
> (PRD §5.8 acceptance).

---

## 8. Log in on the browser

Open any trip page → the gear (⚙ **Owner mode**) in the header → paste your
owner token → **Save**. It persists in that browser's localStorage, and
**"+ insert here"** affordances appear between cards — backdated notes that
splice into the timeline (PRD §9.4).

The phone's **Blog** tab needs no paste: it hands the token over as `?token=`
on first load and the viewer adopts it automatically (PRD §4.7).

---

## 9. Post-deploy smoke

```bash
just bootstrap-smoke
```

Resolves the API URL, ledger table, and MCP URL from stack outputs, prompts for
the owner token if `WOS_OWNER_TOKEN` isn't already exported, then POSTs a
fixture event, polls the ledger to `graphed`, asserts it via MCP `get_event`,
and cleans up (PRD §15). (It prefers the custom-domain API URL once §4.7 is
live, else the raw execute-api endpoint.)

> **⚙️ Automatic from here:** once the `WOS_OWNER_TOKEN` repo secret is set
> (§5.1), CI runs this exact smoke after every backend deploy — the job goes
> from `SMOKE SKIPPED` to enforcing.

---

## 10. What runs automatically now

You've done the bootstrapping by hand; steady state is mostly hands-off:

- **Push to `main`** → the `*-ci.yml` workflows run tests for the paths they
  touch. Deploys do **not** run automatically — when you're ready to ship,
  dispatch the matching `*-deploy.yml` workflow against main (e.g. `gh workflow
  run backend-deploy.yml --ref main`). No hand-run local `cdk deploy`.
- **Backend deploys** run the §9 smoke automatically (once `WOS_OWNER_TOKEN`
  exists).
- **Flink** JAR re-uploads are a manual `flink-deploy.yml` dispatch (CI on
  `main` only tests); MSF picks it up on the next `live-up`.
- **The consumers** (archiver, graph-writer, responder, live-publisher) run on
  their own off the bus — the phone draining its outbox is the only trigger.

The one thing that is **not** always-on, on purpose, is the Flink app — it's
billed only while a trip is live (§13).

---

## 11. Privacy zones (optional)

Two effects, same zone list: fixes inside a zone are **dropped at capture**
(never even queued), and published surfaces (pages, MCP, live.json) keep a
deliberate **gap** there. An empty zone list simply disables the feature —
this is fine: the primary privacy mechanism is manual trip start/stop
discipline (don't stream what you don't want published); zones are the backstop
for the places you always want blanked, like home.

If you want them:

- **Settings → Privacy → Privacy zones** → long-press the map to drop a zone,
  tap to edit name/kind/radius, swipe to delete.
- On an active trip, **"I'm staying here"** creates a lodging zone at the
  current fix — the overnight shortcut.
- **Sync now** pushes the list to the server (`PUT /v1/privacy-zones`, owner
  token) so the publishers and MCP scrub with it too.

---

## 12. First trip end to end

1. `just live-up` — starts the Flink stay-detector (~$5.30/day **while
   running**; this is the only meter that cares — see §13).
2. Phone: **Start Trip**, pick a tracking profile, walk.
3. Take a photo and caption it `@bot what am I looking at?` — the responder
   (Anthropic secret filled in §4.6, responder token in §5.2) replies into the
   phone's **Inbox** tab.
4. **End Trip** when done, then `just live-down` (stops Flink with a savepoint
   → back to $0).
5. Publish the final pass (same AWS creds; env it reads is documented at the
   top of `tools/src/publish.ts`):

   ```bash
   just publish --trip <tripId>
   ```

6. The page is live at `https://travel.michaelwheeler.ai/trips/<tripId>/`.
   The homepage (`https://travel.michaelwheeler.ai/`) shows everything
   automatically — every published trip plus untripped stray captures on one
   world map (PRD §9.7); no extra publish step. One-time backfill for data
   published before the atlas existed: `just publish --atlas`.

---

## 13. Flink lifecycle (only while a trip is live)

```bash
just live-up      # starts wos-stream-intelligence (≈$5.30/day while running)
just live-down    # stop WITH savepoint → $0
```

`live-up` restores from the latest savepoint when one exists (no topic
reprocessing); `live-down` stops with a savepoint so the next `live-up` resumes
exactly where it left off.

Before starting, `live-up` preflights the Confluent credentials and refuses to
run while placeholders remain — either placeholder SASL properties on an app
deployed before the secret-ARN change (fix: dispatch the `backend-deploy` and
`flink-deploy` workflows so the stack update and new JAR both ship), or a
bus secret still holding its deploy-time placeholder (fix: `just
bootstrap-secrets`, §4.6). Without the guard the job reaches RUNNING — and
starts billing — while unable to authenticate to Kafka.

---

## 14. Verify checklist

```bash
# API up
curl https://api.travel.michaelwheeler.ai/v1/health
# → {"ok":true,"service":"wos-api","sha":"…","time":"…"}

# Owner token works (inbox is owner-only)
curl -H "Authorization: Bearer $WOS_OWNER_TOKEN" \
  "https://api.travel.michaelwheeler.ai/v1/consume?limit=1"
# → 200 {"items":[…]}

# Viewer loads
open https://travel.michaelwheeler.ai

# MCP answers anonymously
claude mcp add --transport http wandering-os https://travel.michaelwheeler.ai/mcp
claude "Where's Mike right now?"
```

---

## 15. Who can see what

| Surface | Anyone (no token) | Friend token | Owner token |
|---|---|---|---|
| Published trip pages + live.json | read | read | read + "+ insert here" |
| MCP (`/mcp`, 8 tools + prompts) | full read toolset | same, as the trusted tier (future comments) | same |
| `POST /v1/produce` | 401 | 403 | ✓ (the only write path) |
| `GET /v1/consume` (inbox) | 401 | 403 | ✓ |
| `PUT /v1/privacy-zones` | 401 | 403 | ✓ |
| `POST /v1/trips/{tripId}/publish` | 401 | 403 | ✓ (final-pass publish / un-hide, from the Blog tab) |
| `DELETE /v1/trips/{tripId}` | 401 | 403 | ✓ (hide from web + MCP — re-publishable, nothing erased) |

Everything public is privacy-scrubbed: no device metadata, no privacy-zone
coordinates, attachment links expire after 15 minutes, and the WAF rate-limits
`/mcp` to 300 requests / 5 min / IP.

---

## 16. Kill-switch runbook (PRD §16.7, verbatim order)

1. `just live-down`
2. live-publisher debounce 45 s → 5 min (`WOS_DEBOUNCE_SEC=300` on the λ)
3. MCP attachment links → CloudFront signed URLs (backlog, promoted when needed)
4. Rate-limit friend tokens (`WOS_RATE_LIMIT_PER_HOUR` on the MCP λ)
5. Pause the Aura instance — published pages keep serving (data.json is static)
6. Nuclear: CloudFront behavior swap to a static "back soon" page

---

## 17. Fresh-account limits (day 2)

A brand-new AWS account starts with a **low Lambda concurrency ceiling**, so
`mcpReservedConcurrency` is left unset (the WAF rate rule on `/mcp` is the
front-line control). Once you've requested a concurrency-limit increase
(Service Quotas → Lambda → "Concurrent executions", or it rises with usage),
set it to re-enable the flood backstop:

```bash
# infra/cdk.json context, or -c on deploy
npx cdk deploy WosMcpStack -c mcpReservedConcurrency=25
```

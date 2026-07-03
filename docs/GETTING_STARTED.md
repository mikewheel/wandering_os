# Getting started — you have a deployed platform; now use it

[docs/DEPLOYMENT.md](DEPLOYMENT.md) ends with the stacks up and the secrets
filled. This is everything after: credentials, tokens, logging in on the phone
and the browser, draining the first outbox, and running a trip end to end.

The live surfaces:

| Surface | URL | Fallback until the DNS delegation lands |
|---|---|---|
| Blog / trip viewer | `https://travel.michaelwheeler.ai` | `https://d2na1bvnmer5k1.cloudfront.net/` |
| API | `https://api.travel.michaelwheeler.ai` | `https://0gvffzr8i6.execute-api.us-east-1.amazonaws.com` |
| MCP (public) | `https://travel.michaelwheeler.ai/mcp` | `https://uvg7ydmgfr6d2eznuxnhpa2sjy0qdihx.lambda-url.us-east-1.on.aws/` |

> The custom domain has **one pending manual step** — the NS delegation
> described in [DEPLOYMENT.md §4.1](DEPLOYMENT.md#41-custom-domain--one-manual-dns-step).
> Until it's done, use the fallback column everywhere a URL appears below.

## 1. CLI access to the wandering_os account (once)

Minting tokens (and any other operator command) needs credentials in the
project account: **458443189947** (`wandering_os`), region **us-east-1**,
created by [cloud-account-foundry](https://github.com/mikewheel/cloud-account-foundry)
under management account **166047286217**.

**Option A (recommended) — assume the org role from management-account
credentials.** Every child account made by the foundry trusts
`OrganizationAccountAccessRole` from the management account:

```bash
aws sts assume-role \
  --role-arn arn:aws:iam::458443189947:role/OrganizationAccountAccessRole \
  --role-session-name mike
```

Export the three values it prints:

```bash
export AWS_ACCESS_KEY_ID=<Credentials.AccessKeyId>
export AWS_SECRET_ACCESS_KEY=<Credentials.SecretAccessKey>
export AWS_SESSION_TOKEN=<Credentials.SessionToken>
```

Or skip the copy-paste forever with a profile block in `~/.aws/config` — the
CLI/SDK will assume the role on demand:

```ini
[profile wandering-os]
role_arn       = arn:aws:iam::458443189947:role/OrganizationAccountAccessRole
source_profile = management   # whatever your management-account profile is named
region         = us-east-1
```

```bash
AWS_PROFILE=wandering-os aws sts get-caller-identity   # expect account 458443189947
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
root, create an IAM admin user + access key, and configure that as a profile.
Use this only if management-account credentials aren't at hand; option A
leaves no long-lived keys lying around.

## 2. Mint your tokens

With those credentials active, from the repo root:

```bash
npx tsx tools/src/mint-token.ts --role owner --label mike   # or: just mint-token --role owner --label mike
```

The raw token prints **exactly once** — put it in your password manager now.
Only its sha256 hash persists (SSM `/wos/tokens`, the shape the API and MCP
read). Friend tokens work the same:

```bash
npx tsx tools/src/mint-token.ts --role friend --label ada
```

Friends don't need one to read — the MCP is public. Friend tokens are the
optional trusted tier, reserved for the future comments feature.

Two more places want an owner token:

1. **The CI smoke** — set the raw owner token as a repo **secret** (the other
   CI values are plain variables and are already set):

   ```bash
   gh secret set WOS_OWNER_TOKEN   # paste the raw token
   ```

   Until this exists the post-deploy smoke skips loudly; after it, every
   backend deploy POSTs a fixture event and polls it to `graphed` (PRD §15).

2. **The responder's own token** — WosBotStack created a Secrets Manager
   secret described *"Internal owner bearer token the responder presents to
   /v1/produce"* (stack output `OwnerTokenSecretArn`) with a random
   placeholder that is **not** a valid token. Mint a dedicated one
   (`--label responder` — its hash lands in `/wos/tokens` automatically),
   store the raw value there, and redeploy so the λ picks it up:

   ```bash
   aws secretsmanager put-secret-value \
     --secret-id <OwnerTokenSecretArn output> \
     --secret-string '<raw responder token>'
   cd infra && npx cdk deploy WosBotStack --require-approval never
   ```

   The mint script doesn't print that ARN — it's a CloudFormation stack
   output. Fetch it with:

   ```bash
   aws cloudformation describe-stacks --stack-name WosBotStack \
     --query "Stacks[0].Outputs[?OutputKey=='OwnerTokenSecretArn'].OutputValue" \
     --output text
   ```

   or in the console (wandering_os account, us-east-1):
   **CloudFormation → Stacks → WosBotStack → Outputs**, or Secrets Manager →
   the `OwnerToken…` secret with the responder description above.

## 3. Log in on the phone

App → **Settings** tab (labels as they appear on screen):

| Field | Value |
|---|---|
| **Produce (push) endpoint** | `https://api.travel.michaelwheeler.ai/v1/produce` |
| **Consume (pull) endpoint** | `https://api.travel.michaelwheeler.ai/v1/consume` |
| **Blog base URL** | `https://travel.michaelwheeler.ai` |
| **Auth → Bearer token (optional)** | your owner token |

Each endpoint field shows a **Ready** check once the URL parses. (Until the
DNS delegation: use the execute-api fallback URL for both endpoints and the
CloudFront URL as the blog base.)

Then drain the backlog: **Outbox** tab → **Send all**. The ~170 San Francisco
events upload as multipart POSTs — expect a stream of 202s, rows flipping to
**Sent**, and large attachments waiting for Wi-Fi if that toggle is on. On the
backend the archiver and graph-writer fan out; a few minutes later the trip
exists in the graph (PRD §5.8 acceptance).

## 4. Log in on the browser

Open any trip page → the gear (⚙ **Owner mode**) in the header → paste your
owner token → **Save**. It persists in that browser's localStorage, and
**“+ insert here”** affordances appear between cards — backdated notes that
splice into the timeline (PRD §9.4).

The phone's **Blog** tab needs no paste: it hands the token over as `?token=`
on first load and the viewer adopts it automatically (§4.7).

## 5. Privacy zones (optional)

Two effects, same zone list: fixes inside a zone are **dropped at capture**
(never even queued), and published surfaces (pages, MCP, live.json) keep a
deliberate **gap** there. An empty zone list simply disables the feature —
this is fine: the primary privacy mechanism is manual trip start/stop
discipline (don't stream what you don't want published); zones are the
backstop for the places you always want blanked, like home.

If you want them:

- **Settings → Privacy → Privacy zones** → long-press the map to drop a zone,
  tap to edit name/kind/radius, swipe to delete.
- On an active trip, **“I'm staying here”** creates a lodging zone at the
  current fix — the overnight shortcut.
- **Sync now** pushes the list to the server (`PUT /v1/privacy-zones`, owner
  token) so the publishers and MCP scrub with it too.

## 6. First trip end to end

1. `just live-up` — starts the Flink stay-detector (~$5.30/day **while
   running**; this is the only meter that cares).
2. Phone: **Start Trip**, pick a tracking profile, walk.
3. Take a photo and caption it `@bot what am I looking at?` — the responder
   (Anthropic secret must be filled, DEPLOYMENT.md §3) replies into the
   phone's **Inbox** tab.
4. **End Trip** when done, then `just live-down` (stops Flink with a
   savepoint → back to $0).
5. Publish the final pass (same AWS creds; env it reads is documented at the
   top of `tools/src/publish.ts`):

   ```bash
   just publish --trip <tripId>
   ```

6. The page is live at `https://travel.michaelwheeler.ai/trips/<tripId>/`.

## 7. Verify checklist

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

And in CI: once `WOS_OWNER_TOKEN` is set (§2), the backend workflow's
post-deploy smoke goes from `SMOKE SKIPPED` to enforcing.

## 8. Who can see what

| Surface | Anyone (no token) | Friend token | Owner token |
|---|---|---|---|
| Published trip pages + live.json | read | read | read + “+ insert here” |
| MCP (`/mcp`, 8 tools + prompts) | full read toolset | same, as the trusted tier (future comments) | same |
| `POST /v1/produce` | 401 | 403 | ✓ (the only write path) |
| `GET /v1/consume` (inbox) | 401 | 403 | ✓ |
| `PUT /v1/privacy-zones` | 401 | 403 | ✓ |

Everything public is privacy-scrubbed: no device metadata, no privacy-zone
coordinates, attachment links expire after 15 minutes, and the WAF rate-limits
`/mcp` to 300 requests / 5 min / IP.

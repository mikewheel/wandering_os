# CI OIDC provider: custom resource → native `AWS::IAM::OIDCProvider`

**Status: proposed, not scheduled (2026-07-06).** A follow-up to the Lambda
log-retention work ([PR #45](https://github.com/mikewheel/basic_event_producer_ios/pull/45)).
Not urgent — the custom resource works correctly today. This document exists so a
coding agent can execute the migration later **without bricking CI's own ability
to deploy**, which is the one real risk here.

Read [§ The two hard constraints](#the-two-hard-constraints) and
[§ Risks and how each is neutralized](#risks-and-how-each-is-neutralized) before
touching anything. The ordering in this plan is not stylistic — it is what keeps
the trust anchor intact throughout.

## TL;DR

`iam.OpenIdConnectProvider` (what [`ci-stack.ts`](../../infra/lib/ci-stack.ts) uses
today) is a **custom resource**: a CloudFormation custom resource backed by a
Lambda that calls `iam:CreateOpenIDConnectProvider`. `iam.OidcProviderNative`
synthesizes to a plain **`AWS::IAM::OIDCProvider`** with no Lambda at all.

The payoff is the removal of that Lambda, its execution role, and its log group —
which is the **one** Lambda in the whole app that needed the special
`LoggingConfig` property override added in PR #45. Going native lets us delete
that override and the `OidcProviderLogs` group, so this is a net simplification,
not a lateral move.

The cost is that the resource being migrated is the **trust anchor for the very
IAM role CI assumes to deploy**. A botched migration can leave CI unable to
deploy the fix (chicken-and-egg). Everything below is arranged so the *physical*
provider and the role's trust are never disturbed — only which CDK construct
*manages* the provider changes.

## Current state (2026-07-06)

In code — [`infra/lib/ci-stack.ts`](../../infra/lib/ci-stack.ts):

- `new iam.OpenIdConnectProvider(this, 'GithubOidc', { url, clientIds })` — the
  custom resource.
- `DeployRole.assumedBy = new iam.WebIdentityPrincipal(provider.openIdConnectProviderArn, {...})`
  — the role's trust references the provider construct's ARN via `Fn::GetAtt`.
- A `LoggingConfig` property override on the custom-resource handler (added in
  PR #45) plus an `OidcProviderLogs` log group — these exist **only** because the
  handler is a Lambda. They disappear when we go native.

In the live account (`458443189947`) — verified via
`aws iam get-open-id-connect-provider` on 2026-07-06:

| Field | Value |
| --- | --- |
| Arn | `arn:aws:iam::458443189947:oidc-provider/token.actions.githubusercontent.com` |
| `ClientIDList` | `["sts.amazonaws.com"]` |
| `ThumbprintList` | `["22ff89586561fc2d52f77491e9f1eff1b80be33e"]` |
| CreateDate | `2026-07-03T13:53:34Z` |

`iam.OidcProviderNative` is present in the pinned `aws-cdk-lib@2.261.0` (checked:
`typeof require('aws-cdk-lib/aws-iam').OidcProviderNative === 'function'`).

**Re-verify these before starting** — GitHub has rotated its OIDC thumbprint in
the past, and the import will drift if the template value doesn't match the live
resource:

```bash
AWS_PROFILE=wandering_os aws iam get-open-id-connect-provider \
  --open-id-connect-provider-arn \
  arn:aws:iam::458443189947:oidc-provider/token.actions.githubusercontent.com
```

## The two hard constraints

1. **IAM OIDC providers are account-unique by URL.** You cannot have two
   providers for `token.actions.githubusercontent.com` in one account. A plain
   construct swap changes the resource *type* (`Custom::AWSCDKOpenIdConnectProvider`
   → `AWS::IAM::OIDCProvider`), which CloudFormation treats as **delete-old +
   create-new**. The create collides with the still-existing provider and fails
   with `EntityAlreadyExists`. CDK's own `OidcProviderNative` docstring says it
   outright: *"migrating between the two constructs is not reasonably feasible …
   it requires a manual step (`cdk import`) since the resource type is changing."*

2. **A `cdk import` changeset may contain only `Import` actions.** You cannot mix
   a delete or a modify into the same run. This is what forces the
   **retain → orphan → import** ordering: the removal of the custom resource (a
   delete) and the adoption of the native resource (an import) must be separate
   deploys.

Together these mean the migration is a **sequence of four small PRs**, not one.

## Sequence

Each step below lists: what to change, how to deploy it, how to verify, and how
to roll back. Do not collapse steps A and B into one deploy unless you are
confident — the split exists so each risky change is verified in isolation.

### PR A — decouple the role, then retain the provider (normal CI deploy)

Two changes to [`ci-stack.ts`](../../infra/lib/ci-stack.ts), both to the provider
and role, nothing else:

1. **Point the role's trust at a deterministic ARN** instead of the construct's
   `Fn::GetAtt`. The resolved policy value is byte-identical; this only removes
   the CloudFormation dependency edge so the role stops caring which construct
   creates the provider.

   ```ts
   // IAM is a global service — the ARN carries no region.
   const oidcArn = this.formatArn({
     service: 'iam',
     region: '',
     resource: 'oidc-provider',
     resourceName: 'token.actions.githubusercontent.com',
   })

   // was: new iam.WebIdentityPrincipal(provider.openIdConnectProviderArn, {...})
   assumedBy: new iam.WebIdentityPrincipal(oidcArn, {
     StringEquals: { /* unchanged: aud + sub conditions */ },
   }),
   ```

   The `GithubOidc` construct is still created (still deployed) — it is simply no
   longer *referenced* by the role. Drop the `const provider =` binding if it
   trips the unused-var lint; the PR #45 log override locates the handler via
   `this.node.findChild(...)`, not the variable, so nothing else needs it.

2. **Add `removalPolicy: RemovalPolicy.RETAIN`** to the `OpenIdConnectProvider`.
   Verified in the pinned CDK: the L2 forwards `removalPolicy` straight to its
   `CustomResource`, so this synthesizes `DeletionPolicy: Retain` on the
   `AWS::CloudFormation::CustomResource`. With Retain, CloudFormation never sends
   the Delete request to the handler Lambda, so the underlying IAM provider is
   **not** deleted when the construct is later removed.

**Deploy:** normal path — merge to `main`, let CI deploy.

**Verify (all must hold before PR B):**
- The synthesized `WosCiStack` template shows `DeletionPolicy: "Retain"` on the
  `Custom::AWSCDKOpenIdConnectProvider…` resource. Check this in the template, not
  from memory: `npx cdk synth WosCiStack | grep -A2 -i customresource`.
- The role's `AssumeRolePolicyDocument.Statement[].Principal.Federated` still
  resolves to the same ARN (now a literal/`Fn::Join`, previously a `Fn::GetAtt`).
- A real CI job can still assume `wos-github-deploy` (i.e. the next deploy
  succeeds). This is the actual proof the trust survived the decoupling.

**Rollback:** trivial `git revert`. Nothing physical changed.

### PR B — orphan the provider (normal CI deploy)

Delete, from [`ci-stack.ts`](../../infra/lib/ci-stack.ts):

- the `OpenIdConnectProvider` construct, **and**
- the PR #45 additions that exist only to serve its Lambda: the
  `LoggingConfig` property override (`this.node.findChild('Custom::AWSCDK…')…`)
  and the `OidcProviderLogs` log group, plus the `CfnResource` import if now
  unused.

On deploy, CloudFormation removes the custom resource from the stack but —
because of the Retain from PR A — **leaves the physical IAM provider alive** in
the account. The handler Lambda, its execution role, and its log group are
deleted. The `DeployRole` keeps working the entire time via the literal ARN from
PR A.

After this deploy the provider is **orphaned**: it exists in the account and is
still trusted by the role, but no CDK construct manages it. That is the intended
intermediate state.

**Deploy:** normal path (merge to `main`).

**Verify:**
- `aws iam list-open-id-connect-providers` still lists the
  `token.actions.githubusercontent.com` provider (it must **survive** this
  deploy — if it's gone, the Retain didn't take; see the abort note below).
- `WosCiStack` now has **zero** `AWS::Lambda::Function` resources.
- CI can still assume the role.

**Rollback:** the provider still exists and is still trusted, so CI is unharmed.
To undo, re-add the custom-resource construct and `cdk import` it back under the
old logical ID — or simply proceed to PR C, which is the forward fix.

> **Abort condition:** if after PR B the provider is *gone* from the account, the
> Retain failed and the handler deleted it. CI will break on the next deploy that
> needs the trust. Recover immediately by recreating it out-of-band —
> `aws iam create-open-id-connect-provider --url https://token.actions.githubusercontent.com --client-id-list sts.amazonaws.com --thumbprint-list 22ff89586561fc2d52f77491e9f1eff1b80be33e`
> — which restores the exact same ARN, then diagnose before continuing. This is
> why PR A verifies `DeletionPolicy: Retain` in the actual template.

### PR C — adopt the provider natively via `cdk import` (break-glass)

Add the native construct, mirroring the **live** attributes exactly so the import
records zero drift:

```ts
new iam.OidcProviderNative(this, 'GithubOidcNative', {
  url: 'https://token.actions.githubusercontent.com',
  clientIds: ['sts.amazonaws.com'],
  thumbprints: ['22ff89586561fc2d52f77491e9f1eff1b80be33e'], // must match live
})
```

Do **not** touch the role in this PR. Repointing `assumedBy` would add a non-import
change to the changeset and `cdk import` would refuse. The role already works via
the literal ARN from PR A; leave it.

**Deploy — this one is break-glass, not CI.** `cdk import` is interactive and
one-shot; it cannot go through the normal merge-to-`main` deploy path, and a plain
`cdk deploy` here would try to *create* the resource and hit `EntityAlreadyExists`.
Run it through a guarded recipe so the account guard is not skipped (see
[§ The break-glass recipe](#the-break-glass-recipe)):

```bash
just bootstrap-adopt-oidc
```

which runs, in effect:

```bash
npx cdk import WosCiStack
# When prompted for the identifier of GithubOidcNative/Resource, supply the ARN:
#   arn:aws:iam::458443189947:oidc-provider/token.actions.githubusercontent.com
```

Or non-interactively with a resource-mapping file (`--resource-mapping map.json`):

```json
{ "WosCiStack": { "GithubOidcNative/Resource": { "Arn": "arn:aws:iam::458443189947:oidc-provider/token.actions.githubusercontent.com" } } }
```

`cdk import` adopts the existing provider (no create, no delete) and writes it
into the stack under the new logical ID.

**Verify:**
- Immediately after import, `npx cdk diff WosCiStack` shows **no changes** — this
  is the proof the mirrored `clientIds`/`thumbprints` matched live. Any diff here
  means the next CI deploy would mutate the provider; fix the construct props to
  match live and re-check before merging.
- `aws iam get-open-id-connect-provider …` is unchanged (same client IDs,
  thumbprint).
- CI can still assume the role.

**Rollback:** if import fails or diffs, the provider is still orphaned-but-alive
and the role still trusts it — CI is fine. Re-run after fixing the props, or fall
back to the [§ Cheaper alternative](#cheaper-alternative-if-the-goal-is-only-kill-the-lambda) (leave it unmanaged).

> **Safe window:** between PR B and a successful PR C the provider is unmanaged. A
> routine CI deploy of `WosCiStack` in that window is harmless — nothing in the
> template references or creates the provider, and the role uses the literal ARN.

### PR D — cosmetic cleanup (normal CI deploy, optional)

- Repoint `DeployRole.assumedBy` to `nativeProvider.oidcProviderArn` to restore
  the dependency edge in the construct graph (the literal ARN already works, so
  this is purely for cleanliness).
- Tighten the synth test (see below).

## Test and doc changes

- **Synth test** ([`infra/test/synth.test.ts`](../../infra/test/synth.test.ts)): the
  per-λ log-retention invariant added in PR #45 iterates every
  `AWS::Lambda::Function`. After PR B/C, `WosCiStack` has none, so it passes with
  no change. In PR D, add positive assertions to lock the intent:
  ```ts
  templates.ci!.resourceCountIs('AWS::IAM::OIDCProvider', 1)
  templates.ci!.resourceCountIs('AWS::Lambda::Function', 0)
  ```
  Also review the existing `WosCiStack` OIDC test (`deploy role trusts only this
  repo main via OIDC`) — it asserts the `sub`/`aud` conditions, which are
  unchanged, so it should keep passing. Confirm it does.
- **`CustomResourceConfig`** in [`infra/lib/app.ts`](../../infra/lib/app.ts): keep
  it. After this migration the app has **zero** custom resources (no
  BucketDeployment/AwsCustomResource anywhere — verified 2026-07-06), so it
  becomes a pure safety net for future framework handlers. Removing it would save
  nothing and reintroduce the never-expire risk the day someone adds a
  BucketDeployment.
- **This doc + GETTING_STARTED**: once done, mark this file `Status: completed`
  and add the `bootstrap-adopt-oidc` recipe to the break-glass list in
  [`docs/GETTING_STARTED.md`](../GETTING_STARTED.md).

## The break-glass recipe

`cdk import` is a hand-run operation, which collides with the repo invariant "no
hand-run `cdk deploy` — it would skip the account guard" ([`justfile`](../../justfile)).
Preserve the guard by wrapping the import in a `bootstrap-*` recipe that sources
`_common.sh`, exactly like every other bootstrap script — it inherits the
`require_aws` account check ([`bootstrap/_common.sh`](../../bootstrap/_common.sh)).

`justfile`:

```make
# Break-glass: adopt the pre-existing GitHub OIDC provider into WosCiStack as a
# native AWS::IAM::OIDCProvider (docs/plans/CI_OIDC_NATIVE_MIGRATION.md, PR C).
bootstrap-adopt-oidc:
    bootstrap/adopt-oidc.sh
```

`bootstrap/adopt-oidc.sh`:

```bash
#!/usr/bin/env bash
# One-shot: adopt the existing GitHub OIDC provider into WosCiStack under the
# native AWS::IAM::OIDCProvider logical id. cdk import cannot run through the
# normal CI deploy path. See docs/plans/CI_OIDC_NATIVE_MIGRATION.md (PR C).
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
# shellcheck source=bootstrap/_common.sh
source bootstrap/_common.sh
require_aws                       # inherits the 458443189947 account guard

arn="arn:aws:iam::${WOS_ACCOUNT_ID}:oidc-provider/token.actions.githubusercontent.com"
echo "About to adopt $arn into WosCiStack (no create, no delete)."
echo "When prompted, supply that ARN as the identifier for GithubOidcNative/Resource."
( cd infra && npx cdk import WosCiStack )
echo "Now run: (cd infra && npx cdk diff WosCiStack) — expect NO changes."
```

Delete both after the migration lands, or keep them behind the `Status: completed`
note; they are single-use.

## Risks and how each is neutralized

| Risk | Neutralized by |
| --- | --- |
| **CI loses its deploy trust** (the headline risk — the migrated resource *is* CI's trust anchor) | PR A decouples the role from the construct via a literal ARN, so the role's trust never depends on the migration; the provider entity is `RETAIN`-ed and only re-parented, never destroyed. |
| Provider accidentally deleted when the custom resource is removed | `RemovalPolicy.RETAIN` in PR A, **verified in the synth'd template** before PR B deploys. Abort condition + `create-open-id-connect-provider` recovery documented under PR B. |
| Import drift → next CI deploy mutates the provider | Mirror live `ClientIDList`/`ThumbprintList` exactly; gate PR C on `cdk diff` showing **no changes**. Re-verify the thumbprint immediately before starting (GitHub rotates it). |
| `cdk import` refuses because the changeset has non-import changes | PR C adds *only* the native resource; role stays on the literal ARN; custom-resource removal already happened in PR B. |
| Hand-run import skips the account guard | `bootstrap-adopt-oidc` sources `_common.sh` → `require_aws`. |

## Cheaper alternative (if the goal is only "kill the Lambda")

Stop after PR B. Leave the provider **unmanaged** in the account and let the role
reference the literal ARN forever. No `cdk import`, no break-glass, no PR C/D.

The tradeoff: a trust anchor then lives outside IaC, which is at odds with this
project's rebuild-from-code discipline (the graph/stacks are meant to be
reproducible; an unmanaged provider is invisible to `cdk synth`/drift detection
and to a from-scratch account rebuild). For that reason the recommendation is to
finish through PR C and keep the provider in the stack. But if you are
time-boxed and just want the handler gone, PR A + PR B alone are a safe, valid
stopping point.

## Appendix — exact checks a coding agent should run

```bash
# 0. Re-verify live provider attributes (thumbprint especially).
AWS_PROFILE=wandering_os aws iam get-open-id-connect-provider \
  --open-id-connect-provider-arn \
  arn:aws:iam::458443189947:oidc-provider/token.actions.githubusercontent.com

# Native construct exists in the pinned CDK.
node -e "console.log(typeof require('aws-cdk-lib/aws-iam').OidcProviderNative)"  # -> function

# After PR A synth, confirm Retain landed on the custom resource.
( cd infra && npx cdk synth WosCiStack ) | grep -i -A3 'CustomResource'          # expect DeletionPolicy: Retain

# After PR B deploy, provider must still exist.
AWS_PROFILE=wandering_os aws iam list-open-id-connect-providers

# After PR C import, this MUST be empty.
( cd infra && npx cdk diff WosCiStack )

# Full gate at every step.
cd infra && npm test && npm run typecheck && npm run synth
```

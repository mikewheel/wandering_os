---
name: mint-and-revoke-tokens
description: Mint, list, or revoke bearer tokens (owner or friend access tokens) for the API, MCP, app, and CI with just mint-token / list-tokens / revoke-token.
---
# Mint and revoke tokens

Access uses bearer tokens created from the command line. The server stores a SHA-256 hash of each token in the SSM parameter `/wos/tokens`. An
owner token can write events and manage trips and zones. A friend token can only read.

## Read first
- docs/SECURITY_IAM.md §2: how tokens are created, checked and revoked, and where each one is used.

## Commands
These need AWS credentials for account 458443189947 (`export AWS_PROFILE=wandering_os`).
```bash
just mint-token --role owner|friend --label <name> [--ttl 30d | --expires <iso>] [--dry-run]
just list-tokens [--json]
just revoke-token --label <name>        # exact label
just revoke-token --hash <prefix>       # for example 9f86d081
```
After creating the owner token for CI, store it with `gh secret set WOS_OWNER_TOKEN`.

## Gotchas
- The token is printed once and never stored. Save it immediately. If you lose it, create another.
- A revoked token can keep working for up to 5 minutes while the Lambdas' cached list expires.
- `revoke-token` refuses to remove the last owner token unless you pass `--force`. Doing so locks out the phone, browser, CI and bot.
- Create the bot's token with `just bootstrap-responder-token`, which stores it in Secrets Manager and redeploys WosBotStack.

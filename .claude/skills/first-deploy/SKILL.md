---
name: first-deploy
description: Bootstrap Wandering OS into a clean AWS account (first deploy, go-live, or break-glass recovery when CI is broken) using the just bootstrap-* sequence.
---
# First deploy and break-glass

The scripts in `bootstrap/` take a clean AWS account to a deployed system. After that, ship changes with the deploy-a-change skill and keep these
for when CI can't deploy.

## Read first
- docs/GETTING_STARTED.md: the full runbook, including the manual steps. Those are vendor signups (§3), the DNS record (§4.7), the responder's sign-in to Anthropic (§4.8) and the owner token (§5.1).
- bootstrap/README.md: what each script does and checks.

## Commands
Run in this order:
```bash
just bootstrap-preflight                                            # check tools, AWS account and gh login (read-only)
just bootstrap-deploy-core                                          # cdk bootstrap, WosCoreStack, WosCiStack
just bootstrap-ci-vars                                              # copy stack outputs to GitHub repo variables
just bootstrap-flink-jar                                            # build and upload the Flink JAR through flink-deploy.yml
just bootstrap-deploy-backend --confluent-bootstrap <bootstrap-server>:9092   # every other stack
just bootstrap-ci-vars                                              # again, for the new outputs
just bootstrap-secrets                                              # store Confluent and AuraDB credentials
just bootstrap-responder-token                                      # create the bot's own token
just bootstrap-smoke                                                # end-to-end test
```

## Gotchas
- Upload the Flink JAR before `bootstrap-deploy-backend`. Without it WosFlinkStack fails with "unable to get the specified fileKey".
- The scripts check for account 458443189947 and default to the `wandering_os` AWS profile in us-east-1. To use another account, export `WOS_ACCOUNT_ID`. `gh` must be logged in.
- Create your owner token (`just mint-token --role owner --label mike`) before `bootstrap-smoke`, and store it with `gh secret set WOS_OWNER_TOKEN` so the CI smoke test can run.
- WosDnsStack waits for its certificate until the NS delegation record exists in the management account (166047286217).
- The Kafka address is stored in SSM at `/wos/kafka/bootstrap` and reused by later deploys. To move to another cluster, run `bootstrap-deploy-backend` with the new address, then `bootstrap-secrets`.
- `bootstrap-secrets` needs no redeploy. Lambdas read secrets when they start.
- The responder signs in to Anthropic as its IAM role. The Anthropic federation rule names the role's ARN (stack output `WosBotStack.ResponderRoleArn`) and the account's STS issuer, so a new account or a replaced role needs GETTING_STARTED §4.8 again. Its last step checks the sign-in with an empty-batch invoke, which costs no reply.

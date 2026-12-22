import { Annotations, CfnOutput, Duration, Stack, type StackProps } from 'aws-cdk-lib'
import type { Construct } from 'constructs'
import { join } from 'node:path'
import * as iam from 'aws-cdk-lib/aws-iam'
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager'
import { applyStandardTags } from './tags.js'
import { KafkaConsumer } from './kafka-consumer.js'
import { servicesDir } from './bus-stack.js'
import type { WosConfig } from './config.js'
import type { CoreStack } from './core-stack.js'
import type { BusStack } from './bus-stack.js'
import type { GraphStack } from './graph-stack.js'
import type { ApiStack } from './api-stack.js'

/** The Anthropic API origin, and the only audience the responder may request a token for. */
const ANTHROPIC_AUDIENCE = 'https://api.anthropic.com'

/** Context key of each Anthropic ID, and the responder variable that carries it. */
const ANTHROPIC_IDS = [
  ['anthropicFederationRuleId', 'ANTHROPIC_FEDERATION_RULE_ID'],
  ['anthropicOrganizationId', 'ANTHROPIC_ORGANIZATION_ID'],
  ['anthropicServiceAccountId', 'ANTHROPIC_SERVICE_ACCOUNT_ID'],
  ['anthropicWorkspaceId', 'ANTHROPIC_WORKSPACE_ID'],
] as const

export interface BotStackProps extends StackProps {
  config: WosConfig
  core: CoreStack
  bus: BusStack
  graph: GraphStack
  api: ApiStack
}

/**
 * WosBotStack (PRD §5.1) — permanent, ~zero idle: one ESM consumer on
 * wos.bot.jobs.v1 (group wos-responder, §5.3) that assembles trip context
 * from the graph, calls Anthropic, and emits the bot_reply back through
 * POST /v1/produce (tenet 2) plus an inbox item. The AnthropicApiKey and
 * OwnerToken secrets created here are filled after deploy; sharp is staged
 * for linux-x64 by sharpLinuxBundling on any deploy host — no Docker.
 * Details: infra/docs/wos-bot-stack.md.
 */
export class BotStack extends Stack {
  readonly anthropicSecret: secretsmanager.Secret
  readonly ownerTokenSecret: secretsmanager.Secret

  constructor(scope: Construct, id: string, props: BotStackProps) {
    super(scope, id, props)

    // Placeholder value — overwrite with the real key after deploy (§16.8:
    // Anthropic credentials live in Secrets Manager, never in repo/context).
    this.anthropicSecret = new secretsmanager.Secret(this, 'AnthropicApiKey', {
      description: 'Anthropic API key for the bot responder (fill after deploy)',
      generateSecretString: { excludePunctuation: true },
    })

    // The responder's own owner-role bearer token for POST /v1/produce —
    // events are the only write path (tenet 2). Mint via `just mint-token`,
    // store the raw token here and its sha256 hash in /wos/tokens.
    this.ownerTokenSecret = new secretsmanager.Secret(this, 'OwnerToken', {
      description: 'Internal owner bearer token the responder presents to /v1/produce',
      generateSecretString: { excludePunctuation: true },
    })

    const environment: Record<string, string> = {
      // graph context reads (§8.1 step 1) — same wiring as WosGraphStack
      WOS_GRAPH_MODE: props.config.graphMode,
      // reply emission (§8.1 step 5) — ARNs, not values: resolved at cold
      // start (services/shared secrets.ts); deploy-time
      // {{resolve:secretsmanager:…}} refs go stale (2026-07-05)
      WOS_PRODUCE_URL: `${props.api.httpApi.apiEndpoint}/v1/produce`,
      WOS_OWNER_TOKEN_SECRET_ARN: this.ownerTokenSecret.secretArn,
      WOS_INBOX_TABLE: props.core.inboxTable.tableName,
      // photo asks must SEE the image (§8.1 step 2)
      WOS_ASSETS_BUCKET: props.core.assetsBucket.bucketName,
      // model call (§8.1 step 3) — WOS_MODEL overrides the code default
      WOS_ANTHROPIC_SECRET_ARN: this.anthropicSecret.secretArn,
      // guards (§8.2): 30 replies/day
      WOS_BOT_DAILY_CAP: '30',
      // §7.3 applies to the prompt too: in-zone coords never reach the model
      WOS_ZONES_TABLE: props.core.zonesTable.tableName,
    }
    // sign-in to Anthropic (§8.1 step 3): the federation rule and what it
    // names. These are identifiers, which grant nothing.
    const missingIds: string[] = []
    for (const [contextKey, variable] of ANTHROPIC_IDS) {
      const id = props.config[contextKey]
      if (id) environment[variable] = id
      else missingIds.push(contextKey)
    }
    if (missingIds.length > 0) {
      Annotations.of(this).addError(
        `context ${missingIds.join(', ')} is not set, and the responder cannot sign in to Anthropic ` +
          'without it. infra/cdk.json holds the values.',
      )
    }
    if (props.config.graphMode === 'aura' && props.graph.graphSecret) {
      environment.WOS_GRAPH_SECRET_ARN = props.graph.graphSecret.secretArn
    }
    if (props.config.graphMode === 'neptune' && props.graph.neptuneEndpoint) {
      environment.WOS_NEPTUNE_ENDPOINT = props.graph.neptuneEndpoint
    }

    const responder = new KafkaConsumer(this, 'Responder', {
      entry: join(servicesDir, 'responder', 'src', 'handler.ts'),
      topics: ['wos.bot.jobs.v1'],
      consumerGroupId: 'wos-responder',
      bootstrapServers: props.bus.bootstrapServers,
      kafkaSecret: props.bus.kafkaSecret,
      dlq: props.bus.dlq,
      alertTopic: props.core.alertTopic,
      environment,
      // image fetch + downscale + a Claude round-trip per job
      timeout: Duration.minutes(2),
      memorySize: 1024,
      batchSize: 10,
      // sharp ships native binaries — installed, not bundled (§8.1 step 2)
      nodeModules: ['sharp'],
      // the sign-in needs sts:GetWebIdentityToken, which the SDK has from
      // 3.935.0; the bundle carries the locked version
      bundleAwsSdk: true,
      ...(props.config.graphMode === 'neptune' && props.graph.vpc
        ? { vpc: props.graph.vpc }
        : {}),
    })

    // Grants: inbox items + BOTCAP counter + asked-gap scans, asset reads.
    props.core.inboxTable.grantReadWriteData(responder.fn)
    props.core.zonesTable.grantReadData(responder.fn)
    props.core.assetsBucket.grantRead(responder.fn)
    this.anthropicSecret.grantRead(responder.fn)
    this.ownerTokenSecret.grantRead(responder.fn)
    props.graph.graphSecret?.grantRead(responder.fn)
    if (props.config.graphMode === 'neptune') {
      // context assembly is read-only — writes stay with the graph-writer
      responder.fn.addToRolePolicy(
        new iam.PolicyStatement({
          actions: ['neptune-db:connect', 'neptune-db:ReadDataViaQuery'],
          resources: ['*'],
        }),
      )
    }

    // The responder signs in to Anthropic with a JWT that STS issues for its
    // role. The grant covers the one request the responder makes: Anthropic
    // as the only audience, RS256, a lifetime of 300 seconds at most, sent
    // from this function. It is a policy of its own because the function
    // waits for the role's default policy, and a statement there that names
    // the function's ARN would be a dependency cycle.
    new iam.Policy(this, 'MintAnthropicIdentityToken', {
      roles: [responder.fn.role!],
      statements: [
        new iam.PolicyStatement({
          actions: ['sts:GetWebIdentityToken'],
          resources: ['*'],
          conditions: {
            'ForAllValues:StringEquals': { 'sts:IdentityTokenAudience': ANTHROPIC_AUDIENCE },
            Null: { 'sts:IdentityTokenAudience': 'false' },
            StringEquals: { 'sts:SigningAlgorithm': 'RS256' },
            NumericLessThanEquals: { 'sts:DurationSeconds': '300' },
            ArnEquals: { 'lambda:SourceFunctionArn': responder.fn.functionArn },
          },
        }),
      ],
    })

    // The Anthropic federation rule admits this ARN and no other. Do not name
    // the role or move the function in the construct tree: either replaces
    // the role, and the rule then refuses the new one until its subject is
    // updated. infra/test/bot-stack.test.ts pins the logical ID.
    new CfnOutput(this, 'ResponderRoleArn', { value: responder.fn.role!.roleArn })
    new CfnOutput(this, 'AnthropicSecretArn', { value: this.anthropicSecret.secretArn })
    new CfnOutput(this, 'OwnerTokenSecretArn', { value: this.ownerTokenSecret.secretArn })

    applyStandardTags(this)
  }
}

import { CfnOutput, Duration, Stack, type StackProps } from 'aws-cdk-lib'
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
 * POST /v1/produce (tenet 2) plus an inbox item.
 *
 * Secrets created here (fill after deploy, like the Confluent/Aura ones):
 * - AnthropicApiKey → env ANTHROPIC_API_KEY (§8.1 step 3)
 * - OwnerToken     → env WOS_OWNER_TOKEN, the internal owner bearer the
 *   responder uses against /v1/produce (mint with `just mint-token`)
 *
 * NOTE for wiring (orchestrator): the responder bundles `sharp` (native
 * binaries) for the §8.1 image downscale. The shared KafkaConsumer construct
 * bundles with plain esbuild, which cannot inline .node binaries — when this
 * stack is registered, extend KafkaConsumer with a `bundling.nodeModules:
 * ['sharp']` (docker bundling) pass-through, mirroring the publisher's
 * sharp handling (PRD §9.2).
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
      // reply emission (§8.1 step 5)
      WOS_PRODUCE_URL: `${props.api.httpApi.apiEndpoint}/v1/produce`,
      WOS_OWNER_TOKEN: this.ownerTokenSecret.secretValue.unsafeUnwrap(),
      WOS_INBOX_TABLE: props.core.inboxTable.tableName,
      // photo asks must SEE the image (§8.1 step 2)
      WOS_ASSETS_BUCKET: props.core.assetsBucket.bucketName,
      // model call (§8.1 step 3) — WOS_MODEL overrides the code default
      ANTHROPIC_API_KEY: this.anthropicSecret.secretValue.unsafeUnwrap(),
      // guards (§8.2): 30 replies/day
      WOS_BOT_DAILY_CAP: '30',
    }
    if (props.config.graphMode === 'aura' && props.graph.graphSecret) {
      environment.WOS_GRAPH_URI = props.graph.graphSecret
        .secretValueFromJson('uri')
        .unsafeUnwrap()
      environment.WOS_GRAPH_USER = props.graph.graphSecret
        .secretValueFromJson('username')
        .unsafeUnwrap()
      environment.WOS_GRAPH_PASSWORD = props.graph.graphSecret
        .secretValueFromJson('password')
        .unsafeUnwrap()
    }
    // graphMode=neptune: the endpoint lives on the Neptune cluster inside
    // WosGraphStack, which doesn't export it yet — wire WOS_NEPTUNE_ENDPOINT
    // (and run inside props.graph.vpc) when that mode is deployed.

    const responder = new KafkaConsumer(this, 'Responder', {
      entry: join(servicesDir, 'responder', 'src', 'handler.ts'),
      topics: ['wos.bot.jobs.v1'],
      consumerGroupId: 'wos-responder',
      bootstrapServers: props.bus.bootstrapServers,
      kafkaSecret: props.bus.kafkaSecret,
      dlq: props.bus.dlq,
      environment,
      // image fetch + downscale + a Claude round-trip per job
      timeout: Duration.minutes(2),
      memorySize: 1024,
      batchSize: 10,
      ...(props.config.graphMode === 'neptune' && props.graph.vpc
        ? { vpc: props.graph.vpc }
        : {}),
    })

    // Grants: inbox items + BOTCAP counter + asked-gap scans, asset reads.
    props.core.inboxTable.grantReadWriteData(responder.fn)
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

    new CfnOutput(this, 'AnthropicSecretArn', { value: this.anthropicSecret.secretArn })
    new CfnOutput(this, 'OwnerTokenSecretArn', { value: this.ownerTokenSecret.secretArn })

    applyStandardTags(this)
  }
}

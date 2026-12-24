import { CfnOutput, Duration, Stack, type StackProps } from 'aws-cdk-lib'
import type { Construct } from 'constructs'
import { join } from 'node:path'
import type * as ec2 from 'aws-cdk-lib/aws-ec2'
import * as iam from 'aws-cdk-lib/aws-iam'
import * as lambda from 'aws-cdk-lib/aws-lambda'
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager'
import { NodejsFunction, OutputFormat, type NodejsFunctionProps } from 'aws-cdk-lib/aws-lambda-nodejs'
import { applyStandardTags } from './tags.js'
import { NODE_RUNTIME } from './bundling.js'
import { lambdaLogGroup } from './logging.js'
import { servicesDir } from './bus-stack.js'
import type { WosConfig } from './config.js'
import type { CoreStack } from './core-stack.js'
import type { GraphStack } from './graph-stack.js'

export interface McpStackProps extends StackProps {
  config: WosConfig
  core: CoreStack
  graph: GraphStack
  /**
   * Neptune parity: pass the graph VPC so the λ can reach the cluster
   * endpoint. aura (default) needs no VPC at all — AuraDB is reached over the
   * public internet.
   */
  vpc?: ec2.IVpc
  /** neptune only: the cluster HTTPS endpoint (https://<cluster>:8182). */
  neptuneEndpoint?: string
  /**
   * §16.7 kill switch #4: per-token requests/hour at the MCP λ. Omit (the
   * default) for no limiting; set e.g. 60 when a bill spikes.
   */
  rateLimitPerHour?: number
}

/**
 * WosMcpStack (PRD §5.1/§7): the always-on friend-facing MCP server — one
 * stateless λ behind a Function URL. URL auth is NONE on purpose: bearer
 * tokens (or ?token= for header-less clients) are enforced in-app, and the
 * graph is read-only twice over (executeRead / read-only IAM + app denylist).
 */
export class McpStack extends Stack {
  readonly fn: NodejsFunction
  readonly functionUrl: lambda.FunctionUrl
  readonly originVerifySecret: secretsmanager.Secret

  constructor(scope: Construct, id: string, props: McpStackProps) {
    super(scope, id, props)

    const bundling: NodejsFunctionProps['bundling'] = {
      format: OutputFormat.ESM,
      sourceMap: true,
      mainFields: ['module', 'main'],
      banner:
        "import { createRequire } from 'module'; const require = createRequire(import.meta.url);",
    }

    // CloudFront injects this as an origin custom header; the handler 403s
    // anything without it, so the Function URL can't be hit around the WAF.
    this.originVerifySecret = new secretsmanager.Secret(this, 'OriginVerify', {
      description: 'x-origin-verify shared secret between CloudFront and the MCP λ',
      generateSecretString: { excludePunctuation: true, passwordLength: 48 },
    })

    const environment: Record<string, string> = {
      WOS_GRAPH_MODE: props.config.graphMode,
      WOS_ZONES_TABLE: props.core.zonesTable.tableName,
      // trip STATE rows: deleted, hidden and held trips, and the trips public
      // and friend callers may see; REV# rows: deleted events (§7.3)
      WOS_LEDGER_TABLE: props.core.ledgerTable.tableName,
      WOS_ASSETS_BUCKET: props.core.assetsBucket.bucketName,
      WOS_TOKENS_PARAM: props.core.tokensParam.parameterName,
      // anonymous callers (owner's public-by-intent decision) get the seven
      // tools friends get; query_graph (§7.1), presigned links to non-image
      // files, held trips, and events outside the trips that the homepage does
      // not show (services/mcp/src/server.ts) stay owner-only
      WOS_MCP_PUBLIC: props.config.mcpPublic ? 'true' : 'false',
      // ARNs, not values: resolved at cold start (services/shared secrets.ts) —
      // deploy-time {{resolve:secretsmanager:…}} refs go stale (2026-07-05)
      WOS_ORIGIN_VERIFY_SECRET_ARN: this.originVerifySecret.secretArn,
    }
    if (props.rateLimitPerHour !== undefined) {
      environment.WOS_RATE_LIMIT_PER_HOUR = String(props.rateLimitPerHour)
    }
    if (props.config.graphMode === 'aura') {
      const secret = props.graph.graphSecret
      if (!secret) throw new Error('graphMode=aura requires GraphStack.graphSecret')
      environment.WOS_GRAPH_SECRET_ARN = secret.secretArn
    } else {
      if (!props.neptuneEndpoint) {
        throw new Error('graphMode=neptune requires the neptuneEndpoint prop')
      }
      environment.WOS_NEPTUNE_ENDPOINT = props.neptuneEndpoint
    }

    this.fn = new NodejsFunction(this, 'McpFn', {
      entry: join(servicesDir, 'mcp', 'src', 'handler.ts'),
      handler: 'handler',
      runtime: NODE_RUNTIME,
      timeout: Duration.seconds(29), // tools cap graph queries at 10 s (§7.1)
      memorySize: 512,
      bundling,
      logGroup: lambdaLogGroup(this, 'McpLogs'),
      environment,
      // a public endpoint must not be able to soak the account's concurrency
      // (or the fixed-capacity graph) — WAF rate rules are the front line,
      // this is the opt-in backstop (off until the account's concurrency
      // ceiling is raised; fresh accounts can't reserve below the floor)
      ...(props.config.mcpReservedConcurrency !== undefined
        ? { reservedConcurrentExecutions: props.config.mcpReservedConcurrency }
        : {}),
      ...(props.vpc ? { vpc: props.vpc } : {}), // aura: no VPC (§5.1)
    })

    props.core.zonesTable.grantReadData(this.fn)
    props.core.ledgerTable.grantReadData(this.fn) // trip STATE rows and deletes (§7.3)
    props.core.assetsBucket.grantRead(this.fn) // presigned GETs are signed with this role (§7.3)
    props.core.tokensParam.grantRead(this.fn)
    this.originVerifySecret.grantRead(this.fn)
    props.graph.graphSecret?.grantRead(this.fn)
    if (props.config.graphMode === 'neptune') {
      // Read-only enforcement #2 for neptune: no WriteDataViaQuery (§7.1).
      this.fn.addToRolePolicy(
        new iam.PolicyStatement({
          actions: ['neptune-db:connect', 'neptune-db:ReadDataViaQuery'],
          resources: ['*'],
        }),
      )
    }

    // Bearer auth happens in-app — friends' MCP clients can't SigV4-sign.
    this.functionUrl = this.fn.addFunctionUrl({
      authType: lambda.FunctionUrlAuthType.NONE,
    })

    new CfnOutput(this, 'McpUrl', { value: this.functionUrl.url })

    applyStandardTags(this)
  }
}

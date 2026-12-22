import { App, type Environment } from 'aws-cdk-lib'
import { CustomResourceConfig } from 'aws-cdk-lib/custom-resources'
import * as logs from 'aws-cdk-lib/aws-logs'
import { configFrom } from './config.js'
import { CoreStack } from './core-stack.js'
import { DnsStack } from './dns-stack.js'
import { BusStack } from './bus-stack.js'
import { ApiStack } from './api-stack.js'
import { GraphStack } from './graph-stack.js'
import { McpStack } from './mcp-stack.js'
import { BotStack } from './bot-stack.js'
import { WebStack } from './web-stack.js'
import { FlinkStack } from './flink-stack.js'
import { CiStack } from './ci-stack.js'
import { ObservabilityStack } from './observability-stack.js'

export interface WosApp {
  app: App
  dns: DnsStack
  core: CoreStack
  bus: BusStack
  api: ApiStack
  graph: GraphStack
  mcp: McpStack
  bot: BotStack
  web: WebStack
  flink: FlinkStack
  ci: CiStack
  observability: ObservabilityStack
}

/** One factory for bin/wos.ts and the synth tests — one stack per PRD §5.1 row. */
export function makeApp(context: Record<string, unknown> = {}, env?: Environment): WosApp {
  const app = new App({ context })
  // SingletonFunction-based framework handlers (BucketDeployment,
  // AwsCustomResource, …) aren't reachable through our constructs — bound
  // app-wide so any future one lands with retention instead of tripping the
  // synth test (PRD §16.6). Core CustomResourceProvider handlers are NOT
  // covered; see the OIDC override in ci-stack.ts.
  CustomResourceConfig.of(app).addLogRetentionLifetime(logs.RetentionDays.ONE_MONTH)
  const config = configFrom(app)
  const dns = new DnsStack(app, 'WosDnsStack', { config, env })
  const core = new CoreStack(app, 'WosCoreStack', { config, env })
  const bus = new BusStack(app, 'WosBusStack', { config, core, env })
  const graph = new GraphStack(app, 'WosGraphStack', { config, core, bus, env })
  const mcp = new McpStack(app, 'WosMcpStack', {
    config,
    core,
    graph,
    vpc: graph.vpc,
    neptuneEndpoint: graph.neptuneEndpoint,
    env,
  })
  // Web before Api: TripsFn invokes WebStack.publisherFn + sweeps the blog
  // bucket (Api → Web dependency, PUBLISH_TRIGGER_PLAN step 2). Acyclic —
  // Web depends on core/bus/graph/mcp/dns, never on Api.
  const web = new WebStack(app, 'WosWebStack', { config, core, bus, graph, mcp, dns, env })
  const api = new ApiStack(app, 'WosApiStack', { config, core, bus, graph, dns, web, env })
  const bot = new BotStack(app, 'WosBotStack', { config, core, bus, graph, api, env })
  const flink = new FlinkStack(app, 'WosFlinkStack', { config, core, bus, env })
  const ci = new CiStack(app, 'WosCiStack', { config, env, core, graph })
  // Last: the dashboard reads functions, log groups and alarms from the
  // stacks above, and no stack reads from it.
  const observability = new ObservabilityStack(app, 'WosObservabilityStack', {
    config,
    core,
    bus,
    graph,
    mcp,
    web,
    api,
    bot,
    env,
  })
  return { app, dns, core, bus, api, graph, mcp, bot, web, flink, ci, observability }
}

import { App, type Environment } from 'aws-cdk-lib'
import { configFrom } from './config.js'
import { CoreStack } from './core-stack.js'
import { BusStack } from './bus-stack.js'
import { ApiStack } from './api-stack.js'
import { GraphStack } from './graph-stack.js'
import { CiStack } from './ci-stack.js'

export interface WosApp {
  app: App
  core: CoreStack
  bus: BusStack
  api: ApiStack
  graph: GraphStack
  ci: CiStack
}

/** One factory for bin/wos.ts and the synth tests. */
export function makeApp(context: Record<string, unknown> = {}, env?: Environment): WosApp {
  const app = new App({ context })
  const config = configFrom(app)
  const core = new CoreStack(app, 'WosCoreStack', { config, env })
  const bus = new BusStack(app, 'WosBusStack', { config, core, env })
  const api = new ApiStack(app, 'WosApiStack', { config, core, bus, env })
  const graph = new GraphStack(app, 'WosGraphStack', { config, core, bus, env })
  const ci = new CiStack(app, 'WosCiStack', { config, env })
  return { app, core, bus, api, graph, ci }
}

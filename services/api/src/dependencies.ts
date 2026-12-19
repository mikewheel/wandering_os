import { LambdaClient, ListEventSourceMappingsCommand } from '@aws-sdk/client-lambda'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import {
  TOPICS,
  createGraphClient,
  createKafka,
  createLogger,
  graphConfigFromEnv,
  kafkaConfigFromEnv,
  resetSecretCache,
  resolveSecretEnv,
} from '@wos/shared'
import { createStatusStore, type DependencyStatus } from './status.js'

const log = createLogger('dependencies')

type Check = () => Promise<void>

export interface DependencyCheckPorts {
  checks: { kafka: Check; graph: Check; triggers: Check }
  save: (status: DependencyStatus) => Promise<void>
  now?: () => Date
  timeoutMs?: number
}

const withTimeout = (check: Check, ms: number): Promise<void> => {
  let timer: NodeJS.Timeout
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer in ${ms} ms`)), ms)
  })
  return Promise.race([check(), timeout]).finally(() => clearTimeout(timer))
}

/**
 * The scheduled check behind the outage alarm: the two services outside AWS
 * and the triggers that connect to them. It throws when any check fails, so
 * the function's Errors metric drives the alarm.
 */
export function createDependencyCheck(ports: DependencyCheckPorts) {
  const now = ports.now ?? (() => new Date())
  return async (): Promise<void> => {
    const names = ['kafka', 'graph', 'triggers'] as const
    const settled = await Promise.allSettled(
      names.map((name) => withTimeout(ports.checks[name], ports.timeoutMs ?? 30_000)),
    )
    const ok = (index: number): boolean => settled[index]!.status === 'fulfilled'
    await ports.save({
      checkedAt: now().toISOString(),
      kafka: ok(0),
      graph: ok(1),
      triggers: ok(2),
    })
    const failures = settled.flatMap((result, index) =>
      result.status === 'rejected'
        ? [`${names[index]}: ${result.reason instanceof Error ? result.reason.message : result.reason}`]
        : [],
    )
    if (failures.length > 0) throw new Error(failures.join(' · '))
    log.info('dependencies ok')
  }
}

/** Every Kafka trigger in the account. The account holds only this project. */
export async function checkTriggers(lambda: LambdaClient): Promise<void> {
  let marker: string | undefined
  let found = 0
  const broken: string[] = []
  do {
    const page = await lambda.send(new ListEventSourceMappingsCommand({ Marker: marker }))
    for (const mapping of page.EventSourceMappings ?? []) {
      if (!mapping.SelfManagedEventSource) continue
      found += 1
      const problem = mapping.LastProcessingResult?.startsWith('PROBLEM')
        ? mapping.LastProcessingResult
        : undefined
      if (mapping.State === 'Enabled' && !problem) continue
      broken.push(`${mapping.FunctionArn?.split(':').pop()} (${problem ?? mapping.State})`)
    }
    marker = page.NextMarker
  } while (marker)
  if (found === 0) throw new Error('no Kafka triggers exist')
  if (broken.length > 0) throw new Error(broken.join(', '))
}

// Secrets resolve on every run, so the check uses a rotated or replaced
// credential at once instead of the one its container started with.
const defaultPorts = async (): Promise<DependencyCheckPorts> => {
  resetSecretCache()
  const env = await resolveSecretEnv()
  const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}))
  return {
    checks: {
      kafka: async () => {
        const admin = createKafka(kafkaConfigFromEnv(env)).admin({ retry: { retries: 2 } })
        await admin.connect()
        try {
          const topics = await admin.listTopics()
          const missing = [TOPICS.events, TOPICS.derived, TOPICS.botJobs].filter(
            (topic) => !topics.includes(topic),
          )
          if (missing.length > 0) throw new Error(`missing topics ${missing.join(', ')}`)
        } finally {
          await admin.disconnect()
        }
      },
      graph: async () => {
        // Neptune runs in a VPC this function is outside of, and has its own AWS metrics.
        if (env.WOS_GRAPH_MODE === 'neptune') return
        const graph = createGraphClient(graphConfigFromEnv(env))
        try {
          await graph.read('RETURN 1 AS ok')
        } finally {
          await graph.close()
        }
      },
      triggers: () => checkTriggers(new LambdaClient({})),
    },
    save: createStatusStore(ddb, env.WOS_LEDGER_TABLE ?? '').save,
  }
}

export const handler = async (): Promise<void> => createDependencyCheck(await defaultPorts())()

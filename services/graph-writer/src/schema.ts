import type { GraphClient, GraphMode } from '@wos/shared'

/**
 * The property that identifies each kind of node. The writer's MERGE statements
 * rely on it: without a uniqueness rule, two runs that overlap (a timed-out
 * batch and its retry) each create the node. The rule also adds the index that
 * keeps lookups fast as the graph grows.
 */
const UNIQUE = [
  ['Event', 'eventId'],
  ['Trip', 'tripId'],
  ['Day', 'key'],
] as const

/**
 * Create the uniqueness rules if the database lacks them. Neptune has none. A
 * rule is refused when the graph already holds duplicates; that is reported,
 * and the others are still created. When no server answers, the others are left
 * out: the driver repeats each attempt for half a minute or more, and the edits
 * and deletes of the batch reach the live-publisher only after the batch has
 * failed as well.
 */
export async function ensureGraphRules(
  graph: GraphClient,
  mode: GraphMode,
  onError: (label: string, err: unknown) => void = () => {},
): Promise<void> {
  if (mode !== 'aura') return
  for (const [label, property] of UNIQUE) {
    try {
      await graph.transaction((run) =>
        run(
          `CREATE CONSTRAINT ${label.toLowerCase()}_${property.toLowerCase()} IF NOT EXISTS FOR (n:${label}) REQUIRE n.${property} IS UNIQUE`,
        ),
      )
    } catch (err) {
      onError(label, err)
      if (!fromDatabase(err)) return
    }
  }
}

/**
 * Whether the database refused the statement. An error of the driver itself
 * has a code of another form, such as `ServiceUnavailable`.
 */
function fromDatabase(err: unknown): boolean {
  const { code } = err as { code?: unknown }
  return typeof code === 'string' && code.startsWith('Neo.')
}

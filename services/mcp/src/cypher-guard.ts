import type { GraphClient, RunFn } from '@wos/shared'

/**
 * App-layer half of the "read-only enforced twice" rule (PRD §7.1): a friendly
 * denylist in front of the engine-level enforcement (Aura `executeRead`
 * rejects write clauses server-side; Neptune's read-only IAM role dies at the
 * engine). This layer exists purely for good error messages.
 */
const WRITE_VERB_RE = /\b(CREATE|MERGE|DELETE|DETACH|SET|REMOVE|CALL|LOAD|DROP)\b/i

/**
 * Naive by design (§15 "subqueries-naive-ok"): any LIMIT with a number or
 * param satisfies it, even mid-query. The injected LIMIT 200 is a guard rail,
 * not a security boundary — executeRead is.
 */
const HAS_LIMIT_RE = /\bLIMIT\s+(\d+|\$\w+)/i

export type GuardResult = { ok: true; cypher: string } | { ok: false; error: string }

export function guardCypher(raw: string): GuardResult {
  const verb = WRITE_VERB_RE.exec(raw)
  if (verb) {
    return {
      ok: false,
      error:
        `This is a read-only graph endpoint: ${verb[1]!.toUpperCase()} is not allowed. ` +
        'Rephrase as a MATCH … RETURN query (see the graph://schema resource for worked examples).',
    }
  }
  let cypher = raw.trim().replace(/;+\s*$/u, '')
  if (!HAS_LIMIT_RE.test(cypher)) cypher = `${cypher} LIMIT 200`
  return { ok: true, cypher }
}

/** Reject with a friendly message when the graph takes longer than `ms` (§7.1: 10 s). */
export function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (err: unknown) => {
        clearTimeout(timer)
        reject(err instanceof Error ? err : new Error(String(err)))
      },
    )
  })
}

const QUERY_TIMEOUT_MS = 10_000

/** The graph's `read` with the 10 s limit that every query of this server has (§7.1). */
export const timedRead =
  (graph: Pick<GraphClient, 'read'>): RunFn =>
  (cypher, params) =>
    withTimeout(graph.read(cypher, params), QUERY_TIMEOUT_MS, 'graph query timed out after 10 s')

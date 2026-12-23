/**
 * The Logs Insights query that finds every log line naming an id. `just trace`
 * runs it with the id in quotes, after a `SOURCE` command that selects the `Wos`
 * log groups. WosObservabilityStack saves the same text as the query `WosTrace`,
 * with the parameter `{{id}}`, for the console, which has no `SOURCE` command.
 *
 * The module imports nothing, so the CDK app can read it as well as the tool.
 */

/** Most lines one query returns. */
export const MAX_LINES = 1000

/** The query's commands, without a source, where `match` is a quoted string or a parameter. */
export function traceQueryCommands(match: string): string[] {
  return [
    'fields @timestamp, @log, @requestId, @message',
    `filter @message like ${match}`,
    'sort @timestamp asc',
    `limit ${MAX_LINES}`,
  ]
}

/** The saved query `WosTrace`, run in the console as `$WosTrace(id = "<id>")`. */
export const SAVED_TRACE_QUERY = traceQueryCommands('{{id}}').join('\n| ')

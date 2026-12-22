type Sink = (line: string) => void
type Fields = Record<string, unknown>

export interface Logger {
  debug(msg: string, fields?: Fields): void
  info(msg: string, fields?: Fields): void
  warn(msg: string, fields?: Fields): void
  error(msg: string, fields?: Fields): void
}

const renderValue = (v: unknown): unknown =>
  v instanceof Error ? `${v.name}: ${v.message}` : v

/**
 * The one structured JSON logger for all services (PRD §16.8). A log call
 * never throws, so logging cannot fail the work it describes: a line whose
 * fields cannot be serialized is written without them, and a sink that throws
 * is ignored.
 */
export function createLogger(component: string, sink: Sink = console.log): Logger {
  const emit = (level: string, msg: string, fields?: Fields): void => {
    const head = { level, component, msg, time: new Date().toISOString() }
    const record: Record<string, unknown> = { ...head }
    for (const [key, value] of Object.entries(fields ?? {})) {
      record[key] = renderValue(value)
    }
    let line: string
    try {
      line = JSON.stringify(record)
    } catch (err) {
      line = JSON.stringify({ ...head, logError: `fields not serializable: ${renderValue(err)}` })
    }
    try {
      sink(line)
    } catch {
      // nothing left to report it to
    }
  }
  return {
    debug: (msg, fields) => emit('debug', msg, fields),
    info: (msg, fields) => emit('info', msg, fields),
    warn: (msg, fields) => emit('warn', msg, fields),
    error: (msg, fields) => emit('error', msg, fields),
  }
}

/**
 * A logger that adds `fields` to every line it writes through `log`, such as
 * the request id of an API request. A field passed to a call wins over a
 * bound one.
 */
export function childLogger(log: Logger, fields: Fields): Logger {
  const merged = (extra?: Fields): Fields => ({ ...fields, ...extra })
  return {
    debug: (msg, extra) => log.debug(msg, merged(extra)),
    info: (msg, extra) => log.info(msg, merged(extra)),
    warn: (msg, extra) => log.warn(msg, merged(extra)),
    error: (msg, extra) => log.error(msg, merged(extra)),
  }
}

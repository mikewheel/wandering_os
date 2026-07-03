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

/** The one structured JSON logger for all services (PRD §16.8). */
export function createLogger(component: string, sink: Sink = console.log): Logger {
  const emit = (level: string, msg: string, fields?: Fields): void => {
    const record: Record<string, unknown> = {
      level,
      component,
      msg,
      time: new Date().toISOString(),
    }
    for (const [key, value] of Object.entries(fields ?? {})) {
      record[key] = renderValue(value)
    }
    sink(JSON.stringify(record))
  }
  return {
    debug: (msg, fields) => emit('debug', msg, fields),
    info: (msg, fields) => emit('info', msg, fields),
    warn: (msg, fields) => emit('warn', msg, fields),
    error: (msg, fields) => emit('error', msg, fields),
  }
}

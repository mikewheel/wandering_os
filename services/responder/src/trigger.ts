/**
 * Parsed `@bot` trigger (PRD §3.4) with the §8.1 interview escape hatch.
 * The bus-level trigger (never firing on bot_reply) lives in graph-writer;
 * this parses the *mode* of a job that already made it onto wos.bot.jobs.v1.
 */
export type Trigger = { mode: 'reply'; prompt: string } | { mode: 'interview' }

/** `@bot` (case-insensitive, word boundary) plus any punctuation run-up to the prompt. */
const TRIGGER_RE = /^\s*@bot\b[\s:,–—-]*/i

export function parseTrigger(text: string | null | undefined): Trigger | null {
  if (typeof text !== 'string') return null
  const match = TRIGGER_RE.exec(text)
  if (!match) return null
  const prompt = text.slice(match[0].length).trim()
  if (/^interview\b/i.test(prompt)) return { mode: 'interview' }
  return { mode: 'reply', prompt }
}

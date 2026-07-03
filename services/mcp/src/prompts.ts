/**
 * The top eight of the §12 friend prompt book, shipped as MCP prompt
 * templates so they appear as slash-commands in clients — the zero-blank-page
 * bridge for not-so-AI-forward friends.
 */
export interface WosPrompt {
  name: string
  title: string
  description: string
  /** argument name → description; all args are optional free-text strings */
  args?: Record<string, string>
  build(args: Record<string, string | undefined>): string
}

export const PROMPTS: WosPrompt[] = [
  {
    name: 'where-is-mike-now',
    title: "Where's Mike right now?",
    description: 'Live position from the current trip head — staleness and all.',
    build: () =>
      "Where's Mike right now? Use list_trips to find the live trip, then where_at with the " +
      'current time. Tell me where he is, when the last fix landed, and be honest about how ' +
      'stale it is — "somewhere near X as of 40 minutes ago" beats false precision.',
  },
  {
    name: 'latest-capture',
    title: "What did Mike just see?",
    description: 'The latest thing Mike captured, shown if possible.',
    build: () =>
      "What's the latest thing Mike saw? Use list_trips to find the live (or most recent) trip, " +
      'get_timeline for its newest events, and get_event on the most interesting one. If it has ' +
      'an attachment URL, show it to me.',
  },
  {
    name: 'sixty-second-recap',
    title: 'The 60-second recap',
    description: "A tight recap of the whole trip so far.",
    build: () =>
      "Give me the 60-second recap of Mike's trip. Use get_trip for the shape (days, per-type " +
      'counts, distance), get_stays for where he lingered, and get_timeline for the highlights. ' +
      'One tight paragraph, chronological, no bullet points.',
  },
  {
    name: 'best-photo-of-day',
    title: 'Best photo of the day',
    description: "Pick the day's best photo and argue for it.",
    args: { day: 'Which day (YYYY-MM-DD or "today"); defaults to the most recent day' },
    build: ({ day }) =>
      `Pick Mike's best photo of ${day ?? 'the most recent day'} and tell me why you think he ` +
      'took it. Use get_timeline with types ["photo"], look at captions, timing, and where each ' +
      'was taken (get_event gives you the image URL). Defend your choice like a gallery curator.',
  },
  {
    name: 'nature-documentary',
    title: 'Nature documentary',
    description: 'Narrate a day like a nature documentary. Mike is the wildlife.',
    args: { day: 'Which day to narrate (YYYY-MM-DD); defaults to the most recent day' },
    build: ({ day }) =>
      `Narrate Mike's ${day ?? 'most recent full day'} like a nature documentary. He is the ` +
      'wildlife. Use get_timeline for his movements and captures, get_stays for grazing and ' +
      'resting behavior, and get_route to describe the migration. Attenborough voice, present ' +
      'tense, gentle awe at mundane decisions.',
  },
  {
    name: 'noir-detective',
    title: 'Noir detective',
    description: 'Reconstruct an afternoon strictly from the evidence.',
    args: { day: 'Which day to investigate (YYYY-MM-DD); defaults to the most recent day' },
    build: ({ day }) =>
      `You're a noir detective. Reconstruct Mike's ${day ?? 'most recent'} afternoon strictly ` +
      'from the evidence: timestamps, positions, one suspicious coffee shop. Use get_timeline ' +
      'and get_stays; cite exact times like case-file entries. Never speculate without flagging ' +
      'it as speculation. It was raining, probably.',
  },
  {
    name: 'longest-dwell',
    title: 'Where did he linger?',
    description: 'The longest dwell and everything captured there.',
    build: () =>
      'Where did Mike dwell longest, and what did he capture there? Use get_stays for the ' +
      'longest dwell, then get_timeline around that window for the notes and photos he took ' +
      'while parked. What kept him there — tell me a story that fits the evidence.',
  },
  {
    name: 'quiz-me',
    title: 'Quiz me',
    description: 'Caption → guess the neighborhood. Three rounds, scored.',
    args: { rounds: 'Number of rounds (default 3)' },
    build: ({ rounds }) =>
      `Quiz me: read me a caption from Mike's trip, I guess the neighborhood. ${rounds ?? '3'} ` +
      'rounds, keep score. Use get_timeline to pick varied captioned events and where_at or the ' +
      'event coordinates to judge my guesses. Be a fair but theatrical host; reveal the answer ' +
      'with one extra detail I could not have known.',
  },
]

#!/usr/bin/env npx tsx
/**
 * just diagrams [name ...] [--out <folder>]
 *
 * Renders the Mermaid sources in docs/diagrams/src to SVGs of the same name in
 * docs/diagrams, or in <folder>. Two renders of one source give the same bytes:
 *
 * - Mermaid draws a frame behind every icon with rough.js, in the classic look
 *   too, where the roughness is 0. rough.js still places each curve's control
 *   points with Math.random unless the config gives it a seed, `handDrawnSeed`.
 * - Iconify names every id inside an icon (gradients, clip paths) `IconifyId`
 *   followed by the clock, a random number and a counter, and Mermaid offers no
 *   setting for the prefix. The ids are renamed icon-1, icon-2 and so on, in
 *   order of first appearance, with every reference to them.
 * - mmdc, Mermaid, the ELK layout, Puppeteer (which picks the Chromium build)
 *   and the icon set are pinned, since a new version of any of them can move
 *   the layout or redraw an icon.
 */
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** The npm packages that render a diagram: mmdc and the versions it runs with. */
export const RENDERER = [
  '@mermaid-js/mermaid-cli@11.16.0',
  '@mermaid-js/layout-elk@0.2.2',
  'mermaid@11.17.2',
  'puppeteer@25.19.0',
] as const

/** The Iconify "logos" set, as mmdc's `--iconPacksNamesAndUrls` takes it. */
export const ICON_SET = 'logos#https://unpkg.com/@iconify-json/logos@1.2.21/icons.json'

/** Mermaid config for every diagram. A diagram's own `%%{init}%%` adds to it. */
export const MERMAID_CONFIG = { handDrawnSeed: 1 }

const DIAGRAMS = fileURLToPath(new URL('../../docs/diagrams/', import.meta.url))

/** Iconify's ids: the clock and a random number in hex, then a decimal counter. */
const ICONIFY_ID = /IconifyId[0-9a-f]+/g

/** The placeholder Mermaid draws for an icon it cannot find or load: a blue square with a question mark. */
const QUESTION_MARK = /<rect width="80" height="80" style="fill: #087ebf; stroke-width: 0px;"\/>/

/**
 * Renames Iconify's ids icon-1, icon-2 and so on in order of first appearance.
 * Each id and every reference to it (`url(#…)`, `href="#…"`, `xlink:href="#…"`,
 * an animation's `begin="….end"`) is one occurrence of the same token, so one
 * pass renames them together. The match is greedy, so an id is never taken for
 * the start of a longer one.
 */
export function renumberIconIds(svg: string): string {
  const renamed = new Map<string, string>()
  return svg.replace(ICONIFY_ID, (id) => {
    let name = renamed.get(id)
    if (name === undefined) {
      name = `icon-${renamed.size + 1}`
      renamed.set(id, name)
    }
    return name
  })
}

/** True when Mermaid drew its question mark in place of an icon. */
export function hasMissingIcon(svg: string): boolean {
  return QUESTION_MARK.test(svg)
}

export interface DiagramArgs {
  /** Diagrams to render, by name, file name or path in the sources folder; every diagram when empty. */
  names: string[]
  /** Folder to write the SVGs to, in place of docs/diagrams. */
  out?: string
}

export function parseArgs(argv: string[]): DiagramArgs {
  const args: DiagramArgs = { names: [] }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!
    if (arg === '--out') {
      const folder = argv[++i]
      if (folder === undefined) throw new Error('--out needs a folder')
      args.out = folder
    } else if (arg.startsWith('-')) {
      throw new Error(`unknown argument: ${arg}`)
    } else {
      args.names.push(arg)
    }
  }
  return args
}

/** Arguments to `npx` that render `input` to `output`. */
export function mmdcArgs({ input, output, config }: { input: string; output: string; config: string }): string[] {
  return [
    '-y',
    ...RENDERER.flatMap((spec) => ['-p', spec]),
    'mmdc',
    '--quiet',
    '--configFile',
    config,
    '--input',
    input,
    '--output',
    output,
    '--iconPacksNamesAndUrls',
    ICON_SET,
  ]
}

/** `path` with its symbolic links resolved (macOS's /tmp is one), or as given when it does not exist. */
async function realpathOr(path: string): Promise<string> {
  return realpath(path).catch(() => path)
}

/** Runs npx with the terminal attached, so the first run's downloads show. */
function npx(args: string[]): Promise<void> {
  return new Promise((done, fail) => {
    const child = spawn('npx', args, { stdio: ['ignore', 'inherit', 'inherit'] })
    child.on('error', fail)
    child.on('exit', (code, signal) => {
      if (code === 0) done()
      else fail(new Error(`mmdc exited with ${signal ?? `code ${code}`}`))
    })
  })
}

export interface DiagramDeps {
  /** Runs npx with these arguments. */
  render?: (args: string[]) => Promise<void>
  out?: (line: string) => void
  /** Folder of the `.mmd` sources. */
  sources?: string
  /** Folder of the SVGs, when `--out` is not given. */
  target?: string
}

/** Renders the diagrams and returns the SVG files it wrote. */
export async function runDiagrams(argv: string[], deps: DiagramDeps = {}): Promise<string[]> {
  const args = parseArgs(argv)
  const render = deps.render ?? npx
  const out = deps.out ?? console.log
  const sources = deps.sources ?? join(DIAGRAMS, 'src')
  const target = args.out === undefined ? (deps.target ?? DIAGRAMS) : resolve(args.out)

  const available = (await readdir(sources))
    .filter((file) => file.endsWith('.mmd'))
    .map((file) => basename(file, '.mmd'))
    .sort()
  const sourcesFolder = await realpath(sources)
  for (const arg of args.names) {
    // A path is taken only inside the sources folder, where its base name names the file it points to.
    if (basename(arg) !== arg && (await realpathOr(dirname(resolve(arg)))) !== sourcesFolder) {
      throw new Error(`${arg} is outside ${sources}; name a diagram in that folder`)
    }
  }
  const names = args.names.length === 0 ? available : args.names.map((name) => basename(name, '.mmd'))
  for (const name of names) {
    if (!available.includes(name)) {
      throw new Error(`no source for ${name} in ${sources}; the diagrams are ${available.join(', ')}`)
    }
  }

  await mkdir(target, { recursive: true })
  const scratch = await mkdtemp(join(tmpdir(), 'wos-diagrams-'))
  try {
    const config = join(scratch, 'mermaid-config.json')
    await writeFile(config, JSON.stringify(MERMAID_CONFIG))
    const written: string[] = []
    for (const name of names) {
      const rendered = join(scratch, `${name}.svg`)
      try {
        await render(mmdcArgs({ input: join(sources, `${name}.mmd`), output: rendered, config }))
      } catch (err) {
        throw new Error(`${name}: ${err instanceof Error ? err.message : String(err)}`)
      }
      const svg = await readFile(rendered, 'utf8')
      if (hasMissingIcon(svg)) {
        throw new Error(
          `${name}: an icon did not load and was drawn as a question mark. ` +
            `Check the icon names in ${join(sources, `${name}.mmd`)}, and that unpkg.com can be reached`,
        )
      }
      const file = join(target, `${name}.svg`)
      await writeFile(file, renumberIconIds(svg))
      out(`wrote ${file}`)
      written.push(file)
    }
    return written
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

const invokedDirectly = process.argv[1]?.endsWith('diagrams.ts')
if (invokedDirectly) {
  runDiagrams(process.argv.slice(2)).catch((err) => {
    console.error(err instanceof Error ? err.message : err)
    process.exitCode = 1
  })
}

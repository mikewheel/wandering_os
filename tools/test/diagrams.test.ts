import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  ICON_SET,
  MERMAID_CONFIG,
  RENDERER,
  hasMissingIcon,
  mmdcArgs,
  parseArgs,
  renumberIconIds,
  runDiagrams,
} from '../src/diagrams.js'

/**
 * Two icon nodes as Mermaid writes them. Iconify names each id after the clock
 * and a random number, then a counter that runs in the order the icons finished
 * loading, which can differ from their order in the file.
 */
function twoIcons(prefix: string, first: number, second: number): string {
  const a = `${prefix}${first}`
  const b = `${prefix}${second}`
  return (
    '<svg id="my-svg" xmlns="http://www.w3.org/2000/svg">' +
    '<g class="icon-shape default" id="my-svg-flowchart-fn-16">' +
    `<svg viewBox="0 0 256 256"><defs><linearGradient id="${a}" x1="0%"><stop offset="0%" stop-color="#c8511b"/></linearGradient></defs>` +
    `<path fill="url(#${a})" d="M0 0h256v256H0z"/></svg></g>` +
    '<g class="icon-shape default" id="my-svg-flowchart-s3-18">' +
    `<svg viewBox="0 0 256 256"><defs><radialGradient id="${b}"/></defs>` +
    `<path fill="url(#${b})" d="M0 0h256v256H0z"/></svg></g>` +
    '</svg>'
  )
}

/** Ids that `url(#…)`, `href="#…"` and `xlink:href="#…"` point at. */
function references(svg: string): string[] {
  return [...svg.matchAll(/url\((?:&quot;)?#([^)&]+)(?:&quot;)?\)|href="#([^"]+)"/g)].map(
    (match) => match[1] ?? match[2]!,
  )
}

function definedIds(svg: string): Set<string> {
  return new Set([...svg.matchAll(/\sid="([^"]+)"/g)].map((match) => match[1]!))
}

/** The placeholder Mermaid draws for an icon it cannot load, as mmdc writes it. */
const QUESTION_MARK =
  '<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48" viewBox="0 0 80 80"><g>' +
  '<rect width="80" height="80" style="fill: #087ebf; stroke-width: 0px;"/>' +
  '<text transform="translate(21.16 64.67)" style="fill: #fff; font-family: ArialMT, Arial; font-size: 67.75px;">' +
  '<tspan x="0" y="0">?</tspan></text></g></svg>'

describe('renumberIconIds', () => {
  it('numbers the ids in order of first appearance, whatever order Iconify counted them in', () => {
    const renumbered = renumberIconIds(twoIcons('IconifyId1a29ff60fd8c2a00', 5, 2))
    expect(renumbered).toBe(twoIcons('icon-', 1, 2))
  })

  it('gives two renders of one diagram the same ids', () => {
    const first = renumberIconIds(twoIcons('IconifyId1a28cb9814cbf315', 1, 0))
    const second = renumberIconIds(twoIcons('IconifyId1a29ff62c30b22b1f', 0, 1))
    expect(second).toBe(first)
  })

  it('rewrites every kind of reference along with its id', () => {
    const p = 'IconifyId1a29ff60fd8c2a00'
    const svg =
      `<svg><defs><clipPath id="${p}0"><rect/></clipPath><mask id="${p}1"/>` +
      `<linearGradient id="${p}2"/><path id="${p}3"/></defs>` +
      `<g clip-path="url(#${p}0)" mask="url(#${p}1)"><rect style="fill: url(&quot;#${p}2&quot;);"/>` +
      `<use href="#${p}3"/><use xlink:href="#${p}3"/><animate begin="${p}3.end"/></g></svg>`

    const renumbered = renumberIconIds(svg)

    expect(renumbered).toBe(
      '<svg><defs><clipPath id="icon-1"><rect/></clipPath><mask id="icon-2"/>' +
        '<linearGradient id="icon-3"/><path id="icon-4"/></defs>' +
        '<g clip-path="url(#icon-1)" mask="url(#icon-2)"><rect style="fill: url(&quot;#icon-3&quot;);"/>' +
        '<use href="#icon-4"/><use xlink:href="#icon-4"/><animate begin="icon-4.end"/></g></svg>',
    )
    expect(references(renumbered)).toEqual(['icon-1', 'icon-2', 'icon-3', 'icon-4', 'icon-4'])
    for (const id of references(renumbered)) expect(definedIds(renumbered)).toContain(id)
  })

  it('keeps apart ids where one is the start of another', () => {
    const p = 'IconifyId1a29ff60fd8c2a00'
    const svg = `<a id="${p}1"/><b id="${p}10"/><c fill="url(#${p}10)"/><d fill="url(#${p}1)"/>`
    expect(renumberIconIds(svg)).toBe(
      '<a id="icon-1"/><b id="icon-2"/><c fill="url(#icon-2)"/><d fill="url(#icon-1)"/>',
    )
  })

  it('leaves an SVG without icons as it is, and changes nothing the second time', () => {
    const sequence = '<svg id="my-svg"><g><rect class="actor"/><use href="#my-svg-arrowhead"/></g></svg>'
    expect(renumberIconIds(sequence)).toBe(sequence)
    const once = renumberIconIds(twoIcons('IconifyId1a29ff60fd8c2a00', 3, 4))
    expect(renumberIconIds(once)).toBe(once)
  })
})

describe('hasMissingIcon', () => {
  it('finds the question mark Mermaid draws for an icon it could not load', () => {
    expect(hasMissingIcon(`<svg><g><g>${QUESTION_MARK}</g></g></svg>`)).toBe(true)
  })

  it('passes a diagram whose icons all loaded', () => {
    expect(hasMissingIcon(twoIcons('IconifyId1a29ff60fd8c2a00', 0, 1))).toBe(false)
  })
})

describe('parseArgs', () => {
  it('takes diagram names and an output folder', () => {
    expect(parseArgs([])).toEqual({ names: [] })
    expect(parseArgs(['stack-bus', 'test-map.mmd'])).toEqual({ names: ['stack-bus', 'test-map.mmd'] })
    expect(parseArgs(['--out', '/tmp/a', 'stack-bus'])).toEqual({ names: ['stack-bus'], out: '/tmp/a' })
  })

  it('refuses an unknown flag and --out without a folder', () => {
    expect(() => parseArgs(['--check'])).toThrow('unknown argument: --check')
    expect(() => parseArgs(['--out'])).toThrow('--out needs a folder')
  })
})

describe('mmdcArgs', () => {
  it('pins every package that changes the output to an exact version', () => {
    expect(RENDERER.length).toBeGreaterThan(0)
    for (const spec of RENDERER) expect(spec).toMatch(/^(@[a-z-]+\/)?[a-z-]+@\d+\.\d+\.\d+$/)
    expect(RENDERER.map((spec) => spec.slice(0, spec.lastIndexOf('@')))).toEqual([
      '@mermaid-js/mermaid-cli',
      '@mermaid-js/layout-elk',
      'mermaid',
      'puppeteer',
    ])
    expect(ICON_SET).toMatch(/^logos#https:\/\/unpkg\.com\/@iconify-json\/logos@\d+\.\d+\.\d+\/icons\.json$/)
  })

  it('runs mmdc from those packages with the config and the icon set', () => {
    const args = mmdcArgs({ input: 'in.mmd', output: 'out.svg', config: 'config.json' })
    expect(args).toEqual([
      '-y',
      ...RENDERER.flatMap((spec) => ['-p', spec]),
      'mmdc',
      '--quiet',
      '--configFile',
      'config.json',
      '--input',
      'in.mmd',
      '--output',
      'out.svg',
      '--iconPacksNamesAndUrls',
      ICON_SET,
    ])
  })

  it('seeds the frames that Mermaid draws behind every icon', () => {
    // rough.js draws the frames and takes a seed of 0 to mean Math.random.
    expect(MERMAID_CONFIG.handDrawnSeed).toBeGreaterThan(0)
  })
})

describe('runDiagrams', () => {
  let root: string
  let sources: string
  let target: string
  /** The npx arguments of each render, and the config each one read. */
  let renders: { args: string[]; config: unknown }[]
  let lines: string[]
  let random: number

  /** Stands in for mmdc: writes `svg(source)` with a new random id prefix each time. */
  const fakeRender =
    (svg: (prefix: string, source: string) => string = (prefix) => twoIcons(prefix, 1, 0)) =>
    async (args: string[]): Promise<void> => {
      const after = (flag: string): string => args[args.indexOf(flag) + 1]!
      renders.push({ args, config: JSON.parse(await readFile(after('--configFile'), 'utf8')) })
      random += 0x1f3a5
      const prefix = `IconifyId1a29ff6${random.toString(16)}`
      await writeFile(after('--output'), svg(prefix, await readFile(after('--input'), 'utf8')))
    }

  const deps = (render = fakeRender()) => ({ render, out: (line: string) => lines.push(line), sources, target })

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'wos-diagrams-test-'))
    sources = join(root, 'src')
    target = join(root, 'diagrams')
    await mkdir(sources)
    await mkdir(target)
    await writeFile(join(sources, 'stack-bus.mmd'), 'flowchart TB\n  bus\n')
    await writeFile(join(sources, 'ai-mcp.mmd'), 'flowchart TB\n  mcp\n')
    await writeFile(join(sources, 'README.txt'), 'not a diagram\n')
    renders = []
    lines = []
    random = 0x3c0
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('renders every source to an SVG of the same name, with the icon ids renumbered', async () => {
    const written = await runDiagrams([], deps())

    expect(written).toEqual([join(target, 'ai-mcp.svg'), join(target, 'stack-bus.svg')])
    expect((await readdir(target)).sort()).toEqual(['ai-mcp.svg', 'stack-bus.svg'])
    expect(await readFile(join(target, 'stack-bus.svg'), 'utf8')).toBe(twoIcons('icon-', 1, 2))
    expect(renders.map(({ args }) => args[args.indexOf('--input') + 1])).toEqual([
      join(sources, 'ai-mcp.mmd'),
      join(sources, 'stack-bus.mmd'),
    ])
    expect(lines).toEqual([`wrote ${join(target, 'ai-mcp.svg')}`, `wrote ${join(target, 'stack-bus.svg')}`])
  })

  it('writes the same bytes on every run', async () => {
    const first = join(root, 'first')
    const second = join(root, 'second')
    await runDiagrams(['--out', first], deps())
    await runDiagrams(['--out', second], deps())

    for (const name of ['ai-mcp.svg', 'stack-bus.svg']) {
      expect(await readFile(join(second, name))).toEqual(await readFile(join(first, name)))
    }
  })

  it('renders only the diagrams named, by name, file name or path', async () => {
    const written = await runDiagrams(['stack-bus.mmd', join(sources, 'ai-mcp.mmd')], deps())
    expect(written).toEqual([join(target, 'stack-bus.svg'), join(target, 'ai-mcp.svg')])

    renders = []
    await runDiagrams(['stack-bus'], deps())
    expect(renders).toHaveLength(1)

    expect(await runDiagrams([relative(process.cwd(), join(sources, 'ai-mcp.mmd'))], deps())).toEqual([
      join(target, 'ai-mcp.svg'),
    ])
  })

  it('refuses a name without a source and renders nothing', async () => {
    await expect(runDiagrams(['stack-bus', 'stack-nope'], deps())).rejects.toThrow(
      'no source for stack-nope in ' + sources + '; the diagrams are ai-mcp, stack-bus',
    )
    expect(renders).toEqual([])
  })

  it('refuses a source outside the sources folder, even one named like a diagram, and renders nothing', async () => {
    const copy = join(root, 'try', 'stack-bus.mmd')
    await mkdir(dirname(copy))
    await writeFile(copy, 'flowchart LR\n  bus\n')

    await expect(runDiagrams(['ai-mcp', copy], deps())).rejects.toThrow(
      `${copy} is outside ${sources}; name a diagram in that folder`,
    )
    await expect(runDiagrams([relative(process.cwd(), copy)], deps())).rejects.toThrow(`is outside ${sources}`)
    expect(renders).toEqual([])
  })

  it('writes to the --out folder, creating it, and leaves the docs alone', async () => {
    const out = join(root, 'scratch', 'a')
    expect(await runDiagrams(['--out', out, 'ai-mcp'], deps())).toEqual([join(out, 'ai-mcp.svg')])
    expect(await readdir(out)).toEqual(['ai-mcp.svg'])
    expect(await readdir(target)).toEqual([])
  })

  it('renders with the pinned packages, the seed and the pinned icon set', async () => {
    await runDiagrams(['ai-mcp'], deps())

    const [{ args, config }] = renders as [{ args: string[]; config: unknown }]
    expect(args).toEqual(
      mmdcArgs({
        input: join(sources, 'ai-mcp.mmd'),
        output: args[args.indexOf('--output') + 1]!,
        config: args[args.indexOf('--configFile') + 1]!,
      }),
    )
    expect(config).toEqual(MERMAID_CONFIG)
  })

  it('fails on an icon drawn as a question mark, before writing that diagram', async () => {
    const render = fakeRender((prefix, source) =>
      source.includes('bus') ? `<svg>${QUESTION_MARK}</svg>` : twoIcons(prefix, 0, 1),
    )

    await expect(runDiagrams([], deps(render))).rejects.toThrow(
      'stack-bus: an icon did not load and was drawn as a question mark',
    )
    expect(await readdir(target)).toEqual(['ai-mcp.svg'])
  })

  it('removes its temporary folder, also after a failed render', async () => {
    const failing = async (args: string[]): Promise<void> => {
      await fakeRender()(args)
      throw new Error('mmdc exited with code 1')
    }

    await expect(runDiagrams(['ai-mcp'], deps(failing))).rejects.toThrow('ai-mcp: mmdc exited with code 1')

    const output = renders[0]!.args[renders[0]!.args.indexOf('--output') + 1]!
    expect(existsSync(dirname(output))).toBe(false)
  })
})

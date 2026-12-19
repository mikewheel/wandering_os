import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import sharp from 'sharp'
import { importPhotos, prepareUploads, scanFolder } from '../src/import-photos.js'

const onPath = (command: string): boolean => {
  try {
    execFileSync('which', [command], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

describe.skipIf(!onPath('exiftool'))('photos are converted before anything is posted', () => {
  let folder: string
  let uploads: string
  const fetchSpy = vi.fn()

  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), 'wos import ')) // a space, as in "Maine 2024"
    uploads = await mkdtemp(join(tmpdir(), 'wos-uploads-'))
    vi.stubGlobal('fetch', fetchSpy)
    vi.spyOn(console, 'log').mockImplementation(() => {})
    fetchSpy.mockReset()
  })
  afterEach(async () => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    await rm(folder, { recursive: true, force: true })
    await rm(uploads, { recursive: true, force: true })
  })

  /** A 300x200 picture, red on the left, stored with the "rotate 90 degrees" flag phones use. */
  const portraitJpeg = async (name: string): Promise<string> => {
    const red = await sharp({
      create: { width: 150, height: 200, channels: 3, background: '#ff0000' },
    }).png().toBuffer()
    const file = join(folder, name)
    await sharp({ create: { width: 300, height: 200, channels: 3, background: '#0000ff' } })
      .composite([{ input: red, left: 0, top: 0 }])
      .jpeg({ quality: 95 })
      .toFile(file)
    execFileSync('exiftool', [
      '-q', '-overwrite_original', '-n', '-Orientation=6',
      '-DateTimeOriginal=2023:09:14 10:23:45', '-OffsetTimeOriginal=+02:00', file,
    ])
    return file
  }

  it.skipIf(!onPath('sips'))('converts an iPhone HEIC photo upright', async () => {
    const jpeg = await portraitJpeg('source.jpg')
    execFileSync('sips', ['-s', 'format', 'heic', jpeg, '--out', join(folder, 'IMG_0001.HEIC')], {
      stdio: 'ignore',
    })
    await rm(jpeg)

    const [photo] = await scanFolder(folder)
    expect(photo!.createdAt).toBe('2023-09-14T08:23:45.000Z')
    expect(await prepareUploads([photo!], uploads)).toEqual([])

    const { data, info } = await sharp(await readFile(join(uploads, `${photo!.eventId}.jpg`)))
      .raw()
      .toBuffer({ resolveWithObject: true })
    expect([info.width, info.height]).toEqual([200, 300])
    const red = (y: number) => data[(y * info.width + 100) * 3]!
    expect(red(20)).toBeGreaterThan(200) // the red half is on top
    expect(red(280)).toBeLessThan(50)
  })

  it('sends nothing when one photo cannot be read', async () => {
    const broken = await portraitJpeg('broken.jpg')
    await portraitJpeg('fine.jpg')
    const bytes = await readFile(broken)
    // keep the header and EXIF, lose the picture
    await writeFile(broken, bytes.subarray(0, bytes.indexOf(Buffer.from([0xff, 0xda]))))

    await expect(
      importPhotos([folder, '--name', 'Maine 2024', '--endpoint', 'https://example.test', '--token', 't']),
    ).rejects.toThrow(/broken\.jpg[\s\S]*Nothing was sent/)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('uploads the converted files and cleans up', async () => {
    await portraitJpeg('fine.jpg')
    const types: string[] = []
    let attachment: File | undefined
    fetchSpy.mockImplementation(async (_url: unknown, init: RequestInit) => {
      const form = init.body as FormData
      types.push((JSON.parse(form.get('event') as string) as { type: string }).type)
      attachment = (form.get('attachment') as File | null) ?? attachment
      return new Response('{}', { status: 202 })
    })
    const before = new Set(execFileSync('ls', [tmpdir()]).toString().split('\n'))
    await importPhotos([folder, '--name', 'Maine 2024', '--endpoint', 'https://example.test', '--token', 't'])

    expect(types).toEqual(['trip_start', 'photo', 'trip_end'])
    expect(attachment?.name).toBe('fine.jpg')
    expect((await sharp(Buffer.from(await attachment!.arrayBuffer())).metadata()).height).toBe(300)
    const left = execFileSync('ls', [tmpdir()])
      .toString()
      .split('\n')
      .filter((name) => name.startsWith('wos-import-uploads-') && !before.has(name))
    expect(left).toEqual([])
    expect(existsSync(join(folder, 'fine.jpg'))).toBe(true)
  })
})

describe('just passes arguments with spaces through', () => {
  it.skipIf(!onPath('just'))('keeps a quoted trip name in one piece', () => {
    const justfile = new URL('../../justfile', import.meta.url).pathname
    const out = execFileSync(
      'bash',
      ['-c', `just --justfile '${justfile}' import-photos '/no/such folder' --name 'Iceland 2023' 2>&1 || true`],
      { cwd: new URL('../..', import.meta.url).pathname },
    ).toString()
    expect(out).toContain('/no/such folder')
    expect(out).not.toContain('unexpected extra argument')
  }, 30_000)
})

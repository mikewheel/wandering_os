import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from './harness'

const specsDir = dirname(fileURLToPath(import.meta.url))

test('expected failure: a native dialog box fails the test that opened it', async ({ page }) => {
  // Only the harness can fail this test: the body asserts nothing, and the
  // harness checks for native boxes after it. Reporters mark the test as
  // failed and count it as passed.
  test.fail()
  await page.goto('/?trip=fixtures/sf-archived')
  await page.evaluate(() => confirm('Hide this trip?'))
})

test('every spec takes its test from the harness', () => {
  const specs = readdirSync(specsDir).filter((name) => name.endsWith('.spec.ts'))
  expect(specs.length).toBeGreaterThan(1)
  for (const name of specs) {
    const source = readFileSync(join(specsDir, name), 'utf8')
    expect(source, name).toMatch(/import \{[^}]*\btest\b[^}]*\} from '\.\/harness'/)
    expect(source, name).not.toMatch(/import \{[^}]*\btest\b[^}]*\} from '@playwright\/test'/)
  }
})

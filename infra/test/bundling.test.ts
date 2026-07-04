import { describe, expect, it } from 'vitest'
import { sharpLinuxBundling } from '../lib/bundling.js'

/**
 * sharp ships per-platform native binaries (@img/sharp-<os>-<cpu>). A deploy
 * from a mac used to stage darwin binaries into the Lambda asset, crashing
 * every sharp-using function at init ("Could not load the sharp module using
 * the linux-x64 runtime"). sharpLinuxBundling() pins the staged install to
 * the Lambda target (linux/x64/glibc) regardless of deploy host, and fails
 * the bundling step outright if the linux binary did not land.
 */
describe('sharpLinuxBundling (deploy-host-independent sharp)', () => {
  const base = {
    format: 'esm' as never,
    target: 'node22',
    sourceMap: true,
    mainFields: ['module', 'main'],
    banner: 'b',
  }

  it('preserves the base bundling options', () => {
    const bundling = sharpLinuxBundling(base)
    expect(bundling.target).toBe('node22')
    expect(bundling.sourceMap).toBe(true)
    expect(bundling.mainFields).toEqual(['module', 'main'])
    expect(bundling.banner).toBe('b')
  })

  it('adds sharp to nodeModules exactly once', () => {
    expect(sharpLinuxBundling(base).nodeModules).toEqual(['sharp'])
    expect(
      sharpLinuxBundling({ ...base, nodeModules: ['sharp', 'other'] }).nodeModules,
    ).toEqual(['sharp', 'other'])
  })

  it('writes the Lambda platform overrides before the staged npm install', () => {
    const hooks = sharpLinuxBundling(base).commandHooks!
    const cmds = hooks.beforeInstall('/in', '/out')
    expect(cmds).toHaveLength(1)
    expect(cmds[0]).toContain('/out/.npmrc')
    for (const line of ['os=linux', 'cpu=x64', 'libc=glibc']) {
      expect(cmds[0]).toContain(line)
    }
  })

  it('fails the bundle if the linux-x64 sharp binary did not land', () => {
    const hooks = sharpLinuxBundling(base).commandHooks!
    const cmds = hooks.afterBundling('/in', '/out')
    expect(cmds.some((c) => c.includes('node_modules/@img/sharp-linux-x64'))).toBe(true)
  })

  it('leaves beforeBundling a no-op', () => {
    const hooks = sharpLinuxBundling(base).commandHooks!
    expect(hooks.beforeBundling('/in', '/out')).toEqual([])
  })
})

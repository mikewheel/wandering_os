import type { BundlingOptions } from 'aws-cdk-lib/aws-lambda-nodejs'

/**
 * Deploy-host-independent bundling for Lambdas that use sharp.
 *
 * sharp >= 0.33 resolves its native binaries via per-platform optional
 * dependencies (@img/sharp-<os>-<cpu>). CDK's `nodeModules` escape hatch
 * npm-installs the package into the staged asset — on a mac that stages
 * darwin binaries, and the function then dies at init on Lambda's
 * linux-x64 runtime ("Could not load the sharp module…", every event
 * retried into the DLT). CI deploys from ubuntu masked this; local
 * `bootstrap/deploy-backend.sh` runs hit it.
 *
 * Fix: write npm platform overrides (.npmrc: os/cpu/libc) into the staging
 * directory BEFORE CDK's one staged install, so the same locked versions
 * resolve to the Lambda target on any deploy host — then hard-fail the
 * bundle if the linux binary didn't land, so a regression breaks the
 * deploy instead of production.
 */
export function sharpLinuxBundling(base: BundlingOptions): BundlingOptions {
  return {
    ...base,
    nodeModules: [...new Set(['sharp', ...(base.nodeModules ?? [])])],
    commandHooks: {
      beforeBundling: (): string[] => [],
      beforeInstall: (_inputDir: string, outputDir: string): string[] => [
        `printf 'os=linux\\ncpu=x64\\nlibc=glibc\\n' > "${outputDir}/.npmrc"`,
      ],
      afterBundling: (_inputDir: string, outputDir: string): string[] => [
        // Deploy-time guard: no linux sharp binary -> fail the bundle.
        `test -d "${outputDir}/node_modules/@img/sharp-linux-x64" || { echo 'sharp linux-x64 binary missing from bundle (deploy-host bundling bug)' >&2; exit 1; }`,
      ],
    },
  }
}

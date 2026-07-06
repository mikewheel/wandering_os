import type { BundlingOptions } from 'aws-cdk-lib/aws-lambda-nodejs'

/**
 * Pins the staged sharp install to the Lambda target (linux/x64/glibc) on any
 * deploy host, and fails the bundle if the linux binary is missing. History:
 * infra/README.md (Lambda bundling).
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

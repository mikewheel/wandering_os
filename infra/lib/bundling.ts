import * as lambda from 'aws-cdk-lib/aws-lambda'
import type { BundlingOptions } from 'aws-cdk-lib/aws-lambda-nodejs'

/**
 * The Node.js runtime of every function of the project. CDK compiles each
 * bundle for the runtime of its function, so no stack sets an esbuild target.
 */
export const NODE_RUNTIME = lambda.Runtime.NODEJS_26_X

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

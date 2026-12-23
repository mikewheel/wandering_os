import type { Construct } from 'constructs'
import * as logs from 'aws-cdk-lib/aws-logs'

/**
 * Explicit λ log group with bounded retention (PRD §16.6): without one,
 * Lambda auto-creates /aws/lambda/<name> on first invoke — never-expire and
 * outside CFN. The group is CDK-named (not /aws/lambda/*) so it can never
 * collide with a group an earlier invoke already created; the synth test
 * enforces one of these on every λ.
 */
export function lambdaLogGroup(scope: Construct, id: string): logs.LogGroup {
  return new logs.LogGroup(scope, id, { retention: logs.RetentionDays.ONE_MONTH })
}

/**
 * What Lambda and its Node.js runtime write when a run fails outside the
 * function's own logging: it ran out of time, the handler threw, the module
 * does not load (`Init Error` on Node.js 26, `Uncaught Exception` on 22), or
 * the process ended, such as for want of memory. These lines carry no `level`.
 */
export const FAILED_RUN_LINES = ['Task timed out', 'Invoke Error', 'Init Error', 'Uncaught Exception', 'Runtime exited']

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

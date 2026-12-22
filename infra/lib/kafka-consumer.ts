import { Duration } from 'aws-cdk-lib'
import { Construct } from 'constructs'
import * as lambda from 'aws-cdk-lib/aws-lambda'
import { NodejsFunction, OutputFormat } from 'aws-cdk-lib/aws-lambda-nodejs'
import { sharpLinuxBundling } from './bundling.js'
import { lambdaLogGroup } from './logging.js'
import * as sqs from 'aws-cdk-lib/aws-sqs'
import * as iam from 'aws-cdk-lib/aws-iam'
import type * as ec2 from 'aws-cdk-lib/aws-ec2'
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch'
import * as cwactions from 'aws-cdk-lib/aws-cloudwatch-actions'
import type * as sns from 'aws-cdk-lib/aws-sns'
import type * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager'

export interface KafkaConsumerProps {
  /** entry file for the handler, e.g. services/archiver/src/handler.ts */
  entry: string
  handler?: string
  /** one ESM is created per topic (Kafka ESMs take exactly one topic each) */
  topics: string[]
  consumerGroupId: string
  bootstrapServers: string[]
  /** Confluent BASIC_AUTH secret with {username, password} keys */
  kafkaSecret: secretsmanager.ISecret
  /** on-failure destination (the operational stand-in for wos.events.dlt) */
  dlq: sqs.IQueue
  /** notified when the consumer falls behind */
  alertTopic: sns.ITopic
  environment?: Record<string, string>
  batchSize?: number
  timeout?: Duration
  memorySize?: number
  enabled?: boolean
  /** graphMode=neptune runs the consumer inside the VPC */
  vpc?: ec2.IVpc
  /** packages with native binaries (e.g. sharp) — installed instead of bundled */
  nodeModules?: string[]
  /**
   * Bundle the AWS SDK at the version in package-lock.json. By default the
   * function uses the copy in the Lambda runtime, whose version AWS chooses.
   */
  bundleAwsSdk?: boolean
}

/**
 * A thin ESM consumer (PRD §5.5): NodejsFunction + a self-managed-Kafka event
 * source mapping with BASIC_AUTH (Confluent), failure destination on the DLT
 * queue, and an OffsetLag alarm. One invocation per partition at a time —
 * partition count = max parallelism (teaching note #3).
 */
export class KafkaConsumer extends Construct {
  readonly fn: NodejsFunction
  readonly esms: lambda.CfnEventSourceMapping[]
  readonly offsetLagAlarm: cloudwatch.Alarm

  constructor(scope: Construct, id: string, props: KafkaConsumerProps) {
    super(scope, id)

    this.fn = new NodejsFunction(this, 'Fn', {
      entry: props.entry,
      handler: props.handler ?? 'handler',
      runtime: lambda.Runtime.NODEJS_22_X,
      timeout: props.timeout ?? Duration.seconds(60),
      memorySize: props.memorySize ?? 512,
      environment: props.environment,
      vpc: props.vpc,
      logGroup: lambdaLogGroup(this, 'Logs'),
      bundling: (() => {
        const base = {
          format: OutputFormat.ESM,
          target: 'node22',
          sourceMap: true,
          // kafkajs is bundled; the AWS SDK v3 ships in the runtime unless
          // the consumer asks for its own copy
          mainFields: ['module', 'main'],
          banner:
            "import { createRequire } from 'module'; const require = createRequire(import.meta.url);",
          ...(props.nodeModules ? { nodeModules: props.nodeModules } : {}),
          ...(props.bundleAwsSdk ? { bundleAwsSDK: true } : {}),
        }
        // sharp needs its linux-x64 binaries staged regardless of deploy host
        return props.nodeModules?.includes('sharp') ? sharpLinuxBundling(base) : base
      })(),
    })

    props.kafkaSecret.grantRead(this.fn)
    props.dlq.grantSendMessages(this.fn)
    // ESM failure destinations are delivered by the Lambda service using the
    // function's execution role.
    this.fn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['sqs:SendMessage'],
        resources: [props.dlq.queueArn],
      }),
    )

    // Lambda identifies a self-managed-Kafka ESM by (endpoints, consumer
    // group) — NOT topic — so a reused group fails with AlreadyExists: one
    // mapping per topic, per-topic group suffix. See infra/docs/wos-bus-stack.md.
    this.esms = props.topics.map(
      (topic, index) =>
        new lambda.CfnEventSourceMapping(this, index === 0 ? 'Esm' : `Esm${index}`, {
          functionName: this.fn.functionName,
          topics: [topic],
          batchSize: props.batchSize ?? 100,
          startingPosition: 'TRIM_HORIZON',
          enabled: props.enabled ?? true,
          maximumBatchingWindowInSeconds: 2,
          selfManagedEventSource: {
            endpoints: { kafkaBootstrapServers: props.bootstrapServers },
          },
          selfManagedKafkaEventSourceConfig: {
            consumerGroupId:
              index === 0
                ? props.consumerGroupId
                : `${props.consumerGroupId}-${topic.split('.')[1] ?? index}`,
          },
          sourceAccessConfigurations: [
            { type: 'BASIC_AUTH', uri: props.kafkaSecret.secretArn },
          ],
          destinationConfig: { onFailure: { destination: props.dlq.queueArn } },
        }),
    )

    this.offsetLagAlarm = new cloudwatch.Alarm(this, 'OffsetLagAlarm', {
      alarmDescription: `${props.consumerGroupId} sustained consumer lag (PRD §16.6 #7)`,
      metric: new cloudwatch.Metric({
        namespace: 'AWS/Lambda',
        metricName: 'OffsetLag',
        dimensionsMap: { FunctionName: this.fn.functionName },
        statistic: 'Maximum',
        period: Duration.minutes(5),
      }),
      threshold: 1000,
      evaluationPeriods: 6,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    })
    this.offsetLagAlarm.addAlarmAction(new cwactions.SnsAction(props.alertTopic))
  }
}

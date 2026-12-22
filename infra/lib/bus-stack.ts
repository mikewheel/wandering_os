import { CfnOutput, Duration, Stack, type StackProps } from 'aws-cdk-lib'
import type { Construct } from 'constructs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager'
import * as sqs from 'aws-cdk-lib/aws-sqs'
import * as ssm from 'aws-cdk-lib/aws-ssm'
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch'
import * as cwactions from 'aws-cdk-lib/aws-cloudwatch-actions'
import { applyStandardTags } from './tags.js'
import { KafkaConsumer } from './kafka-consumer.js'
import type { WosConfig } from './config.js'
import type { CoreStack } from './core-stack.js'

const here = dirname(fileURLToPath(import.meta.url))
export const servicesDir = join(here, '..', '..', 'services')

export interface BusStackProps extends StackProps {
  config: WosConfig
  core: CoreStack
}

/**
 * WosBusStack (PRD §5.1/§5.2, kafkaMode=confluent): the Confluent credentials
 * secret, topic-name params, the DLT queue (operational stand-in for
 * `wos.events.dlt` — Lambda Kafka ESMs dead-letter to SQS/SNS/S3, not to a
 * Kafka topic), and the archiver consumer.
 *
 * Topics themselves (wos.events.v1 ×6, wos.derived.v1 ×3, wos.bot.jobs.v1 ×3)
 * are created in the Confluent console/CLI at signup — see docs/GETTING_STARTED.md.
 */
export class BusStack extends Stack {
  readonly kafkaSecret: secretsmanager.Secret
  readonly dlq: sqs.Queue
  readonly bootstrapServers: string[]
  readonly dltDepthAlarm: cloudwatch.Alarm
  readonly archiver: KafkaConsumer

  constructor(scope: Construct, id: string, props: BusStackProps) {
    super(scope, id, props)

    this.bootstrapServers = [props.config.confluentBootstrap]

    // {username, password} feed the ESM BASIC_AUTH; the produce λ reads the
    // same secret for its kafkajs SASL config. Fill after Confluent signup.
    this.kafkaSecret = new secretsmanager.Secret(this, 'ConfluentSecret', {
      description: 'Confluent Cloud API key/secret for wos topics',
      generateSecretString: {
        secretStringTemplate: JSON.stringify({ username: 'pending-confluent-api-key' }),
        generateStringKey: 'password',
        excludePunctuation: true,
      },
    })

    this.dlq = new sqs.Queue(this, 'EventsDlt', {
      queueName: 'wos-events-dlt',
      retentionPeriod: Duration.days(14),
      enforceSSL: true,
    })

    this.dltDepthAlarm = new cloudwatch.Alarm(this, 'DltDepthAlarm', {
      alarmDescription: 'wos.events.dlt depth ≥ 1 — poison message needs manual triage (PRD §5.5)',
      metric: this.dlq.metricApproximateNumberOfMessagesVisible({ period: Duration.minutes(5) }),
      threshold: 1,
      evaluationPeriods: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    })
    this.dltDepthAlarm.addAlarmAction(new cwactions.SnsAction(props.core.alertTopic))

    new ssm.StringParameter(this, 'BootstrapParam', {
      parameterName: '/wos/kafka/bootstrap',
      stringValue: props.config.confluentBootstrap,
    })

    // The archiver: first consumer group on the bus (PRD §5.5).
    this.archiver = new KafkaConsumer(this, 'Archiver', {
      entry: join(servicesDir, 'archiver', 'src', 'handler.ts'),
      topics: ['wos.events.v1'],
      consumerGroupId: 'wos-archiver',
      bootstrapServers: this.bootstrapServers,
      kafkaSecret: this.kafkaSecret,
      dlq: this.dlq,
      alertTopic: props.core.alertTopic,
      environment: {
        WOS_ARCHIVE_BUCKET: props.core.archiveBucket.bucketName,
        WOS_LEDGER_TABLE: props.core.ledgerTable.tableName,
      },
    })
    props.core.archiveBucket.grantWrite(this.archiver.fn)
    props.core.ledgerTable.grantWriteData(this.archiver.fn)

    new CfnOutput(this, 'KafkaSecretArn', { value: this.kafkaSecret.secretArn })
    new CfnOutput(this, 'DltQueueUrl', { value: this.dlq.queueUrl })

    applyStandardTags(this)
  }
}

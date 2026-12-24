import { Stack, type StackProps, CfnOutput } from 'aws-cdk-lib'
import type { Construct } from 'constructs'
import * as iam from 'aws-cdk-lib/aws-iam'
import * as logs from 'aws-cdk-lib/aws-logs'
import * as kda from 'aws-cdk-lib/aws-kinesisanalyticsv2'
import { applyStandardTags } from './tags.js'
import type { WosConfig } from './config.js'
import type { CoreStack } from './core-stack.js'
import type { BusStack } from './bus-stack.js'

export interface FlinkStackProps extends StackProps {
  config: WosConfig
  core: CoreStack
  bus: BusStack
}

/**
 * The MSF application name. Single source of truth: the api stack scopes its
 * live-control IAM to this name's ARN, and tools/bin/live-{up,down}.sh default
 * WOS_MSF_APP to the same string.
 */
export const MSF_APP_NAME = 'wos-stream-intelligence'

/**
 * WosFlinkStack (PRD §5.1/§11.2): the MSF application definition. The app is
 * **started only while a trip is live** — `just live-up` starts it (restoring
 * from the latest snapshot), `just live-down` stops it with a savepoint
 * (teaching note #5). Defining it costs $0; running it is ~$5.30/day
 * (2-KPU minimum, §16.3).
 */
export class FlinkStack extends Stack {
  readonly application: kda.CfnApplication

  constructor(scope: Construct, id: string, props: FlinkStackProps) {
    super(scope, id, props)

    const executionRole = new iam.Role(this, 'MsfExecutionRole', {
      assumedBy: new iam.ServicePrincipal('kinesisanalytics.amazonaws.com'),
    })
    const jarGrant = props.core.artifactsBucket.grantRead(executionRole)
    const secretGrant = props.bus.kafkaSecret.grantRead(executionRole)

    const logGroup = new logs.LogGroup(this, 'MsfLogs', {
      retention: logs.RetentionDays.TWO_WEEKS,
    })
    const logStream = logGroup.addStream('MsfStream')
    executionRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['logs:PutLogEvents', 'logs:DescribeLogGroups', 'logs:DescribeLogStreams'],
        resources: [logGroup.logGroupArn, `${logGroup.logGroupArn}:*`],
      }),
    )

    this.application = new kda.CfnApplication(this, 'App', {
      applicationName: MSF_APP_NAME,
      // The Flink version flink/build.gradle builds the JAR against. A synth
      // test and the Flink test RuntimeVersionTest fail when the two differ.
      runtimeEnvironment: 'FLINK-2_3',
      serviceExecutionRole: executionRole.roleArn,
      applicationConfiguration: {
        applicationCodeConfiguration: {
          codeContent: {
            s3ContentLocation: {
              bucketArn: props.core.artifactsBucket.bucketArn,
              fileKey: 'flink/wos-stream-intelligence-all.jar',
            },
          },
          codeContentType: 'ZIPFILE',
        },
        applicationSnapshotConfiguration: { snapshotsEnabled: true },
        flinkApplicationConfiguration: {
          parallelismConfiguration: {
            configurationType: 'CUSTOM',
            parallelism: 2,
            parallelismPerKpu: 1,
            autoScalingEnabled: false, // 2-KPU floor is the §16.3 cost model; no surprise scale-ups
          },
          checkpointConfiguration: { configurationType: 'DEFAULT' },
          monitoringConfiguration: {
            configurationType: 'CUSTOM',
            logLevel: 'INFO',
            metricsLevel: 'APPLICATION',
          },
        },
        environmentProperties: {
          propertyGroups: [
            {
              propertyGroupId: 'wos.flink',
              // Keys MUST match what JobConfig.java reads (bootstrap.servers,
              // source.topic, sink.topic, group.id, secret.arn). No SASL
              // values here: the job fetches {username,password} from the bus
              // secret at startup under its execution role (the grantRead
              // above) — same runtime-resolution pattern as the λ services,
              // so `just bootstrap-secrets` is the only credential step and
              // rotation never touches this stack.
              propertyMap: {
                'bootstrap.servers': props.config.confluentBootstrap,
                'source.topic': 'wos.events.v1',
                'sink.topic': 'wos.derived.v1',
                'group.id': 'wos-flink',
                'secret.arn': props.bus.kafkaSecret.secretArn,
              },
            },
          ],
        },
      },
    })

    // MSF validates S3 access to the JAR at application creation, and grants
    // materialize as a SEPARATE AWS::IAM::Policy resource the CfnApplication
    // doesn't implicitly depend on — without these the first deploy races the
    // policy attachment and fails with "unable to get the specified fileKey".
    jarGrant.applyBefore(this.application)
    secretGrant.applyBefore(this.application)

    new kda.CfnApplicationCloudWatchLoggingOption(this, 'AppLogging', {
      applicationName: this.application.ref,
      cloudWatchLoggingOption: {
        logStreamArn: `arn:aws:logs:${this.region}:${this.account}:log-group:${logGroup.logGroupName}:log-stream:${logStream.logStreamName}`,
      },
    })

    new CfnOutput(this, 'ApplicationName', { value: MSF_APP_NAME })

    applyStandardTags(this)
  }
}

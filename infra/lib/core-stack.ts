import { CfnOutput, Duration, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib'
import type { Construct } from 'constructs'
import * as s3 from 'aws-cdk-lib/aws-s3'
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb'
import * as ssm from 'aws-cdk-lib/aws-ssm'
import * as budgets from 'aws-cdk-lib/aws-budgets'
import * as ce from 'aws-cdk-lib/aws-ce'
import * as sns from 'aws-cdk-lib/aws-sns'
import * as subscriptions from 'aws-cdk-lib/aws-sns-subscriptions'
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch'
import * as cwactions from 'aws-cdk-lib/aws-cloudwatch-actions'
import { applyStandardTags } from './tags.js'
import type { WosConfig } from './config.js'

export interface CoreStackProps extends StackProps {
  config: WosConfig
}

/**
 * WosCoreStack (PRD §5.1): the permanent storage plane — S3 archive + assets
 * + artifacts, the DynamoDB ledger/inbox/zones tables, the token SSM param,
 * and the §16.6 FinOps machinery (budget, anomaly monitor, billing alarm).
 */
export class CoreStack extends Stack {
  readonly archiveBucket: s3.Bucket
  readonly assetsBucket: s3.Bucket
  readonly artifactsBucket: s3.Bucket
  readonly ledgerTable: dynamodb.Table
  readonly inboxTable: dynamodb.Table
  readonly zonesTable: dynamodb.Table
  readonly tokensParam: ssm.StringParameter
  /** emails alertEmail; budgets and every CloudWatch alarm publish here */
  readonly alertTopic: sns.Topic
  readonly billingAlarm: cloudwatch.Alarm

  constructor(scope: Construct, id: string, props: CoreStackProps) {
    super(scope, id, props)

    // S3 is the permanent system of record (tenet 1) — never auto-delete.
    this.archiveBucket = new s3.Bucket(this, 'ArchiveBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      versioned: true,
      removalPolicy: RemovalPolicy.RETAIN,
    })
    this.assetsBucket = new s3.Bucket(this, 'AssetsBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      removalPolicy: RemovalPolicy.RETAIN,
      lifecycleRules: [
        // uploads/ holds files on their way in. Produce moves each one to
        // assets/, which no rule touches, and this removes the ones no event claimed.
        { id: 'ExpireAbandonedUploads', prefix: 'uploads/', expiration: Duration.days(7) },
        {
          id: 'AbortIncompleteMultipartUploads',
          abortIncompleteMultipartUploadAfter: Duration.days(7),
        },
      ],
    })
    this.artifactsBucket = new s3.Bucket(this, 'ArtifactsBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      removalPolicy: RemovalPolicy.DESTROY,
      autoDeleteObjects: false,
    })

    this.ledgerTable = new dynamodb.Table(this, 'LedgerTable', {
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'sk', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      removalPolicy: RemovalPolicy.RETAIN,
    })
    this.ledgerTable.addGlobalSecondaryIndex({
      indexName: 'gsi1',
      partitionKey: { name: 'gsi1pk', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'gsi1sk', type: dynamodb.AttributeType.STRING },
    })

    this.inboxTable = new dynamodb.Table(this, 'InboxTable', {
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'sk', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      timeToLiveAttribute: 'ttl', // 30 d (PRD §5.6), stamped by the responder
      removalPolicy: RemovalPolicy.DESTROY,
    })

    this.zonesTable = new dynamodb.Table(this, 'ZonesTable', {
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'sk', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: RemovalPolicy.RETAIN, // privacy config should survive stack churn
    })

    // Placeholder — mint real entries with `just mint-token` (hashes only, §16.8).
    this.tokensParam = new ssm.StringParameter(this, 'TokensParam', {
      parameterName: '/wos/tokens',
      stringValue: '[]',
      description: 'Wandering OS bearer tokens: JSON [{hash, role, label}] — sha256 hex hashes only',
    })

    // ---- FinOps machinery (PRD §16.6) ----
    // Named for its first use. Renaming it would replace it and need the email confirmed again.
    this.alertTopic = new sns.Topic(this, 'CostAlerts')
    this.alertTopic.addSubscription(new subscriptions.EmailSubscription(props.config.alertEmail))

    new budgets.CfnBudget(this, 'MonthlyBudget', {
      budget: {
        budgetName: 'wandering-os-monthly',
        budgetType: 'COST',
        timeUnit: 'MONTHLY',
        budgetLimit: { amount: props.config.budgetUsd, unit: 'USD' },
      },
      notificationsWithSubscribers: [
        ...[50, 80, 100].map((threshold) => ({
          notification: {
            notificationType: 'ACTUAL',
            comparisonOperator: 'GREATER_THAN',
            threshold,
            thresholdType: 'PERCENTAGE',
          },
          subscribers: [
            { subscriptionType: 'EMAIL' as const, address: props.config.alertEmail },
            { subscriptionType: 'SNS' as const, address: this.alertTopic.topicArn },
          ],
        })),
        {
          notification: {
            notificationType: 'FORECASTED',
            comparisonOperator: 'GREATER_THAN',
            threshold: 100,
            thresholdType: 'PERCENTAGE',
          },
          subscribers: [{ subscriptionType: 'EMAIL' as const, address: props.config.alertEmail }],
        },
      ],
    })

    const anomalyMonitor = new ce.CfnAnomalyMonitor(this, 'AnomalyMonitor', {
      monitorName: 'wandering-os-account',
      monitorType: 'DIMENSIONAL',
      monitorDimension: 'SERVICE',
    })
    new ce.CfnAnomalySubscription(this, 'AnomalySubscription', {
      subscriptionName: 'wandering-os-anomalies',
      frequency: 'DAILY',
      monitorArnList: [anomalyMonitor.attrMonitorArn],
      subscribers: [{ type: 'EMAIL', address: props.config.alertEmail }],
      thresholdExpression: JSON.stringify({
        Dimensions: {
          Key: 'ANOMALY_TOTAL_IMPACT_ABSOLUTE',
          MatchOptions: ['GREATER_THAN_OR_EQUAL'],
          Values: ['10'],
        },
      }),
    })

    // Belt-and-suspenders billing alarm at $150 (§16.6 #2).
    this.billingAlarm = new cloudwatch.Alarm(this, 'BillingAlarm', {
      metric: new cloudwatch.Metric({
        namespace: 'AWS/Billing',
        metricName: 'EstimatedCharges',
        dimensionsMap: { Currency: 'USD' },
        statistic: 'Maximum',
        period: Duration.hours(6),
      }),
      threshold: 150,
      evaluationPeriods: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    })
    this.billingAlarm.addAlarmAction(new cwactions.SnsAction(this.alertTopic))

    new CfnOutput(this, 'ArchiveBucketName', { value: this.archiveBucket.bucketName })
    new CfnOutput(this, 'AssetsBucketName', { value: this.assetsBucket.bucketName })
    new CfnOutput(this, 'ArtifactsBucketName', {
      value: this.artifactsBucket.bucketName,
      description: 'Set as the WOS_ARTIFACTS_BUCKET GitHub Actions variable',
    })
    new CfnOutput(this, 'ZonesTableName', { value: this.zonesTable.tableName })
    new CfnOutput(this, 'LedgerTableName', {
      value: this.ledgerTable.tableName,
      description: 'Set as the WOS_LEDGER_TABLE GitHub Actions variable',
    })

    applyStandardTags(this)
  }
}

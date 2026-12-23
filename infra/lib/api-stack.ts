import { CfnOutput, Duration, Stack, type StackProps } from 'aws-cdk-lib'
import type { Construct } from 'constructs'
import { join } from 'node:path'
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2'
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations'
import * as events from 'aws-cdk-lib/aws-events'
import * as eventTargets from 'aws-cdk-lib/aws-events-targets'
import * as iam from 'aws-cdk-lib/aws-iam'
import * as lambda from 'aws-cdk-lib/aws-lambda'
import { NodejsFunction, OutputFormat, type NodejsFunctionProps } from 'aws-cdk-lib/aws-lambda-nodejs'
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch'
import * as cwactions from 'aws-cdk-lib/aws-cloudwatch-actions'
import * as logs from 'aws-cdk-lib/aws-logs'
import { applyStandardTags } from './tags.js'
import { lambdaLogGroup } from './logging.js'
import { servicesDir } from './bus-stack.js'
import { MSF_APP_NAME } from './flink-stack.js'
import type { WosConfig } from './config.js'
import type { CoreStack } from './core-stack.js'
import type { BusStack } from './bus-stack.js'
import type { DnsStack } from './dns-stack.js'
import type { GraphStack } from './graph-stack.js'
import type { WebStack } from './web-stack.js'
import * as route53 from 'aws-cdk-lib/aws-route53'
import * as targets from 'aws-cdk-lib/aws-route53-targets'

export interface ApiStackProps extends StackProps {
  config: WosConfig
  core: CoreStack
  bus: BusStack
  /** the dependency check queries the graph */
  graph: GraphStack
  dns: DnsStack
  /**
   * Api → Web cross-stack dependency (PUBLISH_TRIGGER_PLAN step 2): TripsFn
   * invokes WebStack.publisherFn, empties the blog bucket's trips/<id>/*, and
   * invalidates the distribution. Acyclic: Web depends on
   * core/bus/graph/mcp/dns, never on Api — bin/ constructs Web before Api.
   */
  web: WebStack
}

/**
 * The format of an access-log line: one JSON object per request. It holds no
 * source IP or user agent, and `$context.path` holds no query string, which
 * matters because `GET /v1/consume` accepts `?token=`. `requestId` is the
 * `apigw-requestid` response header, and `lambdaRequestId` the `@requestId` of
 * the invocation that served the request.
 */
const ACCESS_LOG_FORMAT = {
  requestId: '$context.requestId',
  time: '$context.requestTime',
  routeKey: '$context.routeKey',
  path: '$context.path',
  status: '$context.status',
  responseLatency: '$context.responseLatency',
  integrationLatency: '$context.integrationLatency',
  integrationStatus: '$context.integrationStatus',
  lambdaRequestId: '$context.integration.requestId',
  responseLength: '$context.responseLength',
  error: '$context.error.message',
  integrationError: '$context.integrationErrorMessage',
}

/**
 * Memory for every function here but ProduceFn. With their libraries loaded
 * most use 114 to 120 MB, close to Lambda's default of 128 MB.
 */
const API_MEMORY_MB = 256

/** WosApiStack (PRD §5.1): HTTP API + produce/uploads/consume/zones/health λs. */
export class ApiStack extends Stack {
  readonly httpApi: apigwv2.HttpApi
  /** Every function of the stack, for the dashboard. */
  readonly functions: {
    produce: lambda.Function
    uploads: lambda.Function
    consume: lambda.Function
    zones: lambda.Function
    trips: lambda.Function
    health: lambda.Function
    dependencyCheck: lambda.Function
    live: lambda.Function
  }
  readonly alarms: { dependency: cloudwatch.Alarm; api5xx: cloudwatch.Alarm }
  /** One line per request to the HTTP API, kept 30 days. */
  readonly accessLogs: logs.LogGroup

  constructor(scope: Construct, id: string, props: ApiStackProps) {
    super(scope, id, props)

    const bundling: NodejsFunctionProps['bundling'] = {
      format: OutputFormat.ESM,
      target: 'node22',
      sourceMap: true,
      mainFields: ['module', 'main'],
      banner:
        "import { createRequire } from 'module'; const require = createRequire(import.meta.url);",
    }

    const produceFn = new NodejsFunction(this, 'ProduceFn', {
      entry: join(servicesDir, 'api', 'src', 'produce.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_22_X,
      timeout: Duration.seconds(29), // API GW sync limit
      memorySize: 1024, // multipart parsing + S3 put; p50 < 400 ms target (§5.4)
      bundling,
      logGroup: lambdaLogGroup(this, 'ProduceLogs'),
      environment: {
        WOS_ASSETS_BUCKET: props.core.assetsBucket.bucketName,
        WOS_LEDGER_TABLE: props.core.ledgerTable.tableName,
        WOS_TOKENS_PARAM: props.core.tokensParam.parameterName,
        WOS_KAFKA_BROKERS: props.config.confluentBootstrap,
        // ARN, not value: resolved at cold start (services/shared secrets.ts) —
        // deploy-time {{resolve:secretsmanager:…}} refs go stale (2026-07-05)
        WOS_KAFKA_SECRET_ARN: props.bus.kafkaSecret.secretArn,
      },
    })
    props.bus.kafkaSecret.grantRead(produceFn)
    props.core.assetsBucket.grantWrite(produceFn)
    // An attachment uploaded through /v1/uploads is checked, then copied from
    // uploads/ to assets/. The list right makes S3 answer 404 for a missing key.
    props.core.assetsBucket.grantRead(produceFn)
    props.core.ledgerTable.grantReadWriteData(produceFn)
    props.core.tokensParam.grantRead(produceFn)

    // Signs presigned PUT links for attachments too large for a produce
    // request. A link can do what this role can do, so the one S3 statement
    // keeps every link inside uploads/.
    const uploadsFn = new NodejsFunction(this, 'UploadsFn', {
      entry: join(servicesDir, 'api', 'src', 'uploads.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_22_X,
      timeout: Duration.seconds(10),
      memorySize: API_MEMORY_MB,
      bundling,
      logGroup: lambdaLogGroup(this, 'UploadsLogs'),
      environment: {
        WOS_ASSETS_BUCKET: props.core.assetsBucket.bucketName,
        WOS_TOKENS_PARAM: props.core.tokensParam.parameterName,
      },
    })
    props.core.tokensParam.grantRead(uploadsFn)
    uploadsFn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['s3:PutObject'],
        resources: [props.core.assetsBucket.arnForObjects('uploads/*')],
      }),
    )

    const consumeFn = new NodejsFunction(this, 'ConsumeFn', {
      entry: join(servicesDir, 'api', 'src', 'consume.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_22_X,
      timeout: Duration.seconds(10),
      memorySize: API_MEMORY_MB,
      bundling,
      logGroup: lambdaLogGroup(this, 'ConsumeLogs'),
      environment: {
        WOS_INBOX_TABLE: props.core.inboxTable.tableName,
        WOS_LEDGER_TABLE: props.core.ledgerTable.tableName,
        WOS_TOKENS_PARAM: props.core.tokensParam.parameterName,
      },
    })
    props.core.inboxTable.grantReadData(consumeFn)
    props.core.ledgerTable.grantReadData(consumeFn) // what was deleted since a reply
    props.core.tokensParam.grantRead(consumeFn)

    const zonesFn = new NodejsFunction(this, 'ZonesFn', {
      entry: join(servicesDir, 'api', 'src', 'zones.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_22_X,
      timeout: Duration.seconds(10),
      memorySize: API_MEMORY_MB,
      bundling,
      logGroup: lambdaLogGroup(this, 'ZonesLogs'),
      environment: {
        WOS_ZONES_TABLE: props.core.zonesTable.tableName,
        WOS_TOKENS_PARAM: props.core.tokensParam.parameterName,
      },
    })
    props.core.zonesTable.grantReadWriteData(zonesFn)
    props.core.tokensParam.grantRead(zonesFn)

    // Owner-only trips surface (PUBLISH_TRIGGER_PLAN + UNPUBLISH_PLAN):
    // trip list and single-trip read (ledger STATE rows), publish trigger
    // (async invoke of the final-pass publisher) + takedown (hidden overlay,
    // trips/<id>/* sweep, one wildcard invalidation), and the read of one
    // event's current text, time and place for the website's editor and the app.
    const tripsFn = new NodejsFunction(this, 'TripsFn', {
      entry: join(servicesDir, 'api', 'src', 'trips.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_22_X,
      timeout: Duration.seconds(29), // API GW sync limit; the sweep lists+deletes pages
      memorySize: API_MEMORY_MB,
      bundling,
      logGroup: lambdaLogGroup(this, 'TripsLogs'),
      environment: {
        WOS_LEDGER_TABLE: props.core.ledgerTable.tableName,
        WOS_TOKENS_PARAM: props.core.tokensParam.parameterName,
        WOS_WEB_BUCKET: props.web.blogBucket.bucketName,
        WOS_DISTRIBUTION_ID: props.web.distribution.distributionId,
        WOS_PUBLISHER_FN: props.web.publisherFn.functionName,
        WOS_ARCHIVE_BUCKET: props.core.archiveBucket.bucketName,
      },
    })
    props.core.ledgerTable.grantReadWriteData(tripsFn) // STATE reads and Scan + visibility/cooldown writes
    props.core.tokensParam.grantRead(tripsFn)
    // Least privilege on exactly the publisher ARN — no wildcard.
    props.web.publisherFn.grantInvoke(tripsFn)
    // Takedown sweep: list + delete scoped to published trip objects only.
    tripsFn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['s3:DeleteObject'],
        resources: [props.web.blogBucket.arnForObjects('trips/*')],
      }),
    )
    tripsFn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['s3:ListBucket'],
        resources: [props.web.blogBucket.bucketArn],
        conditions: { StringLike: { 's3:prefix': 'trips/*' } },
      }),
    )
    // The takedown also removes the trip from the friend-facing listing and the
    // homepage atlas. Both sit outside the swept trips/<id>/ prefix, and the
    // only other remover (publishTrip's hidden guard) needs a publish a hidden
    // trip never gets.
    tripsFn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['s3:GetObject', 's3:PutObject'],
        resources: ['trips/index.json', 'atlas/data.json'].map((key) =>
          props.web.blogBucket.arnForObjects(key),
        ),
      }),
    )
    tripsFn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['cloudfront:CreateInvalidation'],
        resources: [props.web.distribution.distributionArn],
      }),
    )
    // GET /v1/events/{eventId} reads an archived envelope's text and
    // coordinates. The bucket is S3-managed encrypted, so no key grant goes
    // with it.
    tripsFn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['s3:GetObject'],
        resources: [props.core.archiveBucket.arnForObjects('events/*')],
      }),
    )

    const healthFn = new NodejsFunction(this, 'HealthFn', {
      entry: join(servicesDir, 'api', 'src', 'health.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_22_X,
      timeout: Duration.seconds(5),
      memorySize: API_MEMORY_MB,
      bundling,
      logGroup: lambdaLogGroup(this, 'HealthLogs'),
      environment: {
        WOS_BUILD_SHA: process.env.GITHUB_SHA ?? 'dev',
        WOS_LEDGER_TABLE: props.core.ledgerTable.tableName,
      },
    })
    props.core.ledgerTable.grantReadData(healthFn) // the last dependency check

    // Kafka and the graph live outside AWS, where no AWS metric shows them
    // going away. This function asks them, fails when either is gone, and its
    // Errors metric raises the alarm. About 1,500 short runs a month: free tier.
    const dependencyCheckFn = new NodejsFunction(this, 'DependencyCheckFn', {
      entry: join(servicesDir, 'api', 'src', 'dependencies.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_22_X,
      timeout: Duration.seconds(60),
      retryAttempts: 0, // one error per failed check keeps the alarm threshold meaningful
      memorySize: API_MEMORY_MB,
      bundling,
      logGroup: lambdaLogGroup(this, 'DependencyCheckLogs'),
      environment: {
        WOS_LEDGER_TABLE: props.core.ledgerTable.tableName,
        WOS_KAFKA_BROKERS: props.config.confluentBootstrap,
        WOS_KAFKA_SECRET_ARN: props.bus.kafkaSecret.secretArn,
        WOS_GRAPH_MODE: props.config.graphMode,
        ...(props.graph.graphSecret
          ? { WOS_GRAPH_SECRET_ARN: props.graph.graphSecret.secretArn }
          : {}),
      },
    })
    props.core.ledgerTable.grantWriteData(dependencyCheckFn)
    props.bus.kafkaSecret.grantRead(dependencyCheckFn)
    props.graph.graphSecret?.grantRead(dependencyCheckFn)
    dependencyCheckFn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['lambda:ListEventSourceMappings'],
        resources: ['*'], // the action has no resource-level scope
      }),
    )
    new events.Rule(this, 'DependencyCheckSchedule', {
      schedule: events.Schedule.rate(Duration.minutes(30)),
      targets: [new eventTargets.LambdaFunction(dependencyCheckFn, { retryAttempts: 0 })],
    })
    const dependencyAlarm = new cloudwatch.Alarm(this, 'DependencyAlarm', {
      alarmDescription:
        'dependency check failed twice in an hour: Kafka, the graph or a Kafka trigger is down. See GET /v1/health and docs/OBSERVABILITY.md',
      metric: dependencyCheckFn.metricErrors({ period: Duration.hours(1) }),
      threshold: 2,
      evaluationPeriods: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.BREACHING,
    })
    dependencyAlarm.addAlarmAction(new cwactions.SnsAction(props.core.alertTopic))

    // Live-mode control plane: the phone's remote on/off switch for the MSF
    // Flink job (PRD §11.2), replacing the laptop-only `just live-up/down`.
    // Owner-token gated in the handler; IAM here is scoped to exactly that one
    // application and only the four start/stop/inspect actions it needs — no
    // wildcards, no ability to create/delete/update the app or reach any other
    // KDA resource.
    const liveFn = new NodejsFunction(this, 'LiveFn', {
      entry: join(servicesDir, 'api', 'src', 'live.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_22_X,
      timeout: Duration.seconds(10),
      memorySize: API_MEMORY_MB,
      bundling,
      logGroup: lambdaLogGroup(this, 'LiveLogs'),
      environment: {
        WOS_TOKENS_PARAM: props.core.tokensParam.parameterName,
        WOS_MSF_APP: MSF_APP_NAME,
      },
    })
    props.core.tokensParam.grantRead(liveFn)
    liveFn.addToRolePolicy(
      new iam.PolicyStatement({
        // The IAM action prefix is `kinesisanalytics:` — NOT
        // `kinesisanalyticsv2:`. The "v2" is only the SDK/CLI/API name; the IAM
        // namespace and the ARN service are both `kinesisanalytics`. A
        // `kinesisanalyticsv2:` action is syntactically accepted at deploy but
        // matches no real action, so it silently grants nothing at runtime.
        actions: [
          'kinesisanalytics:DescribeApplication',
          'kinesisanalytics:StartApplication',
          'kinesisanalytics:StopApplication',
          'kinesisanalytics:ListApplicationSnapshots',
        ],
        resources: [
          this.formatArn({
            service: 'kinesisanalytics',
            resource: 'application',
            resourceName: MSF_APP_NAME,
          }),
        ],
      }),
    )

    this.httpApi = new apigwv2.HttpApi(this, 'HttpApi', {
      apiName: 'wos-api',
      // Owner mode on the site calls the API from the browser. Tokens travel in
      // a header, never a cookie, so no credentials mode is needed.
      corsPreflight: {
        allowOrigins: [`https://${props.config.domainName}`],
        allowHeaders: ['authorization', 'content-type'],
        allowMethods: [
          apigwv2.CorsHttpMethod.GET,
          apigwv2.CorsHttpMethod.POST,
          apigwv2.CorsHttpMethod.PUT,
          apigwv2.CorsHttpMethod.DELETE,
        ],
        maxAge: Duration.days(1),
      },
    })
    // HttpApiProps has no access-log option, and a second $default stage would
    // collide with this one, so the settings go on the generated stage. Its
    // logical id stays the same, and CloudFormation updates it in place.
    this.accessLogs = new logs.LogGroup(this, 'HttpAccessLogs', {
      retention: logs.RetentionDays.ONE_MONTH,
    })
    const stage = this.httpApi.defaultStage!.node.defaultChild as apigwv2.CfnStage
    stage.accessLogSettings = {
      destinationArn: this.accessLogs.logGroupArn,
      format: JSON.stringify(ACCESS_LOG_FORMAT),
    }
    this.httpApi.addRoutes({
      path: '/v1/produce',
      methods: [apigwv2.HttpMethod.POST],
      integration: new HttpLambdaIntegration('ProduceIntegration', produceFn),
    })
    this.httpApi.addRoutes({
      path: '/v1/uploads',
      methods: [apigwv2.HttpMethod.POST],
      integration: new HttpLambdaIntegration('UploadsIntegration', uploadsFn),
    })
    this.httpApi.addRoutes({
      path: '/v1/consume',
      methods: [apigwv2.HttpMethod.GET],
      integration: new HttpLambdaIntegration('ConsumeIntegration', consumeFn),
    })
    this.httpApi.addRoutes({
      path: '/v1/privacy-zones',
      methods: [apigwv2.HttpMethod.PUT, apigwv2.HttpMethod.GET],
      integration: new HttpLambdaIntegration('ZonesIntegration', zonesFn),
    })
    // The publish route stays first: CDK creates the shared integration under
    // the first route that uses it, and its logical id follows that route.
    const tripsIntegration = new HttpLambdaIntegration('TripsIntegration', tripsFn)
    this.httpApi.addRoutes({
      path: '/v1/trips/{tripId}/publish',
      methods: [apigwv2.HttpMethod.POST],
      integration: tripsIntegration,
    })
    this.httpApi.addRoutes({
      path: '/v1/trips/{tripId}',
      methods: [apigwv2.HttpMethod.GET, apigwv2.HttpMethod.DELETE],
      integration: tripsIntegration,
    })
    this.httpApi.addRoutes({
      path: '/v1/trips',
      methods: [apigwv2.HttpMethod.GET],
      integration: tripsIntegration,
    })
    this.httpApi.addRoutes({
      path: '/v1/events/{eventId}',
      methods: [apigwv2.HttpMethod.GET],
      integration: tripsIntegration,
    })
    this.httpApi.addRoutes({
      path: '/v1/health',
      methods: [apigwv2.HttpMethod.GET],
      integration: new HttpLambdaIntegration('HealthIntegration', healthFn),
    })
    this.httpApi.addRoutes({
      path: '/v1/live',
      methods: [apigwv2.HttpMethod.GET, apigwv2.HttpMethod.POST],
      integration: new HttpLambdaIntegration('LiveIntegration', liveFn),
    })

    const api5xxAlarm = new cloudwatch.Alarm(this, 'Api5xxAlarm', {
      alarmDescription: 'wos-api sustained 5xx (PRD §16.6 #7)',
      metric: this.httpApi.metricServerError({ period: Duration.minutes(5), statistic: 'Sum' }),
      threshold: 5,
      evaluationPeriods: 3,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    })
    api5xxAlarm.addAlarmAction(new cwactions.SnsAction(props.core.alertTopic))
    this.alarms = { dependency: dependencyAlarm, api5xx: api5xxAlarm }
    this.functions = {
      produce: produceFn,
      uploads: uploadsFn,
      consume: consumeFn,
      zones: zonesFn,
      trips: tripsFn,
      health: healthFn,
      dependencyCheck: dependencyCheckFn,
      live: liveFn,
    }

    if (props.config.domainReady && props.dns.certificate) {
      const apiDomainName = `api.${props.config.domainName}`
      const domain = new apigwv2.DomainName(this, 'ApiDomain', {
        domainName: apiDomainName,
        certificate: props.dns.certificate,
      })
      new apigwv2.ApiMapping(this, 'ApiMapping', { api: this.httpApi, domainName: domain })
      new route53.ARecord(this, 'ApiAlias', {
        zone: props.dns.zone,
        recordName: apiDomainName,
        target: route53.RecordTarget.fromAlias(
          new targets.ApiGatewayv2DomainProperties(
            domain.regionalDomainName,
            domain.regionalHostedZoneId,
          ),
        ),
      })
      new CfnOutput(this, 'ApiCustomDomain', { value: `https://${apiDomainName}` })
    }

    new CfnOutput(this, 'ApiUrl', { value: this.httpApi.apiEndpoint })

    applyStandardTags(this)
  }
}

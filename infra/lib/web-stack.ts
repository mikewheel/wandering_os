import { CfnOutput, Duration, Fn, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib'
import type { Construct } from 'constructs'
import { join } from 'node:path'
import * as s3 from 'aws-cdk-lib/aws-s3'
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront'
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins'
import * as lambda from 'aws-cdk-lib/aws-lambda'
import { NodejsFunction, OutputFormat, type NodejsFunctionProps } from 'aws-cdk-lib/aws-lambda-nodejs'
import { sharpLinuxBundling } from './bundling.js'
import * as iam from 'aws-cdk-lib/aws-iam'
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch'
import * as cwactions from 'aws-cdk-lib/aws-cloudwatch-actions'
import * as events from 'aws-cdk-lib/aws-events'
import * as eventTargets from 'aws-cdk-lib/aws-events-targets'
import * as logs from 'aws-cdk-lib/aws-logs'
import { applyStandardTags } from './tags.js'
import { FAILED_RUN_LINES, lambdaLogGroup } from './logging.js'
import { servicesDir } from './bus-stack.js'
import type { WosConfig } from './config.js'
import type { CoreStack } from './core-stack.js'
import type { BusStack } from './bus-stack.js'
import type { GraphStack } from './graph-stack.js'
import type { McpStack } from './mcp-stack.js'
import type { DnsStack } from './dns-stack.js'
import * as wafv2 from 'aws-cdk-lib/aws-wafv2'
import * as route53 from 'aws-cdk-lib/aws-route53'
import * as targets from 'aws-cdk-lib/aws-route53-targets'
import { CONTENT_SECURITY_POLICY, HSTS_MAX_AGE_SECONDS } from '../../web/src/securityHeaders.js'

export interface WebStackProps extends StackProps {
  config: WosConfig
  core: CoreStack
  bus: BusStack
  graph: GraphStack
  mcp: McpStack
  dns: DnsStack
}

/**
 * WosWebStack (PRD §5.1/§9): the private blog bucket behind CloudFront (OAC)
 * with the site's security headers, TTLs per §9.3 (live.json no-cache · data.json 30 s · assets immutable), the
 * live-publisher (consumer group `wos-live-publisher-graphed` on
 * `wos.graphed.v1`, plus a one-minute schedule for pending rebuilds) and the
 * final-pass publisher λ (manual invoke; `just publish` runs the same core
 * from the CLI). Permanent, ~zero idle: CloudFront rides the always-free
 * tier and both λs bill per invocation (§16.1).
 */
export class WebStack extends Stack {
  readonly blogBucket: s3.Bucket
  readonly distribution: cloudfront.Distribution
  readonly publisherFn: NodejsFunction
  readonly livePublisherFn: NodejsFunction
  readonly livePublisherLagAlarm: cloudwatch.Alarm
  /** Rebuilds of the live-publisher keep failing or timing out. */
  readonly rebuildFailureAlarm: cloudwatch.Alarm
  /** Lambda gave up on a publish. */
  readonly publishFailureAlarm: cloudwatch.Alarm
  /** The web ACL's name, the `WebACL` dimension of its AWS/WAFV2 metrics. */
  readonly webAclName: string

  constructor(scope: Construct, id: string, props: WebStackProps) {
    super(scope, id, props)

    // Private bucket, OAC-only access (PRD §16.8) — the viewer build lands at
    // the root, published trips under trips/<tripId>/.
    this.blogBucket = new s3.Bucket(this, 'BlogBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      removalPolicy: RemovalPolicy.RETAIN, // republishable from S3+graph, but cheap to keep
    })

    // ---- CloudFront (PRD §9.3 TTLs as cache behaviors by path pattern) ----
    const origin = origins.S3BucketOrigin.withOriginAccessControl(this.blogBucket)
    const dataJsonCache = new cloudfront.CachePolicy(this, 'DataJsonCache', {
      comment: 'data.json — 30 s (PRD §9.3): near-live without an origin hit per poll',
      minTtl: Duration.seconds(0),
      defaultTtl: Duration.seconds(30),
      maxTtl: Duration.seconds(30),
      enableAcceptEncodingGzip: true,
      enableAcceptEncodingBrotli: true,
    })
    const immutableAssetsCache = new cloudfront.CachePolicy(this, 'ImmutableAssetsCache', {
      comment: 'published assets are eventId-addressed — cache forever (PRD §9.3)',
      minTtl: Duration.days(1),
      defaultTtl: Duration.days(365),
      maxTtl: Duration.days(365),
      enableAcceptEncodingGzip: true,
      enableAcceptEncodingBrotli: true,
    })
    // The headers `vite preview` sends in the browser tests, from one module.
    // Override: the policy's value replaces any such header an S3 object
    // carries. /mcp answers clients other than browsers and goes without.
    const securityHeaders = new cloudfront.ResponseHeadersPolicy(this, 'SecurityHeaders', {
      comment: 'CSP, HSTS, nosniff and referrer policy for the site (web/src/securityHeaders.ts)',
      securityHeadersBehavior: {
        contentSecurityPolicy: { contentSecurityPolicy: CONTENT_SECURITY_POLICY, override: true },
        strictTransportSecurity: {
          accessControlMaxAge: Duration.seconds(HSTS_MAX_AGE_SECONDS),
          override: true,
        },
        contentTypeOptions: { override: true },
        referrerPolicy: {
          referrerPolicy: cloudfront.HeadersReferrerPolicy.STRICT_ORIGIN_WHEN_CROSS_ORIGIN,
          override: true,
        },
      },
    })
    const behavior = (cachePolicy: cloudfront.ICachePolicy): cloudfront.BehaviorOptions => ({
      origin,
      viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
      cachePolicy,
      responseHeadersPolicy: securityHeaders,
    })

    // Path-style deep links: /trips/<id>/ is a viewer *page*, not an S3 key —
    // rewrite it to the root shell at the edge. Deliberately NOT the usual
    // SPA errorResponses fallback: custom error responses are
    // distribution-wide, so 403/404→index.html would also swallow /mcp errors
    // (WAF rate-limit blocks included) and turn missing trips/* data.json /
    // live.json into 200 text/html for the viewer's poller. Per-request
    // billing, no idle cost; free tier covers 2M invocations/mo (§16).
    const tripDeepLinkFn = new cloudfront.Function(this, 'TripDeepLinkFn', {
      runtime: cloudfront.FunctionRuntime.JS_2_0,
      comment: 'trip deep links: /trips/<id>/ -> shell; /trips/<id> -> 301 trailing slash',
      code: cloudfront.FunctionCode.fromInline(`function handler(event) {
  var request = event.request;
  var uri = request.uri;
  // one path segment, trailing slash = a trip page -> serve the shell
  if (/^\\/trips\\/[^\\/]+\\/$/.test(uri)) {
    request.uri = '/index.html';
    return request;
  }
  // slashless variant -> 301 to the canonical form, query string intact
  if (/^\\/trips\\/[^\\/.]+$/.test(uri)) {
    var qs = [];
    for (var key in request.querystring) {
      var entry = request.querystring[key];
      var values = entry.multiValue ? entry.multiValue : [entry];
      for (var i = 0; i < values.length; i++) qs.push(key + '=' + values[i].value);
    }
    return {
      statusCode: 301,
      statusDescription: 'Moved Permanently',
      headers: { location: { value: uri + '/' + (qs.length ? '?' + qs.join('&') : '') } },
    };
  }
  return request; // real trip files keep real status codes
}`),
    })
    const tripDeepLinkAssociation = {
      functionAssociations: [
        {
          function: tripDeepLinkFn,
          eventType: cloudfront.FunctionEventType.VIEWER_REQUEST,
        },
      ],
    }
    // Behaviors match in order; nothing here precludes later adding
    // trustedKeyGroups for CloudFront-signed asset URLs (§16.5 FinOps action).
    // ---- public MCP path (owner's decision: full anonymous toolset) ----
    // CloudFront fronts the Function URL at /mcp and injects the origin-verify
    // header (the λ 403s without it, so the WAF rate rule can't be bypassed).
    // The header value is the one deploy-time secret embed left by design —
    // CloudFront cannot resolve secrets at request time. See docs/SECURITY_IAM.md.
    const mcpOrigin = new origins.FunctionUrlOrigin(props.mcp.functionUrl, {
      customHeaders: {
        'x-origin-verify': props.mcp.originVerifySecret.secretValue.unsafeUnwrap(),
      },
    })

    // Cost note (§16 invariant): web ACL + one rate rule ≈ $6/mo + $0.60/M req.
    const webAcl = new wafv2.CfnWebACL(this, 'WebAcl', {
      scope: 'CLOUDFRONT',
      defaultAction: { allow: {} },
      visibilityConfig: {
        cloudWatchMetricsEnabled: true,
        metricName: 'wos-web',
        sampledRequestsEnabled: true,
      },
      rules: [
        {
          name: 'mcp-rate-per-ip',
          priority: 0,
          action: { block: {} },
          statement: {
            rateBasedStatement: {
              limit: 300, // per 5 min per IP on /mcp — generous for agents, fatal for floods
              aggregateKeyType: 'IP',
              scopeDownStatement: {
                byteMatchStatement: {
                  fieldToMatch: { uriPath: {} },
                  positionalConstraint: 'STARTS_WITH',
                  searchString: '/mcp',
                  textTransformations: [{ priority: 0, type: 'LOWERCASE' }],
                },
              },
            },
          },
          visibilityConfig: {
            cloudWatchMetricsEnabled: true,
            metricName: 'wos-mcp-rate',
            sampledRequestsEnabled: true,
          },
        },
      ],
    })
    // Ref is `name|id|scope`. CloudFormation generates the name, and the
    // metrics use it in place of the visibility config's metricName.
    this.webAclName = Fn.select(0, Fn.split('|', webAcl.ref))

    const domainReady = props.config.domainReady && props.dns.certificate !== undefined
    this.distribution = new cloudfront.Distribution(this, 'Distribution', {
      comment: 'wandering-os blog + public MCP (PRD §9)',
      defaultRootObject: 'index.html',
      priceClass: cloudfront.PriceClass.PRICE_CLASS_100, // free-tier friendly
      webAclId: webAcl.attrArn,
      ...(domainReady
        ? { domainNames: [props.config.domainName], certificate: props.dns.certificate }
        : {}),
      defaultBehavior: behavior(cloudfront.CachePolicy.CACHING_OPTIMIZED), // viewer build
      additionalBehaviors: {
        'mcp*': {
          origin: mcpOrigin,
          viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
          allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
          cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
          originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
        },
        '*/live.json': behavior(cloudfront.CachePolicy.CACHING_DISABLED), // no-cache
        '*/data.json': behavior(dataJsonCache),
        // publisher-maintained trip listing — mutable, so it must be carved
        // out of trips/* (behaviors match in listed order) or it would cache
        // as an immutable asset and the footer switcher would go stale
        'trips/index.json': behavior(dataJsonCache),
        // trip *pages* (must outrank trips/*): the rewrite serves the shell,
        // which changes every viewer deploy — shell caching, never immutable
        'trips/*/': {
          ...behavior(cloudfront.CachePolicy.CACHING_OPTIMIZED),
          ...tripDeepLinkAssociation,
        },
        'trips/*': {
          // remaining trip files = assets; the function only 301s the
          // slashless /trips/<id> here and passes real files through
          ...behavior(immutableAssetsCache),
          ...tripDeepLinkAssociation,
        },
      },
    })

    if (domainReady) {
      new route53.ARecord(this, 'BlogAlias', {
        zone: props.dns.zone,
        recordName: props.config.domainName,
        target: route53.RecordTarget.fromAlias(new targets.CloudFrontTarget(this.distribution)),
      })
    }

    // ---- shared λ config ----
    // sharp ships native binaries that esbuild cannot inline, so it is
    // npm-installed into the bundle asset instead. sharpLinuxBundling pins
    // that staged install to the Lambda target (linux-x64/glibc) so deploys
    // from a mac produce the same working bundle CI does — no Docker needed.
    const bundling: NodejsFunctionProps['bundling'] = sharpLinuxBundling({
      format: OutputFormat.ESM,
      target: 'node22',
      sourceMap: true,
      mainFields: ['module', 'main'],
      banner:
        "import { createRequire } from 'module'; const require = createRequire(import.meta.url);",
    })

    const environment: Record<string, string> = {
      WOS_WEB_BUCKET: this.blogBucket.bucketName,
      WOS_ASSETS_BUCKET: props.core.assetsBucket.bucketName,
      WOS_ARCHIVE_BUCKET: props.core.archiveBucket.bucketName, // publish never requires the graph (§9.2)
      WOS_ZONES_TABLE: props.core.zonesTable.tableName, // server-side zone copy — scrub layer (§4.6)
      WOS_LEDGER_TABLE: props.core.ledgerTable.tableName, // visibility overlay + PUBLISH marker
      WOS_GRAPH_MODE: props.config.graphMode,
    }
    if (props.graph.graphSecret) {
      // ARN, not value: resolved at cold start (services/shared secrets.ts) —
      // deploy-time {{resolve:secretsmanager:…}} refs go stale (2026-07-05)
      environment.WOS_GRAPH_SECRET_ARN = props.graph.graphSecret.secretArn
    }
    // graphMode=neptune: WosGraphStack exports neptuneEndpoint, but it isn't wired into the publisher env here yet — the publishers run archive-only (§16.7 #5).

    // ---- final-pass publisher (PRD §9.2) — manual invoke / CLI twin ----
    this.publisherFn = new NodejsFunction(this, 'PublisherFn', {
      entry: join(servicesDir, 'publisher', 'src', 'handler.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_22_X,
      timeout: Duration.minutes(5), // a photo-heavy trip re-encodes everything
      memorySize: 1536, // sharp is CPU-bound; memory buys vCPU
      bundling,
      logGroup: lambdaLogGroup(this, 'PublisherLogs'),
      environment,
    })
    // read: trips/index.json and atlas/data.json before an update, the stays in
    // trips/<id>/data.json that a page built from the archive keeps, and which
    // files are stored already; delete: the files of deleted events, recordings
    // and posters that another version of the media pipeline stored, and the
    // visibility guard's residual sweep of trips/<id>/* when a hidden trip is
    // (mistakenly) re-published
    this.blogBucket.grantReadWrite(this.publisherFn)
    this.blogBucket.grantDelete(this.publisherFn)
    props.core.assetsBucket.grantRead(this.publisherFn)
    // A voice note or video the cleaner refused is recorded in its original's
    // tags, which the read grant covers, so later publishes skip the download.
    const tagOriginals = (): iam.PolicyStatement =>
      new iam.PolicyStatement({
        actions: ['s3:PutObjectTagging'],
        resources: [props.core.assetsBucket.arnForObjects('assets/*')],
      })
    this.publisherFn.addToRolePolicy(tagOriginals())
    props.core.archiveBucket.grantRead(this.publisherFn)
    props.core.zonesTable.grantReadData(this.publisherFn)
    props.core.ledgerTable.grantReadData(this.publisherFn) // TRIP#<id>/STATE.visibility
    props.graph.graphSecret?.grantRead(this.publisherFn)
    // The API starts this function asynchronously and answers 202. Lambda runs a
    // failed publish twice more and then drops it, which only this alarm reports.
    this.publishFailureAlarm = new cloudwatch.Alarm(this, 'PublishFailureAlarm', {
      alarmDescription:
        'Lambda gave up on a publish that the website or the app asked for, after three failed runs. See "A publish has no effect" in docs/OBSERVABILITY.md',
      metric: this.publisherFn.metric('AsyncEventsDropped', {
        statistic: 'Sum',
        period: Duration.minutes(5),
      }),
      threshold: 1,
      evaluationPeriods: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    })
    this.publishFailureAlarm.addAlarmAction(new cwactions.SnsAction(props.core.alertTopic))

    // ---- live-publisher (PRD §9.3): one Kafka trigger and one schedule ----
    const livePublisherLogs = lambdaLogGroup(this, 'LivePublisherLogs')
    this.livePublisherFn = new NodejsFunction(this, 'LivePublisherFn', {
      entry: join(servicesDir, 'live-publisher', 'src', 'handler.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_22_X,
      // the trip_end batch of a held trip (§9.3) encodes all of its photos
      timeout: Duration.minutes(5),
      memorySize: 1536,
      // Asynchronous invocations are the schedule's ticks. A tick that fails
      // or waits longer than a minute is dropped, because the next one does
      // the same work. The Kafka trigger invokes synchronously and keeps its
      // own retries.
      retryAttempts: 0,
      maxEventAge: Duration.minutes(1),
      bundling,
      logGroup: livePublisherLogs,
      environment: {
        ...environment, // includes WOS_LEDGER_TABLE — TRIP#<id>/PUBLISH marker + visibility
        WOS_DEBOUNCE_SEC: '45', // §16.7 #2 kill-switch lever: raise to 300 under load
        WOS_DISTRIBUTION_ID: this.distribution.distributionId, // deleted photos leave the CDN
      },
    })
    this.livePublisherFn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['cloudfront:CreateInvalidation'],
        resources: [this.distribution.distributionArn],
      }),
    )
    // the same reads and deletes as the final-pass publisher
    this.blogBucket.grantReadWrite(this.livePublisherFn)
    this.blogBucket.grantDelete(this.livePublisherFn)
    props.core.assetsBucket.grantRead(this.livePublisherFn)
    this.livePublisherFn.addToRolePolicy(tagOriginals())
    props.core.archiveBucket.grantRead(this.livePublisherFn)
    props.core.zonesTable.grantReadData(this.livePublisherFn)
    props.core.ledgerTable.grantReadWriteData(this.livePublisherFn)
    props.graph.graphSecret?.grantRead(this.livePublisherFn)

    // One ESM on wos.graphed.v1, where the graph-writer forwards each record
    // once it is in the graph, so no page renders ahead of the graph. Two kinds
    // come sooner, because the publishers read them from the ledger: each
    // trip_delete before its batch is written, and the edits and deletes of a
    // batch whose write failed. Same shape as the KafkaConsumer construct:
    // BASIC_AUTH via the Confluent secret, failure destination on the DLT
    // queue, OffsetLag alarm. (endpoints, group) is the ESM identity, so the
    // group differs from the retired events/derived ESMs' groups.
    props.bus.kafkaSecret.grantRead(this.livePublisherFn)
    props.bus.dlq.grantSendMessages(this.livePublisherFn)
    this.livePublisherFn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['sqs:SendMessage'],
        resources: [props.bus.dlq.queueArn],
      }),
    )
    new lambda.CfnEventSourceMapping(this, 'GraphedEsm', {
      functionName: this.livePublisherFn.functionName,
      topics: ['wos.graphed.v1'],
      batchSize: 100,
      startingPosition: 'TRIM_HORIZON',
      enabled: true,
      maximumBatchingWindowInSeconds: 2,
      selfManagedEventSource: {
        endpoints: { kafkaBootstrapServers: props.bus.bootstrapServers },
      },
      selfManagedKafkaEventSourceConfig: { consumerGroupId: 'wos-live-publisher-graphed' },
      sourceAccessConfigurations: [{ type: 'BASIC_AUTH', uri: props.bus.kafkaSecret.secretArn }],
      destinationConfig: { onFailure: { destination: props.bus.dlq.queueArn } },
    })
    this.livePublisherLagAlarm = new cloudwatch.Alarm(this, 'OffsetLagAlarm', {
      alarmDescription: 'wos-live-publisher sustained consumer lag (PRD §16.6 #7)',
      metric: new cloudwatch.Metric({
        namespace: 'AWS/Lambda',
        metricName: 'OffsetLag',
        dimensionsMap: { FunctionName: this.livePublisherFn.functionName },
        statistic: 'Maximum',
        period: Duration.minutes(5),
      }),
      threshold: 1000,
      evaluationPeriods: 6,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    })
    this.livePublisherLagAlarm.addAlarmAction(new cwactions.SnsAction(props.core.alertTopic))

    // Failed rebuilds. A tick logs `flush failed` for a page whose rebuild
    // threw, and attempts the page again after about 5, 11, 23 and 47
    // minutes, then up to six hours apart. A run that fails as a whole, a tick
    // or a Kafka batch, leaves one of FAILED_RUN_LINES. Ticks are asynchronous
    // invocations that are not retried, so these lines are their only record.
    // The alarm counts five-minute periods that hold a failure: one failure
    // that the next attempt repairs, or many pages failing in one tick, fills
    // one period. A page that keeps failing, or a function that does not
    // start, fills three within about 15 minutes. With no default value, a
    // period without failures has no data, which counts as healthy.
    const rebuildFailures = new logs.MetricFilter(this, 'RebuildFailureFilter', {
      logGroup: livePublisherLogs,
      filterPattern: logs.FilterPattern.anyTerm('flush failed', ...FAILED_RUN_LINES),
      metricNamespace: 'Wos/LivePublisher',
      metricName: 'RebuildFailures',
      metricValue: '1',
    })
    this.rebuildFailureAlarm = new cloudwatch.Alarm(this, 'RebuildFailureAlarm', {
      alarmDescription:
        'the live-publisher failed in 3 of the last 12 five-minute periods: a page keeps failing to rebuild, or the function does not start or finish. See "Scheduled rebuilds keep failing" in docs/OBSERVABILITY.md',
      metric: rebuildFailures.metric({ statistic: 'Sum', period: Duration.minutes(5) }),
      threshold: 1,
      evaluationPeriods: 12,
      datapointsToAlarm: 3,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    })
    this.rebuildFailureAlarm.addAlarmAction(new cwactions.SnsAction(props.core.alertTopic))

    // Pending rebuilds (PRD §9.3): a batch that arrives inside the debounce
    // window marks its page pending instead of rebuilding it, and Kafka does
    // not deliver the batch again. Each tick rebuilds the pending pages whose
    // window has passed. The handler recognises a tick by this constant input.
    new events.Rule(this, 'PendingRebuildSchedule', {
      description: 'Every minute: the live-publisher rebuilds pages marked pending by its debounce',
      schedule: events.Schedule.rate(Duration.minutes(1)),
      targets: [
        new eventTargets.LambdaFunction(this.livePublisherFn, {
          event: events.RuleTargetInput.fromObject({ wos: 'flush-pending' }),
          retryAttempts: 0,
          maxEventAge: Duration.minutes(1),
        }),
      ],
    })

    // CI vars: the viewer build syncs to the bucket + invalidates the distribution.
    new CfnOutput(this, 'BlogBucketName', { value: this.blogBucket.bucketName })
    new CfnOutput(this, 'DistributionId', { value: this.distribution.distributionId })
    new CfnOutput(this, 'DistributionDomainName', {
      value: this.distribution.distributionDomainName,
    })
    // The MCP endpoint the outside world can actually reach: the CloudFront
    // /mcp behavior. WosMcpStack's McpUrl is the raw Function URL, which is
    // origin-locked and 403s direct callers by design (services/mcp/README.md).
    new CfnOutput(this, 'McpPublicUrl', {
      value: domainReady
        ? `https://${props.config.domainName}/mcp`
        : `https://${this.distribution.distributionDomainName}/mcp`,
      description: 'Public MCP endpoint (CloudFront); set as WOS_MCP_URL',
    })

    applyStandardTags(this)
  }
}

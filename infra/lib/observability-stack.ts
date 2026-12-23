import { Duration, Stack, type StackProps } from 'aws-cdk-lib'
import type { Construct } from 'constructs'
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch'
import * as lambda from 'aws-cdk-lib/aws-lambda'
import * as logs from 'aws-cdk-lib/aws-logs'
import { SAVED_TRACE_QUERY } from '../../tools/src/trace-query.js'
import { applyStandardTags } from './tags.js'
import { FAILED_RUN_LINES } from './logging.js'
import { MSF_APP_NAME } from './flink-stack.js'
import type { WosConfig } from './config.js'
import type { CoreStack } from './core-stack.js'
import type { BusStack } from './bus-stack.js'
import type { GraphStack } from './graph-stack.js'
import type { McpStack } from './mcp-stack.js'
import type { WebStack } from './web-stack.js'
import type { ApiStack } from './api-stack.js'
import type { BotStack } from './bot-stack.js'

export interface ObservabilityStackProps extends StackProps {
  config: WosConfig
  core: CoreStack
  bus: BusStack
  graph: GraphStack
  mcp: McpStack
  web: WebStack
  api: ApiStack
  bot: BotStack
}

const PERIOD = Duration.minutes(5)
const sum = { statistic: 'Sum', period: PERIOD }
const p95 = { statistic: 'p95', period: PERIOD }
const max = { statistic: 'Maximum', period: PERIOD }

/**
 * WosObservabilityStack (PRD §5.1, §16.6): the CloudWatch dashboard
 * `wos-overview` and the saved Logs Insights query `WosTrace`. It reads the
 * names of functions, log groups and alarms from the other stacks, which
 * export them, and nothing reads from it. The app constructs it last.
 *
 * A free dashboard holds at most 50 metrics, and the synth test counts every
 * metric entry of every widget. While the dashboard reads a resource, the
 * stack that holds it cannot delete or replace it. Removing one takes two
 * deploys: the first drops it from here while its stack keeps the export with
 * `this.exportValue(...)`, and the second removes it.
 */
export class ObservabilityStack extends Stack {
  constructor(scope: Construct, id: string, props: ObservabilityStackProps) {
    super(scope, id, props)
    const { api, bot, bus, core, graph, mcp, web } = props

    // Every function of the project, under the component name of its log lines.
    const consumers: Record<string, lambda.Function> = {
      archiver: bus.archiver.fn,
      'graph-writer': graph.writer.fn,
      responder: bot.responder.fn,
      'live-publisher': web.livePublisherFn,
    }
    const others: Record<string, lambda.Function> = {
      uploads: api.functions.uploads,
      consume: api.functions.consume,
      zones: api.functions.zones,
      trips: api.functions.trips,
      health: api.functions.health,
      dependencies: api.functions.dependencyCheck,
      live: api.functions.live,
      mcp: mcp.fn,
      publisher: web.publisherFn,
    }
    const functions: Record<string, lambda.Function> = {
      produce: api.functions.produce,
      ...consumers,
      ...others,
    }
    const logGroupNames = Object.values(functions).map((fn) => fn.logGroup.logGroupName)

    const alarms: cloudwatch.IAlarm[] = [
      api.alarms.dependency,
      bus.dltDepthAlarm,
      bus.archiver.offsetLagAlarm,
      graph.writer.offsetLagAlarm,
      bot.responder.offsetLagAlarm,
      web.livePublisherLagAlarm,
      web.rebuildFailureAlarm,
      web.publishFailureAlarm,
      api.alarms.api5xx,
      core.billingAlarm,
    ]

    /** One metric per function, labelled with the function's component name. */
    const each = (
      fns: Record<string, lambda.Function>,
      metric: (fn: lambda.Function, options: cloudwatch.MetricOptions) => cloudwatch.IMetric,
      options: cloudwatch.MetricOptions,
    ): cloudwatch.IMetric[] =>
      Object.entries(fns).map(([label, fn]) => metric(fn, { ...options, label }))

    const dashboard = new cloudwatch.Dashboard(this, 'Dashboard', {
      dashboardName: 'wos-overview',
      defaultInterval: Duration.days(7),
    })

    dashboard.addWidgets(new cloudwatch.AlarmStatusWidget({ title: 'Alarms', alarms, width: 24, height: 4 }))

    const http = api.httpApi
    dashboard.addWidgets(
      new cloudwatch.GraphWidget({
        title: 'API requests',
        width: 8,
        left: [
          http.metricCount({ ...sum, label: 'requests' }),
          http.metricClientError({ ...sum, label: '4xx' }),
          http.metricServerError({ ...sum, label: '5xx' }),
        ],
      }),
      new cloudwatch.GraphWidget({
        title: 'API latency (ms)',
        width: 8,
        left: [
          http.metricLatency({ statistic: 'p50', period: PERIOD, label: 'p50' }),
          http.metricLatency({ ...p95, label: 'p95' }),
          http.metricIntegrationLatency({ ...p95, label: 'in the function, p95' }),
        ],
      }),
      new cloudwatch.GraphWidget({
        title: 'Produce function',
        width: 8,
        left: [
          api.functions.produce.metricErrors({ ...sum, label: 'errors' }),
          api.functions.produce.metricThrottles({ ...sum, label: 'throttles' }),
        ],
        right: [api.functions.produce.metricDuration({ ...p95, label: 'duration p95 (ms)' })],
      }),
    )

    dashboard.addWidgets(
      new cloudwatch.GraphWidget({
        title: 'Kafka consumer lag (records)',
        width: 8,
        left: each(consumers, (fn, options) => fn.metric('OffsetLag', options), max),
        leftAnnotations: [{ ...bus.archiver.offsetLagAlarm.toAnnotation(), label: 'alarm' }],
      }),
      new cloudwatch.GraphWidget({
        title: 'Kafka consumer errors',
        width: 8,
        left: each(consumers, (fn, options) => fn.metricErrors(options), sum),
      }),
      new cloudwatch.GraphWidget({
        title: 'Dead-letter queue',
        width: 4,
        left: [bus.dlq.metricApproximateNumberOfMessagesVisible({ ...max, label: 'wos-events-dlt' })],
        leftAnnotations: [{ ...bus.dltDepthAlarm.toAnnotation(), label: 'alarm' }],
      }),
      new cloudwatch.LogQueryWidget({
        title: 'Graph writes, p95 (ms)',
        width: 4,
        view: cloudwatch.LogQueryVisualizationType.LINE,
        logGroupNames: [graph.writer.fn.logGroup.logGroupName],
        queryLines: [
          'filter msg = "processed" and not ispresent(replay)',
          'stats pct(tookMs / coalesce(runSize, 1), 95) as writeMs, pct(lagMs, 95) as delayMs by bin(5m)',
        ],
      }),
    )

    dashboard.addWidgets(
      new cloudwatch.GraphWidget({
        title: 'Errors, other functions',
        width: 8,
        left: each(others, (fn, options) => fn.metricErrors(options), sum),
      }),
      new cloudwatch.GraphWidget({
        title: 'Duration p95 (ms)',
        width: 8,
        left: each(
          { ...consumers, publisher: web.publisherFn },
          (fn, options) => fn.metricDuration(options),
          p95,
        ),
      }),
      new cloudwatch.GraphWidget({
        title: 'Lambda, whole account',
        width: 8,
        left: [lambda.Function.metricAllConcurrentExecutions({ ...max, label: 'concurrent executions' })],
        right: [lambda.Function.metricAllThrottles({ ...sum, label: 'throttles' })],
      }),
    )

    const webAclMetric = (metricName: string, label: string): cloudwatch.Metric =>
      new cloudwatch.Metric({
        namespace: 'AWS/WAFV2',
        metricName,
        dimensionsMap: { WebACL: web.webAclName, Rule: 'ALL' },
        ...sum,
        label,
      })
    // CloudFront publishes its metrics in us-east-1 with `Region: Global`, a
    // dimension the metric methods of Distribution leave out.
    const cloudFrontMetric = (metricName: string, options: cloudwatch.MetricOptions): cloudwatch.Metric =>
      new cloudwatch.Metric({
        namespace: 'AWS/CloudFront',
        metricName,
        dimensionsMap: { DistributionId: web.distribution.distributionId, Region: 'Global' },
        region: 'us-east-1',
        ...options,
      })
    dashboard.addWidgets(
      new cloudwatch.GraphWidget({
        title: 'MCP function URL',
        width: 8,
        left: [
          mcp.fn.metric('UrlRequestCount', { ...sum, label: 'requests' }),
          mcp.fn.metric('Url5xxCount', { ...sum, label: '5xx' }),
          mcp.fn.metricThrottles({ ...sum, label: 'throttles' }),
        ],
        right: [mcp.fn.metric('UrlRequestLatency', { ...p95, label: 'latency p95 (ms)' })],
      }),
      new cloudwatch.GraphWidget({
        title: 'WAF',
        width: 8,
        left: [webAclMetric('AllowedRequests', 'allowed'), webAclMetric('BlockedRequests', 'blocked')],
      }),
      new cloudwatch.GraphWidget({
        title: 'CloudFront',
        width: 8,
        left: [cloudFrontMetric('Requests', { ...sum, label: 'requests' })],
        right: [cloudFrontMetric('5xxErrorRate', { statistic: 'Average', period: PERIOD, label: '5xx rate (%)' })],
      }),
    )

    const flinkMetric = (metricName: string, label: string): cloudwatch.Metric =>
      new cloudwatch.Metric({
        namespace: 'AWS/KinesisAnalytics',
        metricName,
        dimensionsMap: { Application: MSF_APP_NAME },
        ...max,
        label,
      })
    dashboard.addWidgets(
      new cloudwatch.GraphWidget({
        title: 'Flink: KPUs above zero while a live trip runs',
        width: 8,
        left: [flinkMetric('KPUs', 'KPUs')],
        // Flink 2.2 and later publish numRestarts and no fullRestarts.
        right: [flinkMetric('numRestarts', 'restarts')],
      }),
      new cloudwatch.GraphWidget({
        title: 'Ledger table',
        width: 8,
        left: [
          core.ledgerTable.metricConsumedWriteCapacityUnits({ ...sum, label: 'write units' }),
          core.ledgerTable.metricConsumedReadCapacityUnits({ ...sum, label: 'read units' }),
        ],
      }),
      new cloudwatch.GraphWidget({
        title: 'AWS charges this month (USD)',
        width: 8,
        left: [
          new cloudwatch.Metric({
            namespace: 'AWS/Billing',
            metricName: 'EstimatedCharges',
            dimensionsMap: { Currency: 'USD' },
            statistic: 'Maximum',
            period: Duration.hours(6),
            label: 'estimated charges',
          }),
        ],
        leftAnnotations: [
          { value: props.config.budgetUsd, label: 'monthly budget' },
          { ...core.billingAlarm.toAnnotation(), label: 'billing alarm' },
        ],
      }),
    )

    // kafkajs logs its own JSON with upper-case levels, and warns about its
    // partitioner at every cold start
    dashboard.addWidgets(
      new cloudwatch.LogQueryWidget({
        title: 'Errors and warnings, all functions, newest first',
        width: 24,
        height: 8,
        logGroupNames,
        queryLines: [
          'fields @timestamp, @log, @message',
          `filter level in ["error", "warn", "ERROR", "WARN"]${FAILED_RUN_LINES.map((line) => ` or @message like "${line}"`).join('')}`,
          'filter @message not like "switched default partitioner"',
          'sort @timestamp desc',
          'limit 50',
        ],
      }),
    )

    // Logs Insights in the console has no SOURCE command, so the saved query
    // lists its log groups: every function's and the API access log.
    new logs.CfnQueryDefinition(this, 'TraceQuery', {
      name: 'WosTrace',
      queryLanguage: 'CWLI',
      queryString: SAVED_TRACE_QUERY,
      logGroupNames: [...logGroupNames, api.accessLogs.logGroupName],
      parameters: [
        {
          name: 'id',
          // the console inserts the value as written, so it carries its own quotes
          defaultValue: '"<eventId>"',
          description: 'An event id, API request id or trip id, in double quotes',
        },
      ],
    })

    applyStandardTags(this)
  }
}

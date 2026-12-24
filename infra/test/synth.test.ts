import { readFileSync } from 'node:fs'
import { describe, expect, it, beforeAll } from 'vitest'
import { Match, Template } from 'aws-cdk-lib/assertions'
import { makeApp, type WosApp } from '../lib/app.js'
import { SAVED_TRACE_QUERY } from '../../tools/src/trace-query.js'
import { SECURITY_HEADERS } from '../../web/src/securityHeaders.js'

let wos: WosApp
let templates: Record<string, Template>

/**
 * One line of each way a run can fail outside the function's own logging, as
 * Lambda and the Node.js 22 and 26 runtimes write them.
 */
const FAILED_RUNS = [
  '2026-07-05T18:22:11.482Z 4d05e6fa-8f1c-4c0a-9d5e-0e6f1f9a2b3c Task timed out after 300.00 seconds',
  // the handler threw
  '2026-07-05T18:22:11.482Z\t4d05e6fa-8f1c-4c0a-9d5e-0e6f1f9a2b3c\tERROR\tInvoke Error \t{"errorType":"TypeError","errorMessage":"…"}',
  // the module does not load, on Node.js 22 and on Node.js 26
  '2026-07-05T18:22:11.482Z\tundefined\tERROR\tUncaught Exception \t{"errorType":"Error","errorMessage":"Could not load the \\"sharp\\" module"}',
  '2026-07-05T18:22:11.482Z\t-\tERROR\tInit Error \t{"errorType":"Error","errorMessage":"Could not load the \\"sharp\\" module"}',
  // out of memory, an unhandled rejection, a promise that never settles
  'RequestId: 4d05e6fa-8f1c-4c0a-9d5e-0e6f1f9a2b3c Error: Runtime exited with error: signal: killed\nRuntime.ExitError',
  'RequestId: 4d05e6fa-8f1c-4c0a-9d5e-0e6f1f9a2b3c Error: Runtime exited without providing a reason\nRuntime.ExitError',
]

beforeAll(() => {
  wos = makeApp()
  templates = {
    dns: Template.fromStack(wos.dns),
    core: Template.fromStack(wos.core),
    bus: Template.fromStack(wos.bus),
    api: Template.fromStack(wos.api),
    graph: Template.fromStack(wos.graph),
    mcp: Template.fromStack(wos.mcp),
    bot: Template.fromStack(wos.bot),
    web: Template.fromStack(wos.web),
    flink: Template.fromStack(wos.flink),
    ci: Template.fromStack(wos.ci),
    observability: Template.fromStack(wos.observability),
  }
})

describe('FinOps invariants (PRD §16.6, CLAUDE.md)', () => {
  it('no NAT gateways anywhere', () => {
    for (const template of Object.values(templates)) {
      template.resourceCountIs('AWS::EC2::NatGateway', 0)
    }
  })

  it('no MSK', () => {
    for (const template of Object.values(templates)) {
      template.resourceCountIs('AWS::MSK::Cluster', 0)
      template.resourceCountIs('AWS::MSK::ServerlessCluster', 0)
    }
  })

  it('monthly budget at $60 with 50/80/100 actual + forecast alerts', () => {
    templates.core!.hasResourceProperties('AWS::Budgets::Budget', {
      Budget: { BudgetLimit: { Amount: 60, Unit: 'USD' } },
    })
  })

  it('cost anomaly monitor with a $10 threshold subscription', () => {
    templates.core!.resourceCountIs('AWS::CE::AnomalyMonitor', 1)
    templates.core!.resourceCountIs('AWS::CE::AnomalySubscription', 1)
  })

  it('every λ has an explicit log group and every log group bounds retention', () => {
    // A λ without LoggingConfig auto-creates /aws/lambda/<name> on first
    // invoke — never-expire and invisible to CFN. Found live 2026-07-06 on
    // all nine service groups; this pins the fix the same way the tag rule
    // pins tagging.
    for (const [name, template] of Object.entries(templates)) {
      for (const [id, fn] of Object.entries(template.findResources('AWS::Lambda::Function'))) {
        expect(
          fn.Properties.LoggingConfig?.LogGroup,
          `${name}/${id} λ has no explicit log group (would auto-create never-expire)`,
        ).toBeDefined()
      }
      for (const [id, group] of Object.entries(template.findResources('AWS::Logs::LogGroup'))) {
        expect(
          group.Properties.RetentionInDays,
          `${name}/${id} log group never expires`,
        ).toBeDefined()
      }
    }
  })

  it('every stack carries the project/stack/env tags', () => {
    for (const stack of [
      wos.dns,
      wos.core,
      wos.bus,
      wos.api,
      wos.graph,
      wos.mcp,
      wos.bot,
      wos.web,
      wos.flink,
      wos.ci,
      wos.observability,
    ]) {
      const tags = stack.tags.tagValues()
      expect(tags.project).toBe('wandering-os')
      expect(tags.stack).toBe(stack.stackName)
      expect(tags.env).toBe('prod')
    }
  })
})

describe('the Node.js runtime', () => {
  it('every project function runs on nodejs26.x', () => {
    let functions = 0
    for (const [name, template] of Object.entries(templates)) {
      for (const [id, fn] of Object.entries(template.findResources('AWS::Lambda::Function'))) {
        if (id.startsWith('Custom')) continue // CDK's own handlers, whose runtime CDK picks
        functions += 1
        expect(fn.Properties.Runtime, `${name}/${id}`).toBe('nodejs26.x')
      }
    }
    expect(functions).toBeGreaterThan(10)
  })
})

describe('alarms reach a person', () => {
  it('every alarm notifies the alert topic', () => {
    let alarms = 0
    for (const [name, template] of Object.entries(templates)) {
      for (const [id, alarm] of Object.entries(template.findResources('AWS::CloudWatch::Alarm'))) {
        alarms += 1
        expect(JSON.stringify(alarm.Properties.AlarmActions ?? []), `${name}/${id}`).toContain(
          'CostAlerts',
        )
      }
    }
    expect(alarms).toBeGreaterThan(5)
  })
})

describe('WosObservabilityStack (PRD §16.6)', () => {
  interface Widget {
    type: string
    properties: {
      title?: string
      metrics?: unknown[][]
      alarms?: string[]
      annotations?: { horizontal?: { value: number; label?: string }[] }
      query?: string
    }
  }

  /**
   * The dashboard body as an object. CloudFormation receives it as an
   * Fn::Join of strings and intrinsics, and each intrinsic becomes `<…>` text
   * that names what it reads, such as `<WosApiStack:ExportsOutputRefProduceFn…>`.
   */
  const dashboardBody = (): { widgets: Widget[] } => {
    const [dashboard] = Object.values(templates.observability!.findResources('AWS::CloudWatch::Dashboard'))
    const text = (value: unknown): string => {
      if (typeof value === 'string') return value
      const intrinsic = value as Record<string, any>
      if (intrinsic['Fn::Join']) {
        const [separator, parts] = intrinsic['Fn::Join'] as [string, unknown[]]
        return parts.map(text).join(separator)
      }
      if (intrinsic['Fn::ImportValue']) return `<${text(intrinsic['Fn::ImportValue'])}>`
      if (intrinsic['Fn::Select']) return `<item ${intrinsic['Fn::Select'][0]} of ${text(intrinsic['Fn::Select'][1])}>`
      if (intrinsic['Fn::Split']) return `<split ${text(intrinsic['Fn::Split'][1])}>`
      if (intrinsic.Ref) return `<${intrinsic.Ref}>`
      throw new Error(`no text for ${JSON.stringify(value)}`)
    }
    return JSON.parse(text(dashboard!.Properties.DashboardBody))
  }

  /** Logical ids of the project's functions: every stack but the CI stack, whose one function is CDK's OIDC handler. */
  const projectFunctions = (): [stack: string, id: string, fn: { Properties: Record<string, any> }][] =>
    Object.entries(templates)
      .filter(([name]) => name !== 'ci')
      .flatMap(([name, template]) =>
        Object.entries(template.findResources('AWS::Lambda::Function')).map(
          ([id, fn]) => [name, id, fn] as [string, string, { Properties: Record<string, any> }],
        ),
      )

  it('is one dashboard, wos-overview, carrying the standard tags', () => {
    const dashboards = Object.values(templates).flatMap((template) =>
      Object.values(template.findResources('AWS::CloudWatch::Dashboard')),
    )
    expect(dashboards).toHaveLength(1)
    expect(dashboards[0]!.Properties.DashboardName).toBe('wos-overview')
    expect(dashboards[0]!.Properties.Tags).toEqual(
      expect.arrayContaining([
        { Key: 'project', Value: 'wandering-os' },
        { Key: 'stack', Value: 'WosObservabilityStack' },
        { Key: 'env', Value: 'prod' },
      ]),
    )
  })

  it('shows every function of the project', () => {
    const body = JSON.stringify(dashboardBody())
    const functions = projectFunctions()
    expect(functions).toHaveLength(14)
    const missing = functions
      .filter(([, id]) => !body.includes(`ExportsOutputRef${id}`))
      .map(([stack, id]) => `${stack}/${id}`)
    expect(missing, 'functions the dashboard does not show').toEqual([])
  })

  it('shows every alarm of the project in its alarm strip', () => {
    const strips = dashboardBody().widgets.filter((widget) => widget.type === 'alarm')
    expect(strips).toHaveLength(1)
    const shown = strips[0]!.properties.alarms!
    const alarms = Object.entries(templates).flatMap(([stack, template]) =>
      Object.keys(template.findResources('AWS::CloudWatch::Alarm')).map((id) => [stack, id]),
    )
    expect(alarms).toHaveLength(10)
    expect(shown).toHaveLength(alarms.length)
    const missing = alarms
      .filter(([, id]) => !shown.some((arn) => arn.includes(`ExportsOutputFnGetAtt${id}Arn`)))
      .map(([stack, id]) => `${stack}/${id}`)
    expect(missing, 'alarms the dashboard does not show').toEqual([])
  })

  it('stays within the 50 metrics of a free dashboard, counting every metric entry of every widget', () => {
    const entries = dashboardBody().widgets.reduce(
      (count, widget) => count + (widget.properties.metrics?.length ?? 0),
      0,
    )
    expect(entries).toBeLessThanOrEqual(50)
  })

  it('draws the lag of the four Kafka consumers against the threshold of their alarms', () => {
    const widgets = dashboardBody().widgets.filter((widget) =>
      widget.properties.metrics?.some((metric) => metric.includes('OffsetLag')),
    )
    expect(widgets).toHaveLength(1)
    expect(widgets[0]!.properties.metrics!.filter((metric) => metric.includes('OffsetLag'))).toHaveLength(4)
    expect(widgets[0]!.properties.annotations?.horizontal?.map((line) => line.value)).toContain(1000)
  })

  it('charts the write time of one event, since fixes stored together each log the time of their transaction', () => {
    const widgets = dashboardBody().widgets.filter((widget) => widget.properties.title === 'Graph writes, p95 (ms)')
    expect(widgets).toHaveLength(1)
    expect(widgets[0]!.properties.query).toContain('pct(tookMs / coalesce(runSize, 1), 95) as writeMs')
  })

  it('lists the runs that failed outside the function, whose lines carry no level', () => {
    const widgets = dashboardBody().widgets.filter((widget) => widget.properties.title?.startsWith('Errors and warnings'))
    expect(widgets).toHaveLength(1)
    const terms = [...widgets[0]!.properties.query!.matchAll(/or @message like "([^"]+)"/g)].map(([, term]) => term!)
    const unlisted = FAILED_RUNS.filter((line) => !terms.some((term) => line.includes(term)))
    expect(unlisted, 'failures the widget does not list').toEqual([])
  })

  it('names CloudFront and WAF metrics by the dimensions AWS publishes them under', () => {
    const metrics = dashboardBody().widgets.flatMap((widget) => widget.properties.metrics ?? [])
    const cloudFront = metrics.filter((metric) => metric[0] === 'AWS/CloudFront')
    expect(cloudFront).toHaveLength(2)
    for (const metric of cloudFront) {
      // only in us-east-1, and only with Region: Global
      expect(metric.slice(2, 6)).toEqual(['DistributionId', expect.stringMatching(/Distribution/), 'Region', 'Global'])
      expect(metric.at(-1)).toMatchObject({ region: 'us-east-1' })
    }
    const waf = metrics.filter((metric) => metric[0] === 'AWS/WAFV2')
    expect(waf).toHaveLength(2)
    for (const metric of waf) {
      // the name CloudFormation gave the ACL: the first part of its Ref, name|id|scope
      expect(metric.slice(2, 6)).toEqual(['Rule', 'ALL', 'WebACL', expect.stringMatching(/^<item 0 of <split <WosWebStack:ExportsOutputRefWebAcl/)])
    }
  })

  it('charts Flink restarts as numRestarts, which Flink 2 publishes in place of fullRestarts', () => {
    const flink = dashboardBody()
      .widgets.flatMap((widget) => widget.properties.metrics ?? [])
      .filter((metric) => metric[0] === 'AWS/KinesisAnalytics')
    expect(flink.map((metric) => metric.slice(1, 4))).toEqual([
      ['KPUs', 'Application', 'wos-stream-intelligence'],
      ['numRestarts', 'Application', 'wos-stream-intelligence'],
    ])
  })

  it('saves the query just trace runs as WosTrace, over every function log group and the access log', () => {
    const definitions = Object.values(templates).flatMap((template) =>
      Object.values(template.findResources('AWS::Logs::QueryDefinition')),
    )
    expect(definitions).toHaveLength(1)
    const query = definitions[0]!.Properties
    expect(query).toMatchObject({
      Name: 'WosTrace',
      QueryLanguage: 'CWLI',
      QueryString: SAVED_TRACE_QUERY,
      // the console inserts the value as written, so the default carries its own quotes
      Parameters: [{ Name: 'id', DefaultValue: '"<eventId>"', Description: expect.any(String) }],
    })
    expect(query.QueryString).toContain('filter @message like {{id}}')

    const groups = query.LogGroupNames as { 'Fn::ImportValue': string }[]
    const functionGroups = projectFunctions().map(([, , fn]) => fn.Properties.LoggingConfig.LogGroup.Ref as string)
    expect(groups).toHaveLength(functionGroups.length + 1)
    const names = JSON.stringify(groups)
    for (const id of functionGroups) expect(names).toContain(`ExportsOutputRef${id}`)
    expect(names).toMatch(/WosApiStack:ExportsOutputRefHttpAccessLogs/)
  })

  it('reads from the stacks that hold functions and alarms, and nothing reads from it', () => {
    expect(wos.observability.dependencies.map((stack) => stack.stackName).sort()).toEqual(
      ['WosApiStack', 'WosBotStack', 'WosBusStack', 'WosCoreStack', 'WosGraphStack', 'WosMcpStack', 'WosWebStack'],
    )
    expect(templates.observability!.toJSON().Outputs).toBeUndefined()
  })

  it('turns on no X-Ray tracing', () => {
    for (const [, id, fn] of projectFunctions()) {
      expect(fn.Properties.TracingConfig, id).toBeUndefined()
    }
  })
})

describe('WosCoreStack (PRD §5.1/§5.7)', () => {
  it('outputs every table and bucket name the command-line tools need', () => {
    for (const output of [
      'ArchiveBucketName',
      'AssetsBucketName',
      'LedgerTableName',
      'ZonesTableName',
    ]) {
      templates.core!.hasOutput(output, {})
    }
  })

  it('archive bucket is private, encrypted, versioned, retained', () => {
    templates.core!.hasResourceProperties('AWS::S3::Bucket', {
      VersioningConfiguration: { Status: 'Enabled' },
      PublicAccessBlockConfiguration: { BlockPublicAcls: true, RestrictPublicBuckets: true },
    })
  })

  it('ledger is on-demand with GSI1 (tripId/seq)', () => {
    templates.core!.hasResourceProperties('AWS::DynamoDB::Table', {
      BillingMode: 'PAY_PER_REQUEST',
      GlobalSecondaryIndexes: [
        {
          IndexName: 'gsi1',
          KeySchema: [
            { AttributeName: 'gsi1pk', KeyType: 'HASH' },
            { AttributeName: 'gsi1sk', KeyType: 'RANGE' },
          ],
        },
      ],
    })
  })

  it('inbox has the 30-day TTL attribute', () => {
    templates.core!.hasResourceProperties('AWS::DynamoDB::Table', {
      TimeToLiveSpecification: { AttributeName: 'ttl', Enabled: true },
    })
  })

  it('assets bucket expires uploads no event claimed after 7 days, and nothing else', () => {
    const buckets = Object.entries(templates.core!.findResources('AWS::S3::Bucket'))
    const assets = buckets.find(([id]) => id.startsWith('AssetsBucket'))
    expect(assets, 'no AssetsBucket in the core stack').toBeDefined()
    const rules = assets![1].Properties.LifecycleConfiguration?.Rules as Record<string, unknown>[]
    expect(rules).toEqual([
      { Id: 'ExpireAbandonedUploads', Prefix: 'uploads/', ExpirationInDays: 7, Status: 'Enabled' },
      {
        Id: 'AbortIncompleteMultipartUploads',
        AbortIncompleteMultipartUpload: { DaysAfterInitiation: 7 },
        Status: 'Enabled',
      },
    ])
    // attachments under assets/ and the event archive are permanent: no rule
    // in the stack may expire or move an object outside uploads/
    for (const [id, bucket] of buckets) {
      const all = (bucket.Properties.LifecycleConfiguration?.Rules ?? []) as Record<string, unknown>[]
      for (const rule of all) {
        const removesObjects = Object.keys(rule).some(
          (key) => /Expiration|Transition/.test(key) && key !== 'AbortIncompleteMultipartUpload',
        )
        if (removesObjects) expect(rule.Prefix, `${id} rule ${String(rule.Id)}`).toBe('uploads/')
      }
    }
  })
})

describe('WosBusStack (PRD §5.2/§5.5)', () => {
  it('archiver ESM: BASIC_AUTH Confluent, wos-archiver group, DLT on-failure', () => {
    templates.bus!.hasResourceProperties('AWS::Lambda::EventSourceMapping', {
      Topics: ['wos.events.v1'],
      SelfManagedKafkaEventSourceConfig: { ConsumerGroupId: 'wos-archiver' },
      SourceAccessConfigurations: [{ Type: 'BASIC_AUTH' }],
      DestinationConfig: {},
    })
  })

  it('DLT depth ≥ 1 alarms (PRD §16.6 #7)', () => {
    templates.bus!.hasResourceProperties('AWS::CloudWatch::Alarm', {
      MetricName: 'ApproximateNumberOfMessagesVisible',
      Threshold: 1,
    })
  })
})

describe('WosApiStack (PRD §5.4/§5.6)', () => {
  it('exposes exactly the thirteen v1 routes', () => {
    const routes = templates.api!.findResources('AWS::ApiGatewayV2::Route')
    const keys = Object.values(routes).map((r) => r.Properties.RouteKey)
    expect(keys.sort()).toEqual(
      [
        'DELETE /v1/trips/{tripId}',
        'GET /v1/consume',
        'GET /v1/events/{eventId}',
        'GET /v1/health',
        'GET /v1/live',
        'GET /v1/privacy-zones',
        'GET /v1/trips',
        'GET /v1/trips/{tripId}',
        'POST /v1/live',
        'POST /v1/produce',
        'POST /v1/trips/{tripId}/publish',
        'POST /v1/uploads',
        'PUT /v1/privacy-zones',
      ].sort(),
    )
  })

  /** Logical id of the λ a route's integration invokes. */
  const functionBehind = (routeKey: string): string | undefined => {
    const route = Object.values(templates.api!.findResources('AWS::ApiGatewayV2::Route')).find(
      (r) => r.Properties.RouteKey === routeKey,
    )
    const target = JSON.stringify(route?.Properties.Target ?? null)
    const integration = Object.entries(
      templates.api!.findResources('AWS::ApiGatewayV2::Integration'),
    ).find(([id]) => target.includes(`"${id}"`))?.[1]
    return integration?.Properties.IntegrationUri?.['Fn::GetAtt']?.[0]
  }

  it.each([
    ['POST /v1/produce', 'ProduceFn'],
    ['POST /v1/uploads', 'UploadsFn'],
    ['GET /v1/consume', 'ConsumeFn'],
    ['GET /v1/privacy-zones', 'ZonesFn'],
    ['PUT /v1/privacy-zones', 'ZonesFn'],
    ['GET /v1/trips', 'TripsFn'],
    ['GET /v1/trips/{tripId}', 'TripsFn'],
    ['POST /v1/trips/{tripId}/publish', 'TripsFn'],
    ['DELETE /v1/trips/{tripId}', 'TripsFn'],
    ['GET /v1/events/{eventId}', 'TripsFn'],
    ['GET /v1/health', 'HealthFn'],
    ['GET /v1/live', 'LiveFn'],
    ['POST /v1/live', 'LiveFn'],
  ])('sends %s to %s', (routeKey, fn) => {
    expect(functionBehind(routeKey)).toMatch(new RegExp(`^${fn}[0-9A-F]{8}$`))
  })

  // Most use 114 to 120 MB with their libraries loaded, and Lambda gives a
  // function without a setting 128 MB.
  it('gives every function at least 256 MB', () => {
    const functions = Object.entries(templates.api!.findResources('AWS::Lambda::Function'))
    expect(functions).toHaveLength(8)
    for (const [id, fn] of functions) {
      expect(fn.Properties.MemorySize ?? 128, id).toBeGreaterThanOrEqual(256)
    }
  })

  it('sends the five routes of the trips λ through one integration', () => {
    const routes = Object.values(templates.api!.findResources('AWS::ApiGatewayV2::Route'))
    const targets = [
      'GET /v1/trips',
      'GET /v1/trips/{tripId}',
      'POST /v1/trips/{tripId}/publish',
      'DELETE /v1/trips/{tripId}',
      'GET /v1/events/{eventId}',
    ].map((key) => JSON.stringify(routes.find((r) => r.Properties.RouteKey === key)?.Properties.Target))
    expect(new Set(targets).size).toBe(1)
  })

  // CDK creates a shared integration under the first route that uses it, so
  // declaring a trips route ahead of the publish route renames the deployed
  // integration, and CloudFormation replaces it.
  it('keeps the logical ids of the deployed trips integration, routes and invoke permissions', () => {
    const ids = (type: string) =>
      Object.keys(templates.api!.findResources(type)).filter((id) => id.includes('v1trips'))
    expect(ids('AWS::ApiGatewayV2::Integration')).toEqual(['HttpApiPOSTv1tripstripIdpublishTripsIntegrationF23CB6A7'])
    expect(ids('AWS::ApiGatewayV2::Route')).toEqual(
      expect.arrayContaining(['HttpApiPOSTv1tripstripIdpublishC8CF0F19', 'HttpApiDELETEv1tripstripIdACC1322E']),
    )
    expect(ids('AWS::Lambda::Permission')).toEqual(
      expect.arrayContaining([
        'HttpApiPOSTv1tripstripIdpublishTripsIntegrationPermission57F8DAD1',
        'HttpApiDELETEv1tripstripIdTripsIntegrationPermission5D3E036E',
      ]),
    )
  })

  // Both leave out what the owner has deleted, which the ledger knows.
  it.each([
    ['api', 'ConsumeFn'],
    ['bot', 'ResponderFn'],
  ])('lets the %s stack\'s %s read the ledger, and change nothing in it', (stack, name) => {
    const template = templates[stack]!
    const [, fn] = Object.entries(template.findResources('AWS::Lambda::Function')).find(([id]) => id.startsWith(name))!
    expect(JSON.stringify(fn.Properties.Environment.Variables.WOS_LEDGER_TABLE)).toContain('LedgerTable')
    const roleId = fn.Properties.Role['Fn::GetAtt'][0] as string
    const actions = Object.values(template.findResources('AWS::IAM::Policy'))
      .filter((policy) => JSON.stringify(policy.Properties.Roles).includes(`"${roleId}"`))
      .flatMap((policy) => policy.Properties.PolicyDocument.Statement as { Action: string | string[]; Resource: unknown }[])
      .filter((statement) => JSON.stringify(statement.Resource).includes('LedgerTable'))
      .flatMap((statement) => statement.Action)
    expect(actions).toContain('dynamodb:GetItem')
    expect(actions.filter((action) => /Put|Update|Delete|Write/.test(action))).toEqual([])
  })

  it('gives the trips λ its exact statement list, and lets API Gateway invoke it on its own paths only', () => {
    const fns = templates.api!.findResources('AWS::Lambda::Function')
    const [tripsId, trips] = Object.entries(fns).find(
      ([, fn]) => fn.Properties.Environment?.Variables?.WOS_PUBLISHER_FN !== undefined,
    )!
    const roleId = trips.Properties.Role['Fn::GetAtt'][0] as string
    const statements = Object.values(templates.api!.findResources('AWS::IAM::Policy'))
      .filter((policy) => JSON.stringify(policy.Properties.Roles).includes(`"${roleId}"`))
      .flatMap((policy) => policy.Properties.PolicyDocument.Statement as { Action: string | string[]; Effect: string }[])
    // the ledger read-write grant already holds dynamodb:Scan, which the list needs
    expect(statements.map((s) => [s.Effect, [s.Action].flat().sort()])).toEqual([
      [
        'Allow',
        [
          'dynamodb:BatchGetItem',
          'dynamodb:BatchWriteItem',
          'dynamodb:ConditionCheckItem',
          'dynamodb:DeleteItem',
          'dynamodb:DescribeTable',
          'dynamodb:GetItem',
          'dynamodb:PutItem',
          'dynamodb:Query',
          'dynamodb:Scan',
          'dynamodb:UpdateItem',
        ],
      ],
      ['Allow', ['dynamodb:GetRecords', 'dynamodb:GetShardIterator']],
      ['Allow', ['ssm:DescribeParameters', 'ssm:GetParameter', 'ssm:GetParameterHistory', 'ssm:GetParameters']],
      ['Allow', ['lambda:InvokeFunction']],
      ['Allow', ['s3:DeleteObject']],
      ['Allow', ['s3:ListBucket']],
      ['Allow', ['s3:GetObject', 's3:PutObject']],
      ['Allow', ['cloudfront:CreateInvalidation']],
      ['Allow', ['s3:GetObject']],
    ])

    const invokePaths = Object.values(templates.api!.findResources('AWS::Lambda::Permission'))
      .filter((permission) => JSON.stringify(permission.Properties.FunctionName).includes(`"${tripsId}"`))
      .map((permission) => {
        const parts = permission.Properties.SourceArn['Fn::Join'][1] as unknown[]
        return parts[parts.length - 1]
      })
    expect(invokePaths.sort()).toEqual([
      '/*/*/v1/events/{eventId}',
      '/*/*/v1/trips',
      '/*/*/v1/trips/{tripId}',
      '/*/*/v1/trips/{tripId}',
      '/*/*/v1/trips/{tripId}/publish',
    ])
  })

  it('lets the site call the API from a browser (owner mode), and no other origin', () => {
    templates.api!.hasResourceProperties('AWS::ApiGatewayV2::Api', {
      CorsConfiguration: {
        AllowOrigins: ['https://travel.michaelwheeler.ai'],
        AllowHeaders: ['authorization', 'content-type'],
        AllowMethods: ['GET', 'POST', 'PUT', 'DELETE'],
      },
    })
  })

  it('checks Kafka and the graph on a schedule and alarms when a check fails', () => {
    templates.api!.hasResourceProperties('AWS::Events::Rule', {
      ScheduleExpression: 'rate(30 minutes)',
    })
    const checker = Object.values(templates.api!.findResources('AWS::Lambda::Function')).find(
      (fn) => {
        const vars = fn.Properties.Environment?.Variables ?? {}
        return vars.WOS_KAFKA_SECRET_ARN && vars.WOS_GRAPH_SECRET_ARN && vars.WOS_LEDGER_TABLE
      },
    )
    expect(checker).toBeDefined()
    templates.api!.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmDescription: Match.stringLikeRegexp('dependency check'),
      MetricName: 'Errors',
      TreatMissingData: 'breaching',
    })
  })

  it('live λ can start/stop only the one MSF app, nothing wider (least privilege)', () => {
    const fns = templates.api!.findResources('AWS::Lambda::Function')
    const live = Object.values(fns).find(
      (fn) => fn.Properties.Environment?.Variables?.WOS_MSF_APP !== undefined,
    )
    expect(live, 'no λ carries WOS_MSF_APP').toBeDefined()

    const statements = Object.values(templates.api!.findResources('AWS::IAM::Policy')).flatMap(
      (p) => p.Properties.PolicyDocument.Statement as { Action: unknown; Resource: unknown }[],
    )
    const allActions = statements.flatMap((s) =>
      (Array.isArray(s.Action) ? s.Action : [s.Action]) as unknown[],
    )
    // The IAM action prefix is `kinesisanalytics:`. `kinesisanalyticsv2:` is the
    // SDK/CLI name, NOT an IAM namespace — such an action grants nothing at
    // runtime (IAM accepts unknown actions at deploy, denies at invoke). Guard
    // against ever re-introducing that phantom prefix.
    expect(
      allActions.some((a) => typeof a === 'string' && a.startsWith('kinesisanalyticsv2:')),
      'phantom kinesisanalyticsv2: action prefix grants nothing at runtime',
    ).toBe(false)

    const kda = statements.filter((s) =>
      (Array.isArray(s.Action) ? s.Action : [s.Action]).some(
        (a) => typeof a === 'string' && a.startsWith('kinesisanalytics:'),
      ),
    )
    expect(kda).toHaveLength(1)
    const actions = (Array.isArray(kda[0]!.Action) ? kda[0]!.Action : [kda[0]!.Action]) as string[]
    expect(actions.sort()).toEqual([
      'kinesisanalytics:DescribeApplication',
      'kinesisanalytics:ListApplicationSnapshots',
      'kinesisanalytics:StartApplication',
      'kinesisanalytics:StopApplication',
    ])
    // Scoped to the one application ARN — never a wildcard, and no
    // create/delete/update-application reach.
    const resource = JSON.stringify(kda[0]!.Resource)
    expect(resource).not.toContain('"*"')
    expect(resource).toContain('application/wos-stream-intelligence')
  })

  // The two functions that carry WOS_ASSETS_BUCKET: produce also talks to Kafka.
  const assetsFn = (kafka: boolean) =>
    Object.values(templates.api!.findResources('AWS::Lambda::Function')).find((fn) => {
      const vars = fn.Properties.Environment?.Variables ?? {}
      return vars.WOS_ASSETS_BUCKET !== undefined && (vars.WOS_KAFKA_BROKERS !== undefined) === kafka
    })

  /** S3 statements of the policies attached to a function's role. */
  const s3StatementsOf = (fn: ReturnType<Template['findResources']>[string]) => {
    const roleId = fn.Properties.Role['Fn::GetAtt'][0] as string
    return Object.values(templates.api!.findResources('AWS::IAM::Policy'))
      .filter((policy) => JSON.stringify(policy.Properties.Roles).includes(`"${roleId}"`))
      .flatMap(
        (policy) =>
          policy.Properties.PolicyDocument.Statement as {
            Action: string | string[]
            Resource: unknown
            Effect: string
          }[],
      )
      .filter((s) => [s.Action].flat().some((action) => action.startsWith('s3:')))
  }

  it('produce λ is wired to the assets bucket, ledger, tokens, and kafka', () => {
    const produce = assetsFn(true)
    expect(produce).toBeDefined()
    const vars = produce!.Properties.Environment.Variables
    expect(vars.WOS_LEDGER_TABLE).toBeDefined()
    expect(vars.WOS_TOKENS_PARAM).toBeDefined()
    expect(vars.WOS_KAFKA_BROKERS).toBeDefined()
  })

  it('produce λ can read the assets bucket: it checks an upload, then copies it to assets/', () => {
    const statements = s3StatementsOf(assetsFn(true)!)
    const actions = statements.flatMap((s) => [s.Action].flat())
    // HeadObject on both keys and the source of the copy
    expect(actions).toContain('s3:GetObject*')
    // without it S3 answers 403 for a missing key, and the handler could not tell it from a denial
    expect(actions).toContain('s3:List*')
    // the target of the copy, and the delete of the uploaded copy
    expect(actions).toContain('s3:PutObject')
    expect(actions).toContain('s3:DeleteObject*')
    for (const statement of statements) {
      expect(statement.Effect).toBe('Allow')
      expect(JSON.stringify(statement.Resource)).toContain('AssetsBucket')
    }
  })

  it('uploads λ signs links with one S3 right: PutObject under uploads/', () => {
    const uploads = assetsFn(false)
    expect(uploads, 'no λ carries WOS_ASSETS_BUCKET without WOS_KAFKA_BROKERS').toBeDefined()
    expect(uploads!.Properties.Timeout).toBe(10)
    expect(Object.keys(uploads!.Properties.Environment.Variables).sort()).toEqual([
      'WOS_ASSETS_BUCKET',
      'WOS_TOKENS_PARAM',
    ])

    // a presigned link can do what its signer can, so this statement bounds every link
    const statements = s3StatementsOf(uploads!)
    expect(statements).toHaveLength(1)
    expect(statements[0]!.Effect).toBe('Allow')
    expect([statements[0]!.Action].flat()).toEqual(['s3:PutObject'])
    const resource = JSON.stringify(statements[0]!.Resource)
    expect(resource).toContain('AssetsBucket')
    expect(resource).toContain('/uploads/*')
    expect([statements[0]!.Resource].flat()).toHaveLength(1)
  })

  it('uploads λ logs to its own month-long log group and carries the FinOps tags', () => {
    const uploads = assetsFn(false)!
    const logGroupId = uploads.Properties.LoggingConfig.LogGroup.Ref as string
    expect(logGroupId).toMatch(/^UploadsLogs/)
    const logGroup = templates.api!.findResources('AWS::Logs::LogGroup')[logGroupId]
    expect(logGroup?.Properties.RetentionInDays).toBe(30)

    const tags = Object.fromEntries(
      (uploads.Properties.Tags as { Key: string; Value: string }[]).map((tag) => [tag.Key, tag.Value]),
    )
    expect(tags).toMatchObject({ project: 'wandering-os', stack: 'WosApiStack', env: 'prod' })
  })

  it('trips λ crosses into WosWebStack: publisher name, blog bucket, distribution', () => {
    const fns = templates.api!.findResources('AWS::Lambda::Function')
    const trips = Object.values(fns).find(
      (fn) => fn.Properties.Environment?.Variables?.WOS_PUBLISHER_FN !== undefined,
    )
    expect(trips).toBeDefined()
    const vars = trips!.Properties.Environment.Variables
    expect(vars.WOS_LEDGER_TABLE).toBeDefined()
    expect(vars.WOS_TOKENS_PARAM).toBeDefined()
    expect(vars.WOS_WEB_BUCKET).toBeDefined()
    expect(vars.WOS_DISTRIBUTION_ID).toBeDefined()
    expect(JSON.stringify(vars.WOS_ARCHIVE_BUCKET)).toContain('ArchiveBucket')
  })

  it('lets the trips λ read archived events and nothing else of the archive', () => {
    const fns = templates.api!.findResources('AWS::Lambda::Function')
    const trips = Object.values(fns).find(
      (fn) => fn.Properties.Environment?.Variables?.WOS_PUBLISHER_FN !== undefined,
    )!
    const roleId = trips.Properties.Role['Fn::GetAtt'][0] as string
    const archive = Object.values(templates.api!.findResources('AWS::IAM::Policy'))
      .filter((policy) => JSON.stringify(policy.Properties.Roles).includes(`"${roleId}"`))
      .flatMap((policy) => policy.Properties.PolicyDocument.Statement as { Action: unknown; Resource: unknown }[])
      .filter((statement) => JSON.stringify(statement.Resource).includes('ArchiveBucket'))
    expect(archive).toHaveLength(1)
    expect(archive[0]!.Action).toBe('s3:GetObject')
    const resource = archive[0]!.Resource as { 'Fn::Join': [string, unknown[]] }
    expect(Array.isArray(resource)).toBe(false) // one resource
    expect(resource['Fn::Join'][1].at(-1)).toBe('/events/*')
  })

  it('trips λ grants are least-privilege: exact publisher ARN, trips/* only, one distribution', () => {
    const statements = Object.values(templates.api!.findResources('AWS::IAM::Policy')).flatMap(
      (p) =>
        p.Properties.PolicyDocument.Statement as {
          Action: string | string[]
          Resource: unknown
          Condition?: unknown
        }[],
    )
    const withAction = (action: string) =>
      statements.filter((s) => (Array.isArray(s.Action) ? s.Action : [s.Action]).includes(action))

    const invoke = withAction('lambda:InvokeFunction')
    expect(invoke.length).toBeGreaterThan(0)
    expect(JSON.stringify(invoke)).not.toContain('"*"') // exactly the publisher ARN

    const del = withAction('s3:DeleteObject')
    expect(del).toHaveLength(1)
    expect(JSON.stringify(del[0]!.Resource)).toContain('trips/*')

    const list = withAction('s3:ListBucket')
    expect(list).toHaveLength(1)
    expect(JSON.stringify(list[0]!.Condition)).toContain('trips/*')

    // the takedown edits the friend-facing listing: get+put on that ONE key
    const index = statements.filter((s) => JSON.stringify(s.Resource).includes('trips/index.json'))
    expect(index).toHaveLength(1)
    expect([...(index[0]!.Action as string[])].sort()).toEqual(['s3:GetObject', 's3:PutObject'])
    // …and the homepage atlas, which also sits outside the trips/ prefix
    expect(JSON.stringify(index[0]!.Resource)).toContain('atlas/data.json')

    const invalidate = withAction('cloudfront:CreateInvalidation')
    expect(invalidate).toHaveLength(1)
    expect(JSON.stringify(invalidate[0]!.Resource)).toContain('distribution')
  })

  it('writes one access-log line per request to a month-long log group, without the caller or the query string', () => {
    const stages = templates.api!.findResources('AWS::ApiGatewayV2::Stage')
    // the default stage keeps its logical id, so CloudFormation updates it in place
    expect(Object.keys(stages)).toEqual(['HttpApiDefaultStage3EEB07D6'])
    const settings = stages.HttpApiDefaultStage3EEB07D6!.Properties.AccessLogSettings
    const groupId = settings.DestinationArn['Fn::GetAtt'][0] as string
    expect(groupId).toMatch(/^HttpAccessLogs[0-9A-F]{8}$/)
    const group = templates.api!.findResources('AWS::Logs::LogGroup')[groupId]
    expect(group?.Properties.RetentionInDays).toBe(30)

    expect(JSON.parse(settings.Format)).toEqual({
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
    })
    // no source IP or user agent, and no query string: GET /v1/consume takes ?token=
    expect(settings.Format).not.toMatch(/identity|querystring|\$request/i)
  })
})

describe('WosCiStack (PRD §13)', () => {
  it('deploy role trusts only this repo main via OIDC', () => {
    templates.ci!.hasResourceProperties('AWS::IAM::Role', {
      RoleName: 'wos-github-deploy',
      AssumeRolePolicyDocument: {
        Statement: [
          {
            Condition: {
              StringEquals: {
                'token.actions.githubusercontent.com:sub': [
                  'repo:mikewheel@22365522/wandering_os@1286418195:ref:refs/heads/main',
                  'repo:mikewheel@22365522/wandering_os@1286418195:environment:prod',
                ],
              },
            },
          },
        ],
      },
    })
  })

  it('keeps the GitHub OIDC provider when the stack is deleted', () => {
    templates.ci!.hasResource('Custom::AWSCDKOpenIdConnectProvider', {
      DeletionPolicy: 'Retain',
      UpdateReplacePolicy: 'Retain',
    })
  })

  it('web and artifact sync reaches only the site and artifact buckets', () => {
    const statements = Object.values(templates.ci!.findResources('AWS::IAM::Policy')).flatMap(
      (p) =>
        p.Properties.PolicyDocument.Statement as {
          Sid?: string
          Action: string | string[]
          Resource: unknown
        }[],
    )
    for (const statement of statements) {
      const actions = [statement.Action].flat()
      if (!actions.some((a) => a.startsWith('s3:') || a.startsWith('cloudfront:'))) continue
      expect([statement.Resource].flat(), statement.Sid).not.toContain('*')
    }
    const sync = statements.find((s) => s.Sid === 'WebAndArtifactSync')
    const resources = JSON.stringify(sync!.Resource)
    expect(resources).toContain('woswebstack-blogbucket')
    expect(resources).toContain('ArtifactsBucket')
    expect(resources).not.toContain('ArchiveBucket')
    expect(resources).not.toContain('AssetsBucket')
  })

  it('reaches only the Confluent Terraform state and its lock in the state bucket', () => {
    const statements = Object.values(templates.ci!.findResources('AWS::IAM::Policy')).flatMap(
      (p) =>
        p.Properties.PolicyDocument.Statement as {
          Sid?: string
          Action: string | string[]
          Resource: unknown
        }[],
    )
    const state = 'arn:aws:s3:::wandering-os-terraform-state/wandering-os/confluent/terraform.tfstate'
    const onBucket = statements.filter((s) =>
      JSON.stringify(s.Resource).includes('wandering-os-terraform-state'),
    )
    expect(onBucket.map((s) => [s.Sid, s.Resource])).toEqual([
      ['ConfluentTerraformState', state],
      ['ConfluentTerraformLock', `${state}.tflock`],
      ['ConfluentTerraformStateList', 'arn:aws:s3:::wandering-os-terraform-state'],
    ])
  })
})

describe('WosGraphStack (PRD §5.1, D-3)', () => {
  it('aura (default): no VPC at all, AuraDB secret, dual-topic graph-writer ESMs', () => {
    templates.graph!.resourceCountIs('AWS::EC2::VPC', 0)
    templates.graph!.resourceCountIs('AWS::Neptune::DBCluster', 0)
    templates.graph!.resourceCountIs('AWS::SecretsManager::Secret', 1)
    const esms = templates.graph!.findResources('AWS::Lambda::EventSourceMapping')
    const topics = Object.values(esms).flatMap((esm) => esm.Properties.Topics)
    expect(topics.sort()).toEqual(['wos.derived.v1', 'wos.events.v1'])
    // (endpoints, group) is the ESM identity — groups must be distinct per topic
    const groups = Object.values(esms)
      .map((esm) => esm.Properties.SelfManagedKafkaEventSourceConfig.ConsumerGroupId)
      .sort()
    expect(groups).toEqual(['wos-graph-writer', 'wos-graph-writer-derived'])
  })

  it('gives the graph-writer batches it can finish against a distant database', () => {
    for (const esm of Object.values(templates.graph!.findResources('AWS::Lambda::EventSourceMapping'))) {
      expect(esm.Properties.BatchSize).toBe(25)
    }
    templates.graph!.hasResourceProperties('AWS::Lambda::Function', { Timeout: 300 })
  })

  it('neptune mode: serverless 1–4 NCU with IAM auth in a NAT-less VPC', () => {
    const neptuneApp = makeApp({ graphMode: 'neptune' })
    const template = Template.fromStack(neptuneApp.graph)
    template.resourceCountIs('AWS::EC2::NatGateway', 0)
    template.hasResourceProperties('AWS::Neptune::DBCluster', {
      ServerlessScalingConfiguration: { MinCapacity: 1, MaxCapacity: 4 },
      IamAuthEnabled: true,
    })
    template.hasResourceProperties('AWS::Neptune::DBInstance', {
      DBInstanceClass: 'db.serverless',
    })
    template.resourceCountIs('AWS::EC2::VPCEndpoint', 2)
  })
})

describe('WosMcpStack / WosBotStack / WosWebStack / WosFlinkStack (PRD §5.1)', () => {
  it('MCP λ sits behind a Function URL with no VPC in aura mode', () => {
    templates.mcp!.resourceCountIs('AWS::Lambda::Url', 1)
    templates.mcp!.resourceCountIs('AWS::EC2::VPC', 0)
  })

  it('responder consumes wos.bot.jobs.v1 under the wos-responder group', () => {
    templates.bot!.hasResourceProperties('AWS::Lambda::EventSourceMapping', {
      Topics: ['wos.bot.jobs.v1'],
      SelfManagedKafkaEventSourceConfig: { ConsumerGroupId: 'wos-responder' },
    })
  })

  it('web stack: CloudFront + private bucket + live-publisher on wos.graphed.v1 only', () => {
    templates.web!.resourceCountIs('AWS::CloudFront::Distribution', 1)
    templates.web!.resourceCountIs('AWS::Lambda::EventSourceMapping', 1)
    templates.web!.hasResourceProperties('AWS::Lambda::EventSourceMapping', {
      Topics: ['wos.graphed.v1'],
      SelfManagedKafkaEventSourceConfig: { ConsumerGroupId: 'wos-live-publisher-graphed' },
    })
  })

  it('web stack: a one-minute schedule sends the live-publisher its flush tick', () => {
    const web = templates.web!
    const functions = web.findResources('AWS::Lambda::Function')
    const livePublisher = Object.keys(functions).filter(
      (id) => functions[id]!.Properties.Environment?.Variables?.WOS_DEBOUNCE_SEC !== undefined,
    )
    expect(livePublisher).toHaveLength(1)
    const functionArn = { 'Fn::GetAtt': [livePublisher[0], 'Arn'] }

    web.resourceCountIs('AWS::Events::Rule', 1)
    const [ruleId, rule] = Object.entries(web.findResources('AWS::Events::Rule'))[0]!
    expect(rule.Properties).toMatchObject({
      ScheduleExpression: 'rate(1 minute)',
      State: 'ENABLED',
      Targets: [
        {
          Arn: functionArn,
          // the constant the handler tests for before it decodes a Kafka batch
          Input: '{"wos":"flush-pending"}',
          RetryPolicy: { MaximumRetryAttempts: 0, MaximumEventAgeInSeconds: 60 },
        },
      ],
    })
    expect(rule.Properties.Tags).toEqual(
      expect.arrayContaining([
        { Key: 'project', Value: 'wandering-os' },
        { Key: 'stack', Value: 'WosWebStack' },
        { Key: 'env', Value: 'prod' },
      ]),
    )
    web.hasResourceProperties('AWS::Lambda::Permission', {
      Action: 'lambda:InvokeFunction',
      FunctionName: functionArn,
      Principal: 'events.amazonaws.com',
      SourceArn: { 'Fn::GetAtt': [ruleId, 'Arn'] },
    })

    // A failed or late tick is dropped: the next one starts a minute later.
    web.resourceCountIs('AWS::Lambda::EventInvokeConfig', 1)
    web.hasResourceProperties('AWS::Lambda::EventInvokeConfig', {
      FunctionName: { Ref: livePublisher[0] },
      MaximumRetryAttempts: 0,
      MaximumEventAgeInSeconds: 60,
    })

    // The schedule adds no Kafka trigger.
    web.resourceCountIs('AWS::Lambda::EventSourceMapping', 1)
  })

  it('web stack: the live-publisher has five minutes, as the final-pass publisher does', () => {
    // The trip_end batch of a held trip (PRD §9.3) encodes every photo of
    // the trip in one run.
    const functions = Object.values(templates.web!.findResources('AWS::Lambda::Function'))
    const livePublisher = functions.find(
      (fn) => fn.Properties.Environment?.Variables?.WOS_DEBOUNCE_SEC !== undefined,
    )!
    expect(livePublisher.Properties.Timeout).toBe(300)
  })

  it('web stack: the live-publisher may query the ledger index that lists pending pages', () => {
    const web = templates.web!
    const functions = web.findResources('AWS::Lambda::Function')
    const livePublisher = Object.values(functions).find(
      (fn) => fn.Properties.Environment?.Variables?.WOS_DEBOUNCE_SEC !== undefined,
    )!
    const roleId = livePublisher.Properties.Role['Fn::GetAtt'][0] as string
    const statements = Object.values(web.findResources('AWS::IAM::Policy'))
      .filter((policy) => policy.Properties.Roles.some((role: { Ref?: string }) => role.Ref === roleId))
      .flatMap((policy) => policy.Properties.PolicyDocument.Statement as Record<string, unknown>[])
    const allowedOnIndex = statements
      .filter(
        (statement) =>
          statement.Effect === 'Allow' &&
          /LedgerTable.*\/index\/\*/.test(JSON.stringify(statement.Resource)),
      )
      .flatMap((statement) => statement.Action as string[])
    expect(allowedOnIndex).toContain('dynamodb:Query')
  })

  it('web stack: rebuilds that fail in three of twelve five-minute periods raise an alarm', () => {
    const web = templates.web!
    const livePublisher = Object.values(web.findResources('AWS::Lambda::Function')).find(
      (fn) => fn.Properties.Environment?.Variables?.WOS_DEBOUNCE_SEC !== undefined,
    )!
    const logGroup = livePublisher.Properties.LoggingConfig.LogGroup

    web.resourceCountIs('AWS::Logs::MetricFilter', 1)
    web.hasResourceProperties('AWS::Logs::MetricFilter', {
      LogGroupName: logGroup,
      MetricTransformations: [
        { MetricNamespace: 'Wos/LivePublisher', MetricName: 'RebuildFailures', MetricValue: '1' },
      ],
    })
    const [filter] = Object.values(web.findResources('AWS::Logs::MetricFilter'))
    // any of the quoted terms: a page whose rebuild threw, and each way a run can fail outside the function's own log
    const terms = [...(filter!.Properties.FilterPattern as string).matchAll(/\?"([^"]+)"/g)].map(([, term]) => term!)
    expect(terms.map((term) => `?"${term}"`).join(' ')).toBe(filter!.Properties.FilterPattern)
    const uncounted = ['"msg":"flush failed"', ...FAILED_RUNS].filter((line) => !terms.some((term) => line.includes(term)))
    expect(uncounted, 'failures the filter does not count').toEqual([])
    // no default value: a period without a failure has no data point
    expect(filter!.Properties.MetricTransformations[0]).not.toHaveProperty('DefaultValue')

    // A failure the next attempt repairs fills one period. A page that keeps
    // failing is attempted again after about 5 and 11 minutes, which fills three.
    const alarms = Object.values(web.findResources('AWS::CloudWatch::Alarm')).filter(
      (alarm) => alarm.Properties.MetricName === 'RebuildFailures',
    )
    expect(alarms).toHaveLength(1)
    expect(alarms[0]!.Properties).toMatchObject({
      Namespace: 'Wos/LivePublisher',
      Statistic: 'Sum',
      Period: 300,
      Threshold: 1,
      ComparisonOperator: 'GreaterThanOrEqualToThreshold',
      EvaluationPeriods: 12,
      DatapointsToAlarm: 3,
      TreatMissingData: 'notBreaching',
    })
    expect(JSON.stringify(alarms[0]!.Properties.AlarmActions)).toContain('CostAlerts')
  })

  it('web stack: a publish that Lambda gives up on raises an alarm', () => {
    // The API starts the publisher asynchronously and answers 202, so the caller never hears of a failure.
    const web = templates.web!
    const [publisherId] = Object.entries(web.findResources('AWS::Lambda::Function')).find(
      ([id]) => id.startsWith('PublisherFn'),
    )!
    const alarms = Object.values(web.findResources('AWS::CloudWatch::Alarm')).filter(
      (alarm) => alarm.Properties.MetricName === 'AsyncEventsDropped',
    )
    expect(alarms).toHaveLength(1)
    expect(alarms[0]!.Properties).toMatchObject({
      Namespace: 'AWS/Lambda',
      Dimensions: [{ Name: 'FunctionName', Value: { Ref: publisherId } }],
      Statistic: 'Sum',
      Threshold: 1,
      ComparisonOperator: 'GreaterThanOrEqualToThreshold',
      EvaluationPeriods: 1,
      TreatMissingData: 'notBreaching',
    })
    expect(JSON.stringify(alarms[0]!.Properties.AlarmActions)).toContain('CostAlerts')
  })

  it('web stack: both publishers may read and write the tags of originals under assets/, and no other tag in the assets bucket', () => {
    // A voice note or video the cleaner refused is recorded in its original's tags.
    const web = templates.web!
    const publishers = Object.values(web.findResources('AWS::Lambda::Function')).filter(
      (fn) => fn.Properties.Environment?.Variables?.WOS_ASSETS_BUCKET !== undefined,
    )
    expect(publishers).toHaveLength(2)
    for (const fn of publishers) {
      const roleId = fn.Properties.Role['Fn::GetAtt'][0] as string
      const onAssets = Object.values(web.findResources('AWS::IAM::Policy'))
        .filter((policy) => policy.Properties.Roles.some((role: { Ref?: string }) => role.Ref === roleId))
        .flatMap(
          (policy) =>
            policy.Properties.PolicyDocument.Statement as {
              Effect: string
              Action: string | string[]
              Resource: unknown
            }[],
        )
        .filter((statement) => JSON.stringify(statement.Resource).includes('AssetsBucket'))
      // GetObjectTagging comes with the read grant
      expect(onAssets.flatMap((statement) => [statement.Action].flat())).toContain('s3:GetObject*')
      const tagging = onAssets.filter((statement) =>
        [statement.Action].flat().some((action) => action.includes('Tagging')),
      )
      expect(tagging).toHaveLength(1)
      expect(tagging[0]).toMatchObject({ Effect: 'Allow', Action: 's3:PutObjectTagging' })
      expect([tagging[0]!.Resource].flat()).toHaveLength(1)
      expect(JSON.stringify(tagging[0]!.Resource)).toMatch(/AssetsBucket.*"\/assets\/\*"/)
    }
  })

  it('trips/index.json rides the mutable 30 s class, ordered before immutable trips/*', () => {
    const dist = Object.values(templates.web!.findResources('AWS::CloudFront::Distribution'))[0]!
    const behaviors = dist.Properties.DistributionConfig.CacheBehaviors as {
      PathPattern: string
      CachePolicyId: unknown
    }[]
    const index = behaviors.findIndex((b) => b.PathPattern === 'trips/index.json')
    const wildcard = behaviors.findIndex((b) => b.PathPattern === 'trips/*')
    expect(index).toBeGreaterThanOrEqual(0)
    expect(wildcard).toBeGreaterThanOrEqual(0)
    // CloudFront matches behaviors in listed order — the carve-out must precede
    // the wildcard or the publisher-maintained index caches for a year
    expect(index).toBeLessThan(wildcard)
    const dataJson = behaviors.find((b) => b.PathPattern === '*/data.json')!
    expect(behaviors[index]!.CachePolicyId).toEqual(dataJson.CachePolicyId)
    expect(behaviors[index]!.CachePolicyId).not.toEqual(behaviors[wildcard]!.CachePolicyId)
  })

  it('MSF app is defined (FLINK-2_3, snapshots on) but never auto-started', () => {
    templates.flink!.hasResourceProperties('AWS::KinesisAnalyticsV2::Application', {
      RuntimeEnvironment: 'FLINK-2_3',
      ApplicationConfiguration: {
        ApplicationSnapshotConfiguration: { SnapshotsEnabled: true },
      },
    })
  })

  // flink-ci runs RuntimeVersionTest, the same check from the JAR's side.
  it('MSF runtime runs the Flink version flink/build.gradle builds the JAR against', () => {
    const gradle = readFileSync(new URL('../../flink/build.gradle', import.meta.url), 'utf8')
    const version = /^def flinkVersion = '(\d+)\.(\d+)\.\d+'$/m.exec(gradle)
    expect(version, 'flinkVersion in flink/build.gradle').not.toBeNull()
    const [app] = Object.values(templates.flink!.findResources('AWS::KinesisAnalyticsV2::Application'))
    expect(app!.Properties.RuntimeEnvironment).toBe(`FLINK-${version![1]}_${version![2]}`)
  })

  it('MSF property map carries the bus secret ARN, never SASL values (runtime resolution)', () => {
    templates.flink!.hasResourceProperties('AWS::KinesisAnalyticsV2::Application', {
      ApplicationConfiguration: Match.objectLike({
        EnvironmentProperties: {
          PropertyGroups: [
            Match.objectLike({
              PropertyGroupId: 'wos.flink',
              PropertyMap: Match.objectLike({
                'secret.arn': Match.anyValue(),
                'sasl.username': Match.absent(),
                'sasl.password': Match.absent(),
              }),
            }),
          ],
        },
      }),
    })
  })
})

describe('public MCP + custom domain (owner decisions, 2026-07-03)', () => {
  it('the zone always deploys; certs/aliases wait for domainReady', () => {
    templates.dns!.resourceCountIs('AWS::Route53::HostedZone', 1)
    templates.dns!.resourceCountIs('AWS::CertificateManager::Certificate', 0)
    templates.web!.resourceCountIs('AWS::Route53::RecordSet', 0)
    templates.api!.resourceCountIs('AWS::ApiGatewayV2::DomainName', 0)
  })

  it('domainReady=true adds the cert, blog alias, and api custom domain', () => {
    const ready = makeApp({ domainReady: 'true' })
    Template.fromStack(ready.dns).hasResourceProperties(
      'AWS::CertificateManager::Certificate',
      {
        DomainName: 'travel.michaelwheeler.ai',
        SubjectAlternativeNames: ['api.travel.michaelwheeler.ai'],
      },
    )
    Template.fromStack(ready.web).hasResourceProperties('AWS::Route53::RecordSet', {
      Name: 'travel.michaelwheeler.ai.',
      Type: 'A',
    })
    Template.fromStack(ready.api).hasResourceProperties('AWS::ApiGatewayV2::DomainName', {
      DomainName: 'api.travel.michaelwheeler.ai',
    })
  })

  it('the distribution fronts /mcp with the origin-verify header and a WAF rate rule', () => {
    const dist = Object.values(templates.web!.findResources('AWS::CloudFront::Distribution'))[0]!
    const config = dist.Properties.DistributionConfig
    expect(config.WebACLId).toBeDefined()
    const mcpBehavior = config.CacheBehaviors.find(
      (b: { PathPattern: string }) => b.PathPattern === 'mcp*',
    )
    expect(mcpBehavior).toBeDefined()
    expect(mcpBehavior.AllowedMethods).toContain('POST')
    const mcpOrigin = config.Origins.find((o: { Id: string }) =>
      JSON.stringify(o).includes('x-origin-verify'),
    )
    expect(mcpOrigin).toBeDefined()

    templates.web!.hasResourceProperties('AWS::WAFv2::WebACL', {
      Scope: 'CLOUDFRONT',
      Rules: [
        {
          Name: 'mcp-rate-per-ip',
          Statement: { RateBasedStatement: { Limit: 300, AggregateKeyType: 'IP' } },
        },
      ],
    })
  })

  it('the MCP λ is public-flagged and origin-locked; concurrency cap is opt-in', () => {
    const fns = templates.mcp!.findResources('AWS::Lambda::Function')
    const mcpFn = Object.values(fns).find(
      (fn) => fn.Properties.Environment?.Variables?.WOS_MCP_PUBLIC !== undefined,
    )!
    expect(mcpFn.Properties.Environment.Variables.WOS_MCP_PUBLIC).toBe('true')
    expect(mcpFn.Properties.Environment.Variables.WOS_ORIGIN_VERIFY_SECRET_ARN).toBeDefined()
    // unset by default (fresh accounts can't reserve below the 10-unreserved floor)
    expect(mcpFn.Properties.ReservedConcurrentExecutions).toBeUndefined()
  })

  it('mcpReservedConcurrency context turns the backstop on', () => {
    const capped = makeApp({ mcpReservedConcurrency: '25' })
    const fns = Template.fromStack(capped.mcp).findResources('AWS::Lambda::Function')
    const mcpFn = Object.values(fns).find(
      (fn) => fn.Properties.Environment?.Variables?.WOS_MCP_PUBLIC !== undefined,
    )!
    expect(mcpFn.Properties.ReservedConcurrentExecutions).toBe(25)
  })

  it('mcpPublic=false flips the flag off', () => {
    const closed = makeApp({ mcpPublic: 'false' })
    const fns = Template.fromStack(closed.mcp).findResources('AWS::Lambda::Function')
    const mcpFn = Object.values(fns).find(
      (fn) => fn.Properties.Environment?.Variables?.WOS_MCP_PUBLIC !== undefined,
    )!
    expect(mcpFn.Properties.Environment.Variables.WOS_MCP_PUBLIC).toBe('false')
  })
})

describe('path-style trip deep links (/trips/<id>/ serves the viewer shell)', () => {
  it('rewrites trip pages via a viewer-request function scoped to trips behaviors', () => {
    const dist = Object.values(templates.web!.findResources('AWS::CloudFront::Distribution'))[0]!
    const config = dist.Properties.DistributionConfig

    // NOT distribution-wide error responses: those would also turn /mcp
    // errors (WAF rate-limit 403s included) and real trips/* JSON 404s into
    // 200 text/html for every behavior on the distribution.
    expect(config.CustomErrorResponses).toBeUndefined()

    // trips/*/ (the page URL) must outrank trips/* (the asset catch-all)
    const patterns = config.CacheBehaviors.map((b: { PathPattern: string }) => b.PathPattern)
    expect(patterns).toContain('trips/*/')
    expect(patterns.indexOf('trips/*/')).toBeLessThan(patterns.indexOf('trips/*'))

    const byPattern = (p: string) =>
      config.CacheBehaviors.find((b: { PathPattern: string }) => b.PathPattern === p)
    const page = byPattern('trips/*/')
    const assets = byPattern('trips/*')

    // the rewrite runs on the page behavior; the asset behavior carries the
    // same function so /trips/<id> (no slash) can 301 to the canonical form
    expect(page.FunctionAssociations?.[0]?.EventType).toBe('viewer-request')
    expect(assets.FunctionAssociations?.[0]?.EventType).toBe('viewer-request')

    // the shell changes every viewer deploy — it must not ride the
    // immutable-assets cache policy the trips/* behavior uses
    expect(page.CachePolicyId).not.toEqual(assets.CachePolicyId)

    // /mcp is untouched
    expect(byPattern('mcp*').FunctionAssociations ?? []).toHaveLength(0)

    // and the function itself rewrites trip pages to the root shell
    const fns = Object.values(templates.web!.findResources('AWS::CloudFront::Function'))
    expect(fns).toHaveLength(1)
    expect(fns[0]!.Properties.FunctionCode).toContain('/index.html')
    expect(fns[0]!.Properties.FunctionConfig.Runtime).toBe('cloudfront-js-2.0')
  })
})

describe('security headers (web/src/securityHeaders.ts)', () => {
  const policies = () => templates.web!.findResources('AWS::CloudFront::ResponseHeadersPolicy')

  it('CloudFront sends the headers that vite preview sends, and no others', () => {
    expect(Object.keys(policies())).toHaveLength(1)
    const config = Object.values(policies())[0]!.Properties.ResponseHeadersPolicyConfig
    expect(Object.keys(config).sort()).toEqual(['Comment', 'Name', 'SecurityHeadersConfig'])
    const {
      ContentSecurityPolicy: csp,
      StrictTransportSecurity: hsts,
      ContentTypeOptions: nosniff,
      ReferrerPolicy: referrer,
      ...others
    } = config.SecurityHeadersConfig
    expect(others).toEqual({})
    // the policy's value replaces any such header an object in the bucket carries
    for (const header of [csp, hsts, nosniff, referrer]) expect(header.Override).toBe(true)
    expect(hsts.IncludeSubdomains).toBeUndefined()
    expect(hsts.Preload).toBeUndefined()
    expect({
      'Content-Security-Policy': csp.ContentSecurityPolicy,
      'Strict-Transport-Security': `max-age=${hsts.AccessControlMaxAgeSec}`,
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': referrer.ReferrerPolicy,
    }).toEqual(SECURITY_HEADERS)
  })

  it("every behavior sends them except those of /mcp's origin", () => {
    type Behavior = { PathPattern?: string; TargetOriginId: string; ResponseHeadersPolicyId?: unknown }
    const dist = Object.values(templates.web!.findResources('AWS::CloudFront::Distribution'))[0]!
    const config = dist.Properties.DistributionConfig
    const policy = { Ref: Object.keys(policies())[0] }
    const behaviors: Behavior[] = [config.DefaultCacheBehavior, ...config.CacheBehaviors]
    // The MCP function answers clients other than browsers.
    const mcpOrigin = behaviors.find((b) => b.PathPattern === 'mcp*')?.TargetOriginId
    expect(mcpOrigin).toBeDefined()
    for (const b of behaviors) {
      const path = b.PathPattern ?? 'the default behavior'
      if (b.TargetOriginId === mcpOrigin) expect(b.ResponseHeadersPolicyId, path).toBeUndefined()
      else expect(b.ResponseHeadersPolicyId, path).toEqual(policy)
    }
  })
})

describe('mode flags (PRD §5.2, D-2)', () => {
  it('selfhost kafka mode fails loudly until implemented', () => {
    expect(() => makeApp({ kafkaMode: 'selfhost' })).toThrow(/selfhost/)
  })
  it('rejects unknown modes', () => {
    expect(() => makeApp({ kafkaMode: 'sqs' })).toThrow(/kafkaMode/)
    expect(() => makeApp({ graphMode: 'janusgraph' })).toThrow(/graphMode/)
  })
})

describe('CI smoke permissions (PRD §15 post-deploy smoke)', () => {
  it('the deploy role can poll + clean the ledger, and nothing more of DynamoDB', () => {
    const policies = templates.ci!.findResources('AWS::IAM::Policy')
    const statements = Object.values(policies).flatMap(
      (p) => p.Properties.PolicyDocument.Statement as { Action: unknown; Resource: unknown }[],
    )
    const ddb = statements.filter((s) =>
      (Array.isArray(s.Action) ? s.Action : [s.Action]).some(
        (a) => typeof a === 'string' && a.startsWith('dynamodb:'),
      ),
    )
    expect(ddb).toHaveLength(1)
    const actions = (Array.isArray(ddb[0]!.Action) ? ddb[0]!.Action : [ddb[0]!.Action]) as string[]
    expect(actions.sort()).toEqual(['dynamodb:DeleteItem', 'dynamodb:GetItem'])
    // scoped to the ledger table import, never a wildcard
    expect(JSON.stringify(ddb[0]!.Resource)).not.toContain('"*"')
  })

  it('the smoke can delete its own archive object, scoped to events/* only', () => {
    const policies = templates.ci!.findResources('AWS::IAM::Policy')
    const statements = Object.values(policies).flatMap(
      (p) => p.Properties.PolicyDocument.Statement as { Action: unknown; Resource: unknown }[],
    )
    // The archive-cleanup statement is the DeleteObject one NOT part of the
    // web/artifact sync (that one also carries PutObject/ListBucket/etc.).
    const cleanup = statements.filter((s) => {
      const actions = Array.isArray(s.Action) ? s.Action : [s.Action]
      return actions.length === 1 && actions[0] === 's3:DeleteObject'
    })
    expect(cleanup).toHaveLength(1)
    // least privilege: DeleteObject only, scoped to the archive bucket's
    // events/ prefix — never a wildcard bucket or the whole bucket.
    const resource = JSON.stringify(cleanup[0]!.Resource)
    expect(resource).toContain('events/*')
    expect(resource).not.toContain('"*"')
  })

  it('the smoke can read the AuraDB secret to DETACH DELETE its graph node, and nothing wider', () => {
    // The resolve-graph-creds deploy step reads the AuraSecret AS this role to
    // hand smoke.ts the bolt uri/user/password for its DETACH DELETE. Without
    // this grant the step WARNed + skipped and leaked a :Synthetic smoke node
    // into the prod graph (2026-07-08). Least privilege: GetSecretValue only,
    // scoped to the one WosGraphStack secret — no DescribeSecret, no wildcard.
    const policies = templates.ci!.findResources('AWS::IAM::Policy')
    const statements = Object.values(policies).flatMap(
      (p) => p.Properties.PolicyDocument.Statement as { Action: unknown; Resource: unknown }[],
    )
    const secretReads = statements.filter((s) =>
      (Array.isArray(s.Action) ? s.Action : [s.Action]).some(
        (a) => typeof a === 'string' && a.startsWith('secretsmanager:'),
      ),
    )
    expect(secretReads).toHaveLength(1)
    const actions = (
      Array.isArray(secretReads[0]!.Action) ? secretReads[0]!.Action : [secretReads[0]!.Action]
    ) as string[]
    expect(actions.sort()).toEqual(['secretsmanager:GetSecretValue'])
    // scoped to the cross-stack AuraSecret ARN, never a wildcard
    const resource = JSON.stringify(secretReads[0]!.Resource)
    expect(resource).not.toContain('"*"')
    expect(resource).toContain('AuraSecret')
  })
})

describe('public MCP endpoint output (CI smoke target)', () => {
  it('the live publisher can drop deleted photos from this distribution only', () => {
    const functions = templates.web!.findResources('AWS::Lambda::Function', {
      Properties: { Environment: { Variables: { WOS_DEBOUNCE_SEC: Match.anyValue() } } },
    })
    const [fn] = Object.values(functions)
    expect(Object.keys(fn!.Properties.Environment.Variables)).toContain('WOS_DISTRIBUTION_ID')
    const statements = Object.values(templates.web!.findResources('AWS::IAM::Policy'))
      .flatMap((policy) => policy.Properties.PolicyDocument.Statement as { Action: unknown; Resource: unknown }[])
      .filter((statement) => JSON.stringify(statement.Action).includes('cloudfront:CreateInvalidation'))
    expect(statements).toHaveLength(1)
    expect(JSON.stringify(statements[0]!.Resource)).toContain('distribution/')
  })

  it('WosWebStack exports the CloudFront /mcp URL, not the origin-locked Function URL', () => {
    const outputs = templates.web!.toJSON().Outputs as Record<string, { Value: unknown }>
    const mcp = outputs.McpPublicUrl
    expect(mcp).toBeDefined()
    const value = JSON.stringify(mcp!.Value)
    expect(value).toContain('/mcp')
    expect(value).not.toContain('lambda-url') // the raw Function URL 403s by design
  })
})

describe('runtime secret resolution (no deploy-time secret embedding)', () => {
  // λ env vars carry secret ARNs resolved at cold start — deploy-time
  // {{resolve:secretsmanager:…}} refs go stale. History: docs/SECURITY_IAM.md.
  it('no lambda environment embeds a secretsmanager dynamic reference', () => {
    for (const [name, template] of Object.entries(templates)) {
      for (const fn of Object.values(template.findResources('AWS::Lambda::Function'))) {
        expect(
          JSON.stringify(fn.Properties.Environment?.Variables ?? {}),
          `a ${name} λ env still embeds a secret value`,
        ).not.toContain('{{resolve:secretsmanager')
      }
    }
  })

  it('the six former embed sites carry secret ARNs instead', () => {
    const envsWith = (template: Template, marker: string) => {
      const fns = Object.values(template.findResources('AWS::Lambda::Function')).filter(
        (fn) => (fn.Properties.Environment?.Variables ?? {})[marker] !== undefined,
      )
      expect(fns.length, `no fn with ${marker}`).toBeGreaterThan(0)
      return fns.map((fn) => fn.Properties.Environment.Variables)
    }
    envsWith(templates.api!, 'WOS_KAFKA_SECRET_ARN')
    for (const vars of envsWith(templates.graph!, 'WOS_KAFKA_SECRET_ARN')) {
      expect(vars.WOS_GRAPH_SECRET_ARN).toBeDefined()
    }
    for (const vars of envsWith(templates.mcp!, 'WOS_GRAPH_SECRET_ARN')) {
      expect(vars.WOS_ORIGIN_VERIFY_SECRET_ARN).toBeDefined()
    }
    // both publishers read the graph
    expect(envsWith(templates.web!, 'WOS_GRAPH_SECRET_ARN')).toHaveLength(2)
    for (const vars of envsWith(templates.bot!, 'WOS_OWNER_TOKEN_SECRET_ARN')) {
      expect(vars.WOS_GRAPH_SECRET_ARN).toBeDefined()
    }
  })

  it('every stack that hands out a secret ARN also grants GetSecretValue', () => {
    // The produce λ (api) and MCP λ (origin-verify) grants are the two that
    // did not already exist for other reasons — assert the whole set anyway.
    for (const name of ['api', 'graph', 'mcp', 'web', 'bot'] as const) {
      const statements = Object.values(
        templates[name]!.findResources('AWS::IAM::Policy'),
      ).flatMap(
        (p) => p.Properties.PolicyDocument.Statement as { Action: string | string[] }[],
      )
      const secretReads = statements.filter((s) =>
        (Array.isArray(s.Action) ? s.Action : [s.Action]).includes(
          'secretsmanager:GetSecretValue',
        ),
      )
      expect(secretReads.length, `${name} grants no secret reads`).toBeGreaterThan(0)
    }
  })
})

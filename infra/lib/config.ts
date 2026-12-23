import type { App } from 'aws-cdk-lib'

export interface WosConfig {
  kafkaMode: 'confluent' | 'selfhost'
  graphMode: 'aura' | 'neptune'
  /** Confluent bootstrap servers: every deploy path re-passes this from SSM
   *  `/wos/kafka/bootstrap` so it never reverts to the placeholder default
   *  below (docs/DELIVERY.md). */
  confluentBootstrap: string
  alertEmail: string
  budgetUsd: number
  /**
   * The repository as GitHub names it in OIDC tokens: `owner@id/name@id`. The
   * ids survive a rename. `gh api repos/<owner>/<name>/actions/oidc/customization/sub`
   * prints it.
   */
  githubRepo: string
  /**
   * anonymous MCP access with the seven tools friends get (owner's
   * public-by-intent decision); what stays owner-only is listed at
   * WOS_MCP_PUBLIC in mcp-stack.ts
   */
  mcpPublic: boolean
  /** custom domain; the hosted zone always deploys, certs/aliases only when ready */
  domainName: string
  /** true in cdk.json (the NS delegation is live); the code default stays false so tests synth the pre-delegation path */
  domainReady: boolean
  /**
   * MCP λ reserved concurrency (public-flood backstop). Undefined = unset:
   * a brand-new account's concurrency ceiling is too low to reserve any
   * (AWS enforces a 10-unreserved floor), so this stays off until the
   * account limit is raised. The WAF rate rule is the front-line control.
   */
  mcpReservedConcurrency?: number
  /**
   * The Anthropic federation rule the responder signs in through, and the
   * organization, service account and workspace that rule names. The IDs
   * identify resources and grant nothing, so cdk.json holds them. A synth
   * without them reports an error on WosBotStack.
   */
  anthropicFederationRuleId?: string
  anthropicOrganizationId?: string
  anthropicServiceAccountId?: string
  anthropicWorkspaceId?: string
}

export function configFrom(app: App): WosConfig {
  const kafkaMode = (app.node.tryGetContext('kafkaMode') as string | undefined) ?? 'confluent'
  const graphMode = (app.node.tryGetContext('graphMode') as string | undefined) ?? 'aura'
  if (kafkaMode !== 'confluent' && kafkaMode !== 'selfhost') {
    throw new Error(`kafkaMode must be confluent|selfhost, got ${kafkaMode}`)
  }
  if (kafkaMode === 'selfhost') {
    throw new Error(
      'kafkaMode=selfhost is specced (PRD §5.2) but not implemented yet — implement confluent first',
    )
  }
  if (graphMode !== 'aura' && graphMode !== 'neptune') {
    throw new Error(`graphMode must be aura|neptune, got ${graphMode}`)
  }
  return {
    kafkaMode,
    graphMode,
    confluentBootstrap:
      (app.node.tryGetContext('confluentBootstrap') as string | undefined) ??
      'pending-signup.confluent.cloud:9092',
    alertEmail: (app.node.tryGetContext('alertEmail') as string | undefined) ?? 'mbw@mbw.dev',
    budgetUsd: Number(app.node.tryGetContext('budgetUsd') ?? 60),
    githubRepo:
      (app.node.tryGetContext('githubRepo') as string | undefined) ??
      'mikewheel@22365522/wandering_os@1286418195',
    mcpPublic: String(app.node.tryGetContext('mcpPublic') ?? 'true') === 'true',
    domainName: (app.node.tryGetContext('domainName') as string | undefined) ?? 'travel.michaelwheeler.ai',
    domainReady: String(app.node.tryGetContext('domainReady') ?? 'false') === 'true',
    mcpReservedConcurrency: app.node.tryGetContext('mcpReservedConcurrency') !== undefined
      ? Number(app.node.tryGetContext('mcpReservedConcurrency'))
      : undefined,
    anthropicFederationRuleId: app.node.tryGetContext('anthropicFederationRuleId') as string | undefined,
    anthropicOrganizationId: app.node.tryGetContext('anthropicOrganizationId') as string | undefined,
    anthropicServiceAccountId: app.node.tryGetContext('anthropicServiceAccountId') as string | undefined,
    anthropicWorkspaceId: app.node.tryGetContext('anthropicWorkspaceId') as string | undefined,
  }
}

import type { App } from 'aws-cdk-lib'

export interface WosConfig {
  kafkaMode: 'confluent' | 'selfhost'
  graphMode: 'aura' | 'neptune'
  /** Confluent bootstrap servers. Seeded on the first backend deploy via
   *  `--confluent-bootstrap`; thereafter every deploy path re-passes it from SSM
   *  `/wos/kafka/bootstrap` (bootstrap/_common.sh `kafka_bootstrap_ctx`, and the
   *  CI backend workflow) so a partial `cdk deploy` never reverts it to the
   *  placeholder default below. */
  confluentBootstrap: string
  alertEmail: string
  budgetUsd: number
  githubRepo: string
  /** anonymous full-toolset MCP access (owner's public-by-intent decision) */
  mcpPublic: boolean
  /**
   * Bump to force CloudFormation to re-resolve the secret-derived λ env vars.
   * Dynamic references ({{resolve:secretsmanager:…}}) only re-resolve when
   * the Environment property changes, so filling a secret + redeploying an
   * unchanged template is a NO-OP — MCP and the publishers once kept the
   * AuraSecret placeholder through several deploys because of this. Passed by
   * put-secrets.sh / deploy-backend --rotate-secrets as -c secretsEpoch=<ts>.
   */
  secretsEpoch: string
  /** custom domain; the hosted zone always deploys, certs/aliases only when ready */
  domainName: string
  /** flip to true AFTER the NS delegation for the subdomain is live */
  domainReady: boolean
  /**
   * MCP λ reserved concurrency (public-flood backstop). Undefined = unset:
   * a brand-new account's concurrency ceiling is too low to reserve any
   * (AWS enforces a 10-unreserved floor), so this stays off until the
   * account limit is raised. The WAF rate rule is the front-line control.
   */
  mcpReservedConcurrency?: number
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
      'mikewheel/basic_event_producer_ios',
    mcpPublic: String(app.node.tryGetContext('mcpPublic') ?? 'true') === 'true',
    secretsEpoch: String(app.node.tryGetContext('secretsEpoch') ?? '0'),
    domainName: (app.node.tryGetContext('domainName') as string | undefined) ?? 'travel.michaelwheeler.ai',
    domainReady: String(app.node.tryGetContext('domainReady') ?? 'false') === 'true',
    mcpReservedConcurrency: app.node.tryGetContext('mcpReservedConcurrency') !== undefined
      ? Number(app.node.tryGetContext('mcpReservedConcurrency'))
      : undefined,
  }
}

import type { App } from 'aws-cdk-lib'

export interface WosConfig {
  kafkaMode: 'confluent' | 'selfhost'
  graphMode: 'aura' | 'neptune'
  /** Confluent bootstrap servers — set after signup via `-c confluentBootstrap=…` or cdk.context.json. */
  confluentBootstrap: string
  alertEmail: string
  budgetUsd: number
  githubRepo: string
  /** anonymous full-toolset MCP access (owner's public-by-intent decision) */
  mcpPublic: boolean
  /** custom domain; the hosted zone always deploys, certs/aliases only when ready */
  domainName: string
  /** flip to true AFTER the NS delegation for the subdomain is live */
  domainReady: boolean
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
    domainName: (app.node.tryGetContext('domainName') as string | undefined) ?? 'travel.michaelwheeler.ai',
    domainReady: String(app.node.tryGetContext('domainReady') ?? 'false') === 'true',
  }
}

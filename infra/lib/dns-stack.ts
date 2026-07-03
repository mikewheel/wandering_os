import { CfnOutput, Stack, type StackProps } from 'aws-cdk-lib'
import type { Construct } from 'constructs'
import * as route53 from 'aws-cdk-lib/aws-route53'
import * as acm from 'aws-cdk-lib/aws-certificatemanager'
import { Fn } from 'aws-cdk-lib'
import { applyStandardTags } from './tags.js'
import type { WosConfig } from './config.js'

export interface DnsStackProps extends StackProps {
  config: WosConfig
}

/**
 * WosDnsStack: the delegated subdomain zone (travel.michaelwheeler.ai) lives
 * in THIS account; the parent zone (michaelwheeler.ai) lives in the
 * management account, which adds one NS record pointing here — the single
 * manual step, printed by the NameServers output.
 *
 * The zone always deploys. The certificate only deploys once
 * `domainReady=true` (cdk.json context), because ACM DNS validation cannot
 * complete until the delegation is live and a waiting cert would stall the
 * whole `cdk deploy --all` for hours.
 *
 * Cost (§16 invariant): hosted zone $0.50/mo; ACM certs free.
 */
export class DnsStack extends Stack {
  readonly zone: route53.PublicHostedZone
  /** covers <domain> and api.<domain>; present only when domainReady */
  readonly certificate?: acm.Certificate

  constructor(scope: Construct, id: string, props: DnsStackProps) {
    super(scope, id, props)

    const { domainName, domainReady } = props.config

    this.zone = new route53.PublicHostedZone(this, 'Zone', {
      zoneName: domainName,
      comment: 'wandering-os — delegated from the management account parent zone',
    })

    if (domainReady) {
      this.certificate = new acm.Certificate(this, 'Certificate', {
        domainName,
        subjectAlternativeNames: [`api.${domainName}`],
        validation: acm.CertificateValidation.fromDns(this.zone),
      })
      new CfnOutput(this, 'CertificateArn', { value: this.certificate.certificateArn })
    }

    new CfnOutput(this, 'NameServers', {
      value: Fn.join(' ', this.zone.hostedZoneNameServers ?? []),
      description: `Add an NS record named '${domainName.split('.')[0]}' in the parent zone (management account) with these four servers, then flip domainReady=true in infra/cdk.json`,
    })

    applyStandardTags(this)
  }
}

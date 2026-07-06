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
 * in THIS account; the parent zone adds one NS record pointing here — the
 * single manual step (docs/GETTING_STARTED.md). The zone always deploys; the
 * certificate only once `domainReady=true`, because ACM DNS validation stalls
 * until the delegation is live. Cost (§16): hosted zone $0.50/mo; certs free.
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

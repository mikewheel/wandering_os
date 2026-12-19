# WosDnsStack

The Route 53 hosted zone for `travel.michaelwheeler.ai` and one ACM certificate covering that name and `api.travel.michaelwheeler.ai`. Source: [lib/dns-stack.ts](../lib/dns-stack.ts).

![Zone delegation, records and certificate](../../docs/diagrams/stack-dns.svg)

## Resources

| Logical name | Service | Created when |
| --- | --- | --- |
| `Zone` | Route 53 public hosted zone | always |
| `Certificate` | ACM, DNS-validated against the zone | `domainReady=true` |

Other stacks add their own records to the zone:

- [WosWebStack](wos-web-stack.md) points the domain at CloudFront.
- [WosApiStack](wos-api-stack.md) points `api.` at API Gateway.

CloudFront only accepts certificates from `us-east-1`, and API Gateway needs one from its own region. Every stack deploys to `us-east-1`, so one certificate serves both.

## Setting up the domain

The parent zone `michaelwheeler.ai` is in a separate AWS account, so one step is manual.

1. Deploy with `domainReady=false`. Only the zone is created.
2. Copy the four servers from the `NameServers` output into an NS record named `travel` in the parent zone.
3. Wait until `dig NS travel.michaelwheeler.ai` returns those servers.
4. Set `domainReady` to `true` in [cdk.json](../cdk.json) and deploy. The certificate validates in minutes, and the CloudFront alias and API custom domain are created.

With `domainReady=true` and no delegation, the deploy hangs while ACM waits for validation.

## Configuration

| Context key | Code default | `cdk.json` |
| --- | --- | --- |
| `domainName` | `travel.michaelwheeler.ai` | same |
| `domainReady` | `false` | `true` |

## Outputs

| Output | Value |
| --- | --- |
| `NameServers` | The zone's four name servers |
| `CertificateArn` | Present when `domainReady=true` |

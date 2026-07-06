# WosDnsStack — the DNS zone and TLS certificate

WosDnsStack owns the naming and encryption identity of the public site: a
Route 53 hosted zone for `travel.michaelwheeler.ai` (Route 53 is AWS's DNS
service; a hosted zone is the container for a domain's DNS records) and one
ACM TLS certificate (AWS Certificate Manager issues certificates for free)
covering both `travel.michaelwheeler.ai` and `api.travel.michaelwheeler.ai`.
It is the smallest stack in the platform — two resources — but its two-phase
deploy design is what lets a full deploy succeed on a brand-new AWS account.
It is one CDK stack (a TypeScript program that compiles to one AWS
CloudFormation stack — a group of cloud resources deployed as a unit), defined
in [infra/lib/dns-stack.ts](../lib/dns-stack.ts).

![WosDnsStack diagram](../../docs/diagrams/stack-dns.svg)

Diagram index, sources, and editable Lucid versions: [docs/diagrams](../../docs/diagrams/README.md)

## How it fits

The parent domain `michaelwheeler.ai` lives in a separate management AWS
account (166047286217 — see
[docs/GETTING_STARTED.md](../../docs/GETTING_STARTED.md)). This stack creates
a delegated child zone for the `travel` subdomain in the platform account, so
the platform manages its own records without touching the parent. Other
stacks then populate the zone: [WosWebStack](wos-web-stack.md) creates the
apex alias pointing at CloudFront, and WosApiStack
([infra/lib/api-stack.ts](../lib/api-stack.ts)) creates the
`api.travel.michaelwheeler.ai` alias pointing at API Gateway. Both attach this
stack's certificate. WosDnsStack itself owns only the zone and the
certificate.

| Direction | Resource | Purpose |
| --- | --- | --- |
| Produces | Route 53 hosted zone `travel.michaelwheeler.ai` | DNS records for the site and the API |
| Produces | ACM certificate (`travel.` + `api.travel.` names) | TLS for CloudFront and the API custom domain |
| Consumed by | WosWebStack, WosApiStack | alias records and certificate attachment |
| Depends on | one NS record in the parent zone (manual, management account) | delegation that makes the child zone resolvable |

Build and test: `cd infra && npm install && npm test` plus `npm run synth`
(both run without AWS credentials;
[infra/test/synth.test.ts](../test/synth.test.ts) asserts the behavior with
`domainReady` on and off). Deploys ship via CI on merge to `main`; first-time
and break-glass deploys use `just bootstrap-*`.

## The two-phase deploy: zone first, certificate after delegation

The stack deliberately does not create everything at once, and the
`domainReady` context flag is the switch between the phases.

**Phase 1 — zone only.** On a fresh account `domainReady` defaults to `false`.
The stack deploys only the hosted zone and prints the `NameServers` output:
the four name servers AWS assigned to it. Copying those into a single NS
record named `travel` in the parent zone (in the management account) is the
one manual DNS step in the whole platform.

Why not issue the certificate immediately? ACM proves you control a domain by
looking up a DNS record it asks you to create ("DNS validation"). Until the NS
delegation
exists in the parent zone, that lookup cannot succeed — and CloudFormation
sits and waits on the pending certificate, stalling the entire
`cdk deploy --all` for hours.

**Phase 2 — certificate.** Once the delegation resolves, set
`domainReady=true` in [infra/cdk.json](../cdk.json) and redeploy. The
certificate now validates in minutes. The same flag simultaneously unlocks the
consumers: the CloudFront domain alias and Route 53 record in WosWebStack and
the API custom domain in WosApiStack. For the live deployment both phases are
complete — [infra/cdk.json](../cdk.json) sets `domainReady: true` — so any
output text or comment telling you to flip the flag describes a step that has
already been done.

## One certificate for both names — a us-east-1 quirk

The certificate's subject is `travel.michaelwheeler.ai`, with
`api.travel.michaelwheeler.ai` as a subject alternative name, DNS-validated
against the child zone ([infra/lib/dns-stack.ts](../lib/dns-stack.ts)).

Serving two consumers with one certificate works only because of where it
lives. CloudFront accepts certificates exclusively from the `us-east-1`
region, no matter where the rest of your infrastructure runs; an API Gateway
regional custom domain needs a certificate in its own region. Those are
normally two certificates in two regions — but every Wandering OS stack
deploys to `us-east-1` ([infra/bin/wos.ts](../bin/wos.ts)), so both
requirements point at the same region and a single certificate satisfies
CloudFront and API Gateway at once. If the platform ever moved to another
region, this stack would need to split the certificate: a `us-east-1` one for
CloudFront and a regional one for the API.

## What is in the zone once everything is deployed

Besides the NS and SOA records every zone gets, the live zone holds four
records, none created by this stack directly: the apex A-record alias to the
CloudFront distribution (WosWebStack), the `api.` A-record alias to API
Gateway (WosApiStack), and two CNAME records ACM created to validate the
certificate.

## Configuration and outputs

Context flags (parsed in [infra/lib/config.ts](../lib/config.ts)):

| Flag | Default | Live value | Effect |
| --- | --- | --- | --- |
| `domainName` | `travel.michaelwheeler.ai` | same | zone name and certificate subject |
| `domainReady` | `false` | `true` | gates the certificate here, and the aliases and custom domains in WosWebStack and WosApiStack |

Outputs:

- `NameServers` — the four name servers to paste into the parent zone
  (always present).
- `CertificateArn` — only when `domainReady=true`.

Cost, recorded per the project's FinOps invariant: the hosted zone is
$0.50/month; ACM certificates are free.

## Where to look next

- [wos-web-stack.md](wos-web-stack.md) — how the certificate and alias attach
  to CloudFront.
- [infra/lib/api-stack.ts](../lib/api-stack.ts) — the `api.` custom domain and
  its alias record.
- [docs/GETTING_STARTED.md](../../docs/GETTING_STARTED.md) — the bootstrap
  sequence, including the manual NS-delegation step.

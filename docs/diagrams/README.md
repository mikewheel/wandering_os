# System diagrams

Every diagram of Wandering OS exists twice, with the same boxes, arrows, and labels in both:

- **Lucid** (linked below) — the editable originals, drawn with the AWS Architecture icon set.
  They live in the Lucid folder "Wandering OS" under the owner's account.
- **Mermaid** — a text-based twin checked into this folder: source in [src/](src/), rendered
  SVG next to this file. The SVGs are what the other docs embed.

The duplication is deliberate: it lets us compare the two tools side by side and keeps a
rendered copy in the repo that needs no Lucid account to view.

## Index

| Diagram | What it shows | Rendered | Lucid original |
|---|---|---|---|
| System context (C4 level 1) | Who uses the system and which external services it depends on | [SVG](c4-context.svg) | [WOS C4-1+2](https://lucid.app/lucidchart/7fe9f3df-fab7-4f07-bb02-7795e4ca4821/edit), page 1 |
| Containers (C4 level 2) | Every running piece and every arrow between them | [SVG](c4-containers.svg) | [WOS C4-1+2](https://lucid.app/lucidchart/7fe9f3df-fab7-4f07-bb02-7795e4ca4821/edit), page 2 |
| WosCoreStack | Buckets, tables, the token parameter, and the cost controls | [SVG](stack-core.svg) | [Core and CI](https://lucid.app/lucidchart/cb335955-49f0-48f7-9fc0-c55ce5c1f303/edit), page 1 |
| WosCiStack | The GitHub OIDC deploy role and its exact grants | [SVG](stack-ci.svg) | [Core and CI](https://lucid.app/lucidchart/cb335955-49f0-48f7-9fc0-c55ce5c1f303/edit), page 2 |
| WosBusStack | Kafka credentials, the dead-letter queue, the archiver consumer | [SVG](stack-bus.svg) | [Bus API Graph Flink](https://lucid.app/lucidchart/69e080f4-2a6e-4cf2-bd0f-838216f4ec28/edit), page 1 |
| WosApiStack | The HTTP API, its four Lambdas, and what each touches | [SVG](stack-api.svg) | [Bus API Graph Flink](https://lucid.app/lucidchart/69e080f4-2a6e-4cf2-bd0f-838216f4ec28/edit), page 2 |
| WosGraphStack | The graph-writer, its two Kafka sources, AuraDB | [SVG](stack-graph.svg) | [Bus API Graph Flink](https://lucid.app/lucidchart/69e080f4-2a6e-4cf2-bd0f-838216f4ec28/edit), page 3 |
| WosFlinkStack | The Managed Flink app, its JAR path, its runtime properties | [SVG](stack-flink.svg) | [Bus API Graph Flink](https://lucid.app/lucidchart/69e080f4-2a6e-4cf2-bd0f-838216f4ec28/edit), page 4 |
| WosMcpStack | The MCP Lambda and the origin-verify lock behind CloudFront | [SVG](stack-mcp.svg) | [MCP Bot Web DNS](https://lucid.app/lucidchart/3fda6a1c-035a-40d4-8ff1-23e0f6067513/edit), page 1 |
| WosBotStack | The responder, its secrets, and the reply path | [SVG](stack-bot.svg) | [MCP Bot Web DNS](https://lucid.app/lucidchart/3fda6a1c-035a-40d4-8ff1-23e0f6067513/edit), page 2 |
| WosWebStack | CloudFront behaviors, the blog bucket, WAF, both publishers | [SVG](stack-web.svg) | [MCP Bot Web DNS](https://lucid.app/lucidchart/3fda6a1c-035a-40d4-8ff1-23e0f6067513/edit), page 3 |
| WosDnsStack | The hosted zone, the certificate, the two-phase domain rollout | [SVG](stack-dns.svg) | [MCP Bot Web DNS](https://lucid.app/lucidchart/3fda6a1c-035a-40d4-8ff1-23e0f6067513/edit), page 4 |
| Data story: capture | From a tap on the phone to an event on the bus | [SVG](story-capture.svg) | [Data Story](https://lucid.app/lucidchart/68c93fac-9628-477a-939c-082979bd8fc0/edit), page 1 |
| Data story: fan-out | One event reaching the archive, the graph, Flink, and the live page | [SVG](story-fanout.svg) | [Data Story](https://lucid.app/lucidchart/68c93fac-9628-477a-939c-082979bd8fc0/edit), page 2 |
| Data story: graph and published shapes | The graph model and the files friends' browsers read | [SVG](story-graph-shapes.svg) | [Data Story](https://lucid.app/lucidchart/68c93fac-9628-477a-939c-082979bd8fc0/edit), page 3 |
| Delivery: every merge | What GitHub Actions does when a PR lands on main | [SVG](delivery-ci.svg) | [Delivery Paths](https://lucid.app/lucidchart/e2bc2bfc-ae1f-4fb7-91f2-8f81b3a74485/edit), page 1 |
| Delivery: first deploy and laptop | The bootstrap sequence and the three local dev islands | [SVG](delivery-ops.svg) | [Delivery Paths](https://lucid.app/lucidchart/e2bc2bfc-ae1f-4fb7-91f2-8f81b3a74485/edit), page 2 |
| Observability | Logs, alarms, budgets — including the known gaps | [SVG](observability.svg) | [Observability](https://lucid.app/lucidchart/fed3932e-4402-4ee5-9444-420acd76f81a/edit) |
| Test map | Every test suite, what it proves, what it needs | [SVG](test-map.svg) | [Test Map](https://lucid.app/lucidchart/261e8539-4180-42b4-bcc3-b76d8a69d346/edit) |
| Identity: humans and machines | Every credential, where it lives, who reads it | [SVG](iam-identities.svg) | [Identity and Access](https://lucid.app/lucidchart/d5562099-193a-4b65-981f-3bf5a4aea644/edit), page 1 |
| Identity: bearer tokens | Mint, verify, expire, revoke | [SVG](iam-tokens.svg) | [Identity and Access](https://lucid.app/lucidchart/d5562099-193a-4b65-981f-3bf5a4aea644/edit), page 2 |
| AI surfaces: MCP | How a friend's AI client queries trips | [SVG](ai-mcp.svg) | [AI Surfaces](https://lucid.app/lucidchart/dd51a2d7-d3e7-4587-b90c-9e52ca19f6f9/edit), page 1 |
| AI surfaces: @bot | The fifteen steps from an @bot note to a reply in the Inbox | [SVG](ai-bot-llm.svg) | [AI Surfaces](https://lucid.app/lucidchart/dd51a2d7-d3e7-4587-b90c-9e52ca19f6f9/edit), page 2 |

## Re-rendering a Mermaid diagram

Edit the `.mmd` source in [src/](src/), then:

```bash
npx -y @mermaid-js/mermaid-cli -i docs/diagrams/src/<name>.mmd -o docs/diagrams/<name>.svg \
  --iconPacks @iconify-json/logos
```

The `--iconPacks` flag matters: the AWS and product icons come from the
[Iconify "logos" collection](https://icon-sets.iconify.design/logos/), which is not bundled
with Mermaid. For the same reason, GitHub's built-in rendering of ` ```mermaid ` code blocks
cannot show these icons — that is why the repo commits rendered SVGs and the docs embed those
instead of inline Mermaid blocks.

There is also a `regenerate-diagrams` agent skill (`.claude/skills/regenerate-diagrams/`)
that walks through this.

## Conventions

- Each file here maps to exactly one Lucid page; the `.mmd` header comment names its twin.
- AWS resources use official AWS icons in both tools. External products (Kafka, Neo4j,
  Anthropic, GitHub) use their product logos in Mermaid and labeled boxes in Lucid.
- Diagrams show what exists in code and in the deployed account as of July 2026, including
  known gaps (drawn in red where the tool allows it).

## Where to look next

- The [root README](../../README.md) embeds the container diagram and maps every folder;
  each folder README and deep-dive doc embeds the diagrams relevant to it.

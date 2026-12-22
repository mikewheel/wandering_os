# Runbooks

Each folder holds one runbook, a `SKILL.md` file with the commands, the docs to read first and the known pitfalls for a task. Claude Code loads
the matching one when you describe the task or type its name, such as `/publish-a-trip`. People can follow them as checklists. Commands run from
the repo root.

## Set up and ship

| Runbook | What it does | Use it when |
|---|---|---|
| [first-deploy](first-deploy/SKILL.md) | Deploys every stack to a clean AWS account | Setting up, or CI can't deploy |
| [deploy-a-change](deploy-a-change/SKILL.md) | Ships merged code, or rolls it back | A change is ready for production |
| [flash-the-iphone](flash-the-iphone/SKILL.md) | Installs the app on a phone over USB | The app changed, or its 7-day signature expired |
| [mint-and-revoke-tokens](mint-and-revoke-tokens/SKILL.md) | Creates, lists and revokes access tokens | Someone or something needs access, or a token leaked |

## Run a trip

| Runbook | What it does | Use it when |
|---|---|---|
| [live-trip-mode](live-trip-mode/SKILL.md) | Starts and stops the paid Flink job | A trip begins or ends |
| [publish-a-trip](publish-a-trip/SKILL.md) | Rebuilds a trip's public page | A trip ended, or its privacy zones changed |
| [import-old-photos](import-old-photos/SKILL.md) | Turns a folder of photos into a past trip | Adding travel from before the app |
| [manage-privacy-zones](manage-privacy-zones/SKILL.md) | Writes zones through the API or DynamoDB, and lists the rules the app checks | A boundary comes from a public source, many zones change at once, or a zone needs a repair |
| [connect-an-ai-client](connect-an-ai-client/SKILL.md) | Connects an AI client to the trip data | Asking questions about trips in Claude or another MCP client |

## Maintain

| Runbook | What it does | Use it when |
|---|---|---|
| [run-the-tests](run-the-tests/SKILL.md) | Runs any test suite | Checking a change |
| [add-an-event-type](add-an-event-type/SKILL.md) | Lists every place a new event type touches | The app or server needs to record something new |
| [replay-events](replay-events/SKILL.md) | Sends archived events through the system again | The graph is lost, incomplete or has a new schema |
| [watch-costs-and-alarms](watch-costs-and-alarms/SKILL.md) | Reports spend, explains the alarms and opens the dashboard | Reviewing the bill, or something looks broken |
| [trace-an-event](trace-an-event/SKILL.md) | Follows one event through the ledger and the logs of every stage | An event, a bot reply or a page update is missing or late |
| [regenerate-diagrams](regenerate-diagrams/SKILL.md) | Renders the architecture diagrams | A diagram source changed |

## Add a runbook

1. Create `.claude/skills/<name>/SKILL.md`, with a lower-case, hyphenated name that says what the task is.
2. Start the file with YAML frontmatter. `name` matches the folder. `description` says what the runbook does and includes the words someone would use to ask for it, because Claude picks a runbook by its description.
3. Follow the shape of the others: one paragraph, "Read first", "Commands", "Gotchas".
4. Run each command once, and add the runbook to the table it fits here.

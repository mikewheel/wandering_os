import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { Annotations, Match, Template } from 'aws-cdk-lib/assertions'
import { makeApp, type WosApp } from '../lib/app.js'

// The responder signs in to Anthropic as its IAM role (services/responder/README.md).
// These tests synthesize WosBotStack with the Anthropic IDs a deploy uses, which
// are the ones committed in cdk.json.

const ANTHROPIC_CONTEXT = [
  'anthropicFederationRuleId',
  'anthropicOrganizationId',
  'anthropicServiceAccountId',
  'anthropicWorkspaceId',
] as const

const cdkJson = JSON.parse(readFileSync(new URL('../cdk.json', import.meta.url), 'utf8')) as {
  context: Record<string, unknown>
}
const committed = Object.fromEntries(
  ANTHROPIC_CONTEXT.map((key) => [key, cdkJson.context[key]]),
) as Record<(typeof ANTHROPIC_CONTEXT)[number], string>

/** The role's logical ID. CloudFormation derives the role's name from it. */
const ROLE = 'ResponderFnServiceRole7AFDCBB1'
const FUNCTION = 'ResponderFn378012F3'

interface Statement {
  Effect: string
  Action: string | string[]
  Resource: unknown
  Condition?: Record<string, unknown>
}

let wos: WosApp
let bot: Template

beforeAll(() => {
  wos = makeApp(committed)
  bot = Template.fromStack(wos.bot)
})

const responder = () => bot.findResources('AWS::Lambda::Function')[FUNCTION]!
const responderEnv = (template: Template = bot): Record<string, unknown> =>
  template.findResources('AWS::Lambda::Function')[FUNCTION]!.Properties.Environment.Variables

const policies = () => Object.entries(bot.findResources('AWS::IAM::Policy'))
const mintsIdentityTokens = (statement: Statement) =>
  [statement.Action].flat().some((action) => action.toLowerCase().startsWith('sts:'))

describe('WosBotStack: the Anthropic IDs', () => {
  it('cdk.json commits the federation rule, organization, service account and workspace', () => {
    expect(committed.anthropicFederationRuleId).toMatch(/^fdrl_\w+$/)
    expect(committed.anthropicOrganizationId).toMatch(/^[0-9a-f-]{36}$/)
    expect(committed.anthropicServiceAccountId).toMatch(/^svac_\w+$/)
    expect(committed.anthropicWorkspaceId).toMatch(/^wrkspc_\w+$/)
  })

  it('gives them to the responder as environment variables', () => {
    expect(responderEnv()).toMatchObject({
      ANTHROPIC_FEDERATION_RULE_ID: committed.anthropicFederationRuleId,
      ANTHROPIC_ORGANIZATION_ID: committed.anthropicOrganizationId,
      ANTHROPIC_SERVICE_ACCOUNT_ID: committed.anthropicServiceAccountId,
      ANTHROPIC_WORKSPACE_ID: committed.anthropicWorkspaceId,
    })
    Annotations.fromStack(wos.bot).hasNoError('*', Match.anyValue())
  })

  it('fails a synth that lacks them, naming each one, and sets none', () => {
    const bare = makeApp()
    const template = Template.fromStack(bare.bot)

    Annotations.fromStack(bare.bot).hasError(
      '/WosBotStack',
      Match.stringLikeRegexp(
        'anthropicFederationRuleId, anthropicOrganizationId, anthropicServiceAccountId, anthropicWorkspaceId',
      ),
    )
    expect(Object.keys(responderEnv(template)).filter((name) => name.startsWith('ANTHROPIC_'))).toEqual([])
  })
})

describe('WosBotStack: no stored Anthropic credential', () => {
  it('has one secret, the owner token, and no secret for Anthropic', () => {
    const secrets = Object.keys(bot.findResources('AWS::SecretsManager::Secret'))
    expect(secrets).toHaveLength(1)
    expect(secrets[0]).toMatch(/^OwnerToken/)
  })

  it('gives the responder the four IDs and nothing else about Anthropic', () => {
    expect(
      Object.keys(responderEnv())
        .filter((name) => /anthropic/i.test(name))
        .sort(),
    ).toEqual([
      'ANTHROPIC_FEDERATION_RULE_ID',
      'ANTHROPIC_ORGANIZATION_ID',
      'ANTHROPIC_SERVICE_ACCOUNT_ID',
      'ANTHROPIC_WORKSPACE_ID',
    ])
  })

  it('outputs no Anthropic secret', () => {
    const outputs = Object.keys(bot.toJSON().Outputs as Record<string, unknown>)
    expect(outputs.filter((name) => /anthropic/i.test(name))).toEqual([])
    expect(outputs).toContain('OwnerTokenSecretArn')
  })
})

describe('WosBotStack: the role may request an identity token for Anthropic', () => {
  it('allows sts:GetWebIdentityToken for the Anthropic audience, RS256, 300 seconds at most, from this function', () => {
    bot.hasResourceProperties('AWS::IAM::Policy', {
      Roles: [{ Ref: ROLE }],
      PolicyDocument: Match.objectEquals({
        Version: '2012-10-17',
        Statement: [
          {
            Effect: 'Allow',
            Action: 'sts:GetWebIdentityToken',
            Resource: '*',
            Condition: {
              // Every requested audience must be Anthropic, and one must be requested.
              'ForAllValues:StringEquals': { 'sts:IdentityTokenAudience': 'https://api.anthropic.com' },
              Null: { 'sts:IdentityTokenAudience': 'false' },
              StringEquals: { 'sts:SigningAlgorithm': 'RS256' },
              NumericLessThanEquals: { 'sts:DurationSeconds': '300' },
              ArnEquals: { 'lambda:SourceFunctionArn': { 'Fn::GetAtt': [FUNCTION, 'Arn'] } },
            },
          },
        ],
      }),
    })
  })

  it('grants no other STS action, and grants this one nowhere else', () => {
    const sts = policies().flatMap(([id, policy]) =>
      (policy.Properties.PolicyDocument.Statement as Statement[])
        .filter(mintsIdentityTokens)
        .map((statement) => ({ id, action: statement.Action })),
    )
    expect(sts).toHaveLength(1)
    expect(sts[0]!.action).toBe('sts:GetWebIdentityToken')
    expect(sts[0]!.id).toMatch(/^MintAnthropicIdentityToken/)
  })

  it('keeps the statement out of the default policy, which the function waits for', () => {
    // The statement names the function's ARN. In the role's default policy that
    // would make the function and the policy depend on each other, and
    // CloudFormation cannot deploy such a pair.
    const [mintPolicy] = policies()
      .filter(([id]) => id.startsWith('MintAnthropicIdentityToken'))
      .map(([id]) => id)
    expect(mintPolicy).toBeDefined()
    expect(responder().DependsOn).not.toContain(mintPolicy)
  })
})

describe('WosBotStack: the role the Anthropic federation rule names', () => {
  it('keeps its logical ID and has no name of its own', () => {
    // The federation rule in the Anthropic Console admits exactly one role ARN.
    // CloudFormation builds the role's name from the stack name and this logical
    // ID, so a new logical ID or an explicit name replaces the role with one the
    // rule refuses. If this must change, deploy, then set the rule's subject to
    // the new ARN (stack output ResponderRoleArn); the bot answers again after that.
    const roles = bot.findResources('AWS::IAM::Role')
    expect(Object.keys(roles)).toContain(ROLE)
    expect(roles[ROLE]!.Properties.RoleName).toBeUndefined()
    expect(responder().Properties.Role).toEqual({ 'Fn::GetAtt': [ROLE, 'Arn'] })
  })

  it('outputs the role ARN, which is the subject the rule must match', () => {
    bot.hasOutput('ResponderRoleArn', { Value: { 'Fn::GetAtt': [ROLE, 'Arn'] } })
  })
})

describe('WosBotStack: the responder bundle', () => {
  it('carries its own AWS SDK, with the STS operation the sign-in needs', () => {
    const assetHash = (responder().Properties.Code.S3Key as string).replace(/\.zip$/, '')
    const bundle = readFileSync(join(wos.app.synth().directory, `asset.${assetHash}`, 'index.mjs'), 'utf8')

    // esbuild names the file each bundled module came from.
    expect(bundle).toContain('node_modules/@aws-sdk/client-sts/dist-es/commands/GetWebIdentityTokenCommand.js')
    // Nothing is imported from the copy of the SDK in the Lambda runtime.
    expect(bundle).not.toMatch(/^import[^\n]*from\s*["']@(?:aws-sdk|smithy)\//m)
    expect(bundle).not.toMatch(/(?:__require|\bimport)\(["']@(?:aws-sdk|smithy)\//)
  })
})

import { CfnOutput, type CfnResource, Duration, Stack, type StackProps } from 'aws-cdk-lib'
import type { Construct } from 'constructs'
import * as iam from 'aws-cdk-lib/aws-iam'
import { applyStandardTags } from './tags.js'
import { lambdaLogGroup } from './logging.js'
import type { WosConfig } from './config.js'
import type { CoreStack } from './core-stack.js'

export interface CiStackProps extends StackProps {
  config: WosConfig
  /** The post-deploy smoke polls (GetItem) and cleans (DeleteItem) the ledger. */
  core: CoreStack
}

/**
 * WosCiStack (PRD §13): GitHub OIDC provider + a deploy role trust-scoped to
 * this repo's main branch — no long-lived AWS keys in GitHub. The role can
 * only assume the CDK bootstrap roles (plus the web/flink artifact syncs);
 * CloudFormation does the actual resource work through cdk-* roles.
 */
export class CiStack extends Stack {
  constructor(scope: Construct, id: string, props: CiStackProps) {
    super(scope, id, props)

    const provider = new iam.OpenIdConnectProvider(this, 'GithubOidc', {
      url: 'https://token.actions.githubusercontent.com',
      clientIds: ['sts.amazonaws.com'],
    })

    // The provider's custom-resource handler is a raw CfnResource (core
    // CustomResourceProvider) that neither a logGroup prop nor the app-wide
    // CustomResourceConfig (SingletonFunction-only) can reach — override its
    // LoggingConfig directly so it too satisfies the log-retention invariant
    // (PRD §16.6). A native AWS::IAM::OIDCProvider would drop the λ entirely,
    // but the URL is account-unique, so replacing the live custom resource
    // in-place would collide on create — not worth a migration.
    const oidcHandler = this.node
      .findChild('Custom::AWSCDKOpenIdConnectProviderCustomResourceProvider')
      .node.findChild('Handler') as CfnResource
    oidcHandler.addPropertyOverride('LoggingConfig', {
      LogGroup: lambdaLogGroup(this, 'OidcProviderLogs').logGroupName,
    })

    const deployRole = new iam.Role(this, 'DeployRole', {
      roleName: 'wos-github-deploy',
      maxSessionDuration: Duration.hours(1),
      assumedBy: new iam.WebIdentityPrincipal(provider.openIdConnectProviderArn, {
        StringEquals: {
          'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com',
          // Jobs bound to a GitHub environment present `environment:<name>`
          // as the sub claim INSTEAD of the ref — the deploy jobs use
          // `environment: prod` (PRD §13), so both subjects must be trusted.
          'token.actions.githubusercontent.com:sub': [
            `repo:${props.config.githubRepo}:ref:refs/heads/main`,
            `repo:${props.config.githubRepo}:environment:prod`,
          ],
        },
      }),
    })

    deployRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'AssumeCdkBootstrapRoles',
        actions: ['sts:AssumeRole'],
        resources: [`arn:aws:iam::${this.account}:role/cdk-*`],
      }),
    )
    deployRole.addToPolicy(
      new iam.PolicyStatement({
        // The backend deploy re-passes the Confluent broker from its SSM home
        // (single source of truth) as cdk context — the read runs AS this
        // role, before any cdk-* role is assumed (docs/DELIVERY.md).
        sid: 'ReadKafkaBootstrapParam',
        actions: ['ssm:GetParameter'],
        resources: [`arn:aws:ssm:${this.region}:${this.account}:parameter/wos/kafka/bootstrap`],
      }),
    )
    deployRole.addToPolicy(
      new iam.PolicyStatement({
        // The post-deploy smoke (PRD §15) posts a fixture event, polls the
        // ledger row to graphedAt + archivedAt, and deletes it on success —
        // runs AS this role, after cdk.
        sid: 'SmokeLedgerPollAndCleanup',
        actions: ['dynamodb:GetItem', 'dynamodb:DeleteItem'],
        resources: [props.core.ledgerTable.tableArn],
      }),
    )
    deployRole.addToPolicy(
      new iam.PolicyStatement({
        // The smoke also deletes its OWN archive object on cleanup (PRD §15),
        // so the permanent archive never accumulates smoke strays. Least
        // privilege: DeleteObject only, scoped to the events/ prefix — no
        // Get/List, and never other buckets.
        sid: 'SmokeArchiveCleanup',
        actions: ['s3:DeleteObject'],
        resources: [props.core.archiveBucket.arnForObjects('events/*')],
      }),
    )
    deployRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'WebAndArtifactSync',
        actions: [
          's3:PutObject',
          's3:DeleteObject',
          's3:ListBucket',
          's3:GetObject',
          'cloudfront:CreateInvalidation',
        ],
        resources: ['*'], // scoped by bucket policy; blog + artifacts buckets only exist in this account
      }),
    )

    new CfnOutput(this, 'DeployRoleArn', {
      value: deployRole.roleArn,
      description: 'Set as the WOS_DEPLOY_ROLE GitHub Actions variable',
    })

    applyStandardTags(this)
  }
}

import { CfnOutput, type CfnResource, Duration, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib'
import type { Construct } from 'constructs'
import * as iam from 'aws-cdk-lib/aws-iam'
import { applyStandardTags } from './tags.js'
import { lambdaLogGroup } from './logging.js'
import type { WosConfig } from './config.js'
import type { CoreStack } from './core-stack.js'
import type { GraphStack } from './graph-stack.js'
import { MSF_APP_NAME } from './flink-stack.js'

export interface CiStackProps extends StackProps {
  config: WosConfig
  /** The post-deploy smoke polls (GetItem) and cleans (DeleteItem) the ledger. */
  core: CoreStack
  /** The smoke reads this stack's AuraDB secret to DETACH DELETE its graph node. */
  graph: GraphStack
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
      // Other repos in this account sign in through it, so it outlives the stack.
      removalPolicy: RemovalPolicy.RETAIN,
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
    // confluent-deploy runs infra/confluent's Terraform AS this role. Its state
    // is one object in the bucket that cloud-account-foundry made, locked with
    // a .tflock object beside it (use_lockfile).
    const stateBucket = 'arn:aws:s3:::wandering-os-terraform-state'
    const confluentState = `${stateBucket}/wandering-os/confluent/terraform.tfstate`
    deployRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ConfluentTerraformState',
        actions: ['s3:GetObject', 's3:PutObject'],
        resources: [confluentState],
      }),
    )
    deployRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ConfluentTerraformLock',
        actions: ['s3:GetObject', 's3:PutObject', 's3:DeleteObject'],
        resources: [`${confluentState}.tflock`],
      }),
    )
    deployRole.addToPolicy(
      new iam.PolicyStatement({
        // Without it S3 answers 403 instead of 404 for a missing object, which
        // Terraform doesn't read as "no state yet". It shows key names only.
        sid: 'ConfluentTerraformStateList',
        actions: ['s3:ListBucket'],
        resources: [stateBucket],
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
    // The smoke's cleanup DETACH DELETEs its own graph node over bolt using the
    // AuraDB secret (uri/user/password). The resolve-graph-creds deploy step
    // reads that secret AS this role (before any cdk-* role) and hands the three
    // vars to smoke.ts — without the grant the step WARNed + skipped and leaked a
    // :Synthetic smoke node into the prod graph (2026-07-08). Read-only, scoped
    // to the one AuraSecret. graphMode=neptune has no bolt secret (the graph is
    // reached via IAM openCypher), so the grant is conditional on aura mode.
    if (props.graph.graphSecret) {
      deployRole.addToPolicy(
        new iam.PolicyStatement({
          sid: 'SmokeGraphSecretRead',
          actions: ['secretsmanager:GetSecretValue'],
          resources: [props.graph.graphSecret.secretArn],
        }),
      )
    }
    // web-deploy syncs the viewer into the site bucket, flink-deploy uploads the
    // jar. The site bucket is matched by name: it lives in WosWebStack, which
    // does not exist yet when the first deploy creates this stack.
    const siteBucket = 'arn:aws:s3:::woswebstack-blogbucket*'
    const artifactsBucket = props.core.artifactsBucket.bucketArn
    deployRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'WebAndArtifactSync',
        actions: ['s3:PutObject', 's3:DeleteObject', 's3:ListBucket', 's3:GetObject'],
        resources: [siteBucket, `${siteBucket}/*`, artifactsBucket, `${artifactsBucket}/*`],
      }),
    )
    deployRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'WebInvalidate',
        actions: ['cloudfront:CreateInvalidation'],
        resources: [`arn:aws:cloudfront::${this.account}:distribution/*`],
      }),
    )
    deployRole.addToPolicy(
      new iam.PolicyStatement({
        // App-scoped control of the single MSF app, run AS this role (the OIDC
        // identity shared by flink-deploy and flink-live-smoke):
        //   • flink-deploy adopts a freshly-uploaded jar with UpdateApplication —
        //     a same-key S3 upload is inert, since MSF pins code by version.
        //   • flink-live-smoke exercises the on-demand flow: Describe, list
        //     snapshots, Start, and graceful Stop.
        // The role can already replace the whole app via cdk, so app-scoped
        // control adds no real blast radius. NB: the IAM action prefix is
        // `kinesisanalytics:` for both the v1 and v2 (Managed Flink) APIs.
        sid: 'FlinkAppControl',
        actions: [
          'kinesisanalytics:DescribeApplication',
          'kinesisanalytics:UpdateApplication',
          'kinesisanalytics:ListApplicationSnapshots',
          'kinesisanalytics:StartApplication',
          'kinesisanalytics:StopApplication',
        ],
        resources: [
          `arn:aws:kinesisanalytics:${this.region}:${this.account}:application/${MSF_APP_NAME}`,
        ],
      }),
    )
    deployRole.addToPolicy(
      new iam.PolicyStatement({
        // The smoke's crash-loop health check reads the app's fullRestarts.
        // cloudwatch:GetMetricStatistics has no resource-level scoping, so it is
        // account read-only on CloudWatch metrics — no writes, no other services.
        sid: 'FlinkLiveSmokeMetrics',
        actions: ['cloudwatch:GetMetricStatistics'],
        resources: ['*'],
      }),
    )

    new CfnOutput(this, 'DeployRoleArn', {
      value: deployRole.roleArn,
      description: 'Set as the WOS_DEPLOY_ROLE GitHub Actions variable',
    })

    applyStandardTags(this)
  }
}

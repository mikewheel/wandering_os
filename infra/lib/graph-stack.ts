import { Annotations, CfnOutput, Duration, Stack, type StackProps } from 'aws-cdk-lib'
import type { Construct } from 'constructs'
import { join } from 'node:path'
import * as ec2 from 'aws-cdk-lib/aws-ec2'
import * as iam from 'aws-cdk-lib/aws-iam'
import * as neptune from 'aws-cdk-lib/aws-neptune'
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager'
import { applyStandardTags } from './tags.js'
import { KafkaConsumer } from './kafka-consumer.js'
import { servicesDir } from './bus-stack.js'
import type { WosConfig } from './config.js'
import type { CoreStack } from './core-stack.js'
import type { BusStack } from './bus-stack.js'

export interface GraphStackProps extends StackProps {
  config: WosConfig
  core: CoreStack
  bus: BusStack
}

/**
 * WosGraphStack (PRD §5.1) — permanent, always-on (tenet 3).
 * `graphMode=aura` (default): **no VPC at all** — the graph-writer λ talks to
 * AuraDB over the public internet with credentials from Secrets Manager.
 * `graphMode=neptune`: VPC (2 AZ, zero NAT), Neptune Serverless 1–4 NCU with
 * IAM auth, S3+DDB gateway endpoints.
 */
export class GraphStack extends Stack {
  readonly graphSecret?: secretsmanager.Secret
  readonly vpc?: ec2.Vpc
  /** https://<cluster>:8182 — only in neptune mode; consumers wire WOS_NEPTUNE_ENDPOINT from it */
  readonly neptuneEndpoint?: string
  readonly writer: KafkaConsumer

  constructor(scope: Construct, id: string, props: GraphStackProps) {
    super(scope, id, props)

    const environment: Record<string, string> = {
      WOS_GRAPH_MODE: props.config.graphMode,
      WOS_LEDGER_TABLE: props.core.ledgerTable.tableName,
      WOS_KAFKA_BROKERS: props.config.confluentBootstrap,
      // ARNs, not values: resolved at cold start (services/shared secrets.ts) —
      // deploy-time {{resolve:secretsmanager:…}} refs go stale (2026-07-05)
      WOS_KAFKA_SECRET_ARN: props.bus.kafkaSecret.secretArn,
    }

    let vpc: ec2.Vpc | undefined
    if (props.config.graphMode === 'aura') {
      // Fill uri/username after provisioning the AuraDB Pro instance (D-3).
      this.graphSecret = new secretsmanager.Secret(this, 'AuraSecret', {
        description: 'AuraDB connection: {uri, username, password}',
        generateSecretString: {
          secretStringTemplate: JSON.stringify({
            uri: 'neo4j+s://pending.databases.neo4j.io',
            username: 'neo4j',
          }),
          generateStringKey: 'password',
          excludePunctuation: true,
        },
      })
      environment.WOS_GRAPH_SECRET_ARN = this.graphSecret.secretArn
    } else {
      // Known neptune-mode limitation (documented, not silently broken): the
      // isolated subnets have no path to Confluent (public internet) or SSM,
      // so the graph-writer's bot-job production and any SSM reads need
      // either interface endpoints (+$) or public-subnet placement. The
      // default aura mode has none of this — one more reason it is D-3's
      // default. Annotated at synth so a neptune deploy can't miss it.
      Annotations.of(this).addWarning(
        'graphMode=neptune: consumers in isolated subnets cannot reach Confluent/SSM — add interface endpoints or accept egress costs before relying on bot jobs (PRD §16.2 trade-offs)',
      )
      vpc = new ec2.Vpc(this, 'GraphVpc', {
        maxAzs: 2,
        natGateways: 0, // FinOps invariant: no NAT (PRD §16.6)
        subnetConfiguration: [
          { name: 'isolated', subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
        ],
      })
      this.vpc = vpc
      vpc.addGatewayEndpoint('S3Endpoint', { service: ec2.GatewayVpcEndpointAwsService.S3 })
      vpc.addGatewayEndpoint('DdbEndpoint', {
        service: ec2.GatewayVpcEndpointAwsService.DYNAMODB,
      })

      const subnetGroup = new neptune.CfnDBSubnetGroup(this, 'NeptuneSubnets', {
        dbSubnetGroupDescription: 'wos neptune serverless',
        subnetIds: vpc.isolatedSubnets.map((subnet) => subnet.subnetId),
      })
      const securityGroup = new ec2.SecurityGroup(this, 'NeptuneSg', { vpc })
      securityGroup.addIngressRule(
        ec2.Peer.ipv4(vpc.vpcCidrBlock),
        ec2.Port.tcp(8182),
        'graph-writer + mcp inside the VPC',
      )
      const cluster = new neptune.CfnDBCluster(this, 'NeptuneCluster', {
        engineVersion: '1.3.2.1',
        // Serverless, never db.t4g.medium — T-family can't use DFE statistics (PRD §5.1)
        serverlessScalingConfiguration: { minCapacity: 1, maxCapacity: 4 },
        iamAuthEnabled: true,
        dbSubnetGroupName: subnetGroup.ref,
        vpcSecurityGroupIds: [securityGroup.securityGroupId],
        storageEncrypted: true,
      })
      new neptune.CfnDBInstance(this, 'NeptuneInstance', {
        dbInstanceClass: 'db.serverless',
        dbClusterIdentifier: cluster.ref,
      })
      this.neptuneEndpoint = `https://${cluster.attrEndpoint}:8182`
      environment.WOS_NEPTUNE_ENDPOINT = this.neptuneEndpoint
    }

    // graph-writer consumes wos.events.v1 AND wos.derived.v1 (stays) under one
    // consumer group; per-partition sequential delivery = per-trip ordering
    // (teaching note #3).
    const writer = new KafkaConsumer(this, 'GraphWriter', {
      entry: join(servicesDir, 'graph-writer', 'src', 'handler.ts'),
      topics: ['wos.events.v1', 'wos.derived.v1'],
      consumerGroupId: 'wos-graph-writer',
      bootstrapServers: props.bus.bootstrapServers,
      kafkaSecret: props.bus.kafkaSecret,
      dlq: props.bus.dlq,
      alertTopic: props.core.alertTopic,
      environment,
      memorySize: 1024,
      // With the database on another continent, 25 location fixes in order, or
      // late ones that belong between the same two events, take about half a
      // second, 25 other new events about ten seconds, and 25 moves or deletes
      // about 40 seconds. A batch that times out is retried whole.
      batchSize: 25,
      timeout: Duration.minutes(5),
      ...(vpc ? { vpc } : {}),
    })
    this.writer = writer
    props.core.ledgerTable.grantReadWriteData(writer.fn)
    this.graphSecret?.grantRead(writer.fn)
    if (props.config.graphMode === 'neptune') {
      writer.fn.addToRolePolicy(
        new iam.PolicyStatement({
          actions: ['neptune-db:connect', 'neptune-db:WriteDataViaQuery', 'neptune-db:ReadDataViaQuery'],
          resources: ['*'],
        }),
      )
    }

    if (this.graphSecret) {
      new CfnOutput(this, 'GraphSecretArn', { value: this.graphSecret.secretArn })
    }

    applyStandardTags(this)
  }
}

# Wandering OS event bus — a Confluent Cloud **Basic** cluster (no hourly base
# fee, scale-to-zero when idle; PRD §16). This replaces the mistakenly
# provisioned Standard-on-GCP cluster (lkc-577vdm8) whose flat ~$504/mo base
# fee — not data — drove the July invoice. A Basic cluster can only ever be
# *upgraded* to Standard, so the tier is a deliberate, reviewable one-liner.

# cloud-account-foundry owns the environment and hands it to this repo
# (projects/wandering_os.yaml there). This takes it out of this state without
# deleting it.
removed {
  from = confluent_environment.wos

  lifecycle {
    destroy = false
  }
}

resource "confluent_kafka_cluster" "events_bus" {
  display_name = var.cluster_display_name
  availability = "SINGLE_ZONE" # Basic is single-zone; the S3 archive is the durability story (CLAUDE.md invariants).
  cloud        = var.cloud
  region       = var.region

  basic {} # The whole point. Standard/Dedicated would reintroduce a flat base fee.

  environment {
    id = var.environment_id
  }

  # The live bus. Replacing it would lose every message on it.
  lifecycle {
    prevent_destroy = true
  }
}

# One service account + one Kafka API key, matching the existing single-secret
# model (WosBusStack's ConfluentSecret holds one {username,password}). This key
# both creates the topics below via Terraform and is handed to the app for
# produce/consume through `just bootstrap-secrets`. CloudClusterAdmin is scoped
# to *this cluster only* via rbac_crn — not org-wide.
#
# The project's identity pool owns this account (ResourceOwner), which an
# organization admin granted; cloud-account-foundry records it in
# confluent/account_changes/. Leave assigned_resource_owner unset: it applies
# only when an account is created, and setting it replaces the account.
resource "confluent_service_account" "app_manager" {
  display_name = "wos-app-manager"
  description  = "Wandering OS: topic manager + produce/consume principal"

  # Deleting it would also delete its API key, which the app uses.
  lifecycle {
    prevent_destroy = true
  }
}

resource "confluent_role_binding" "app_manager_cluster_admin" {
  principal   = "User:${confluent_service_account.app_manager.id}"
  role_name   = "CloudClusterAdmin"
  crn_pattern = confluent_kafka_cluster.events_bus.rbac_crn
}

resource "confluent_api_key" "app_manager_kafka" {
  display_name = "wos-app-manager-kafka-key"
  description  = "Wandering OS Kafka API key (topics via Terraform; produce/consume via the app)"

  owner {
    id          = confluent_service_account.app_manager.id
    api_version = confluent_service_account.app_manager.api_version
    kind        = confluent_service_account.app_manager.kind
  }

  managed_resource {
    id          = confluent_kafka_cluster.events_bus.id
    api_version = confluent_kafka_cluster.events_bus.api_version
    kind        = confluent_kafka_cluster.events_bus.kind

    environment {
      id = var.environment_id
    }
  }

  # The role binding must land before the key can manage the cluster.
  depends_on = [confluent_role_binding.app_manager_cluster_admin]

  # A new key has a new secret, which every producer and consumer would need
  # first (`just bootstrap-secrets`).
  lifecycle {
    prevent_destroy = true
  }
}

# Confluent RBAC / API-key propagation is eventually consistent: a brand-new key
# can 403 for up to a minute against the Kafka REST endpoint. This pause makes
# the first `apply` reliable; without it, you would simply re-run apply.
resource "time_sleep" "wait_for_key_propagation" {
  depends_on      = [confluent_api_key.app_manager_kafka]
  create_duration = "90s"
}

# Topic contract (PRD §5.3 / docs/GETTING_STARTED.md §3.1). Partition counts are
# part of the contract — keep them in sync with the app and consumers.
locals {
  topics = {
    "wos.events.v1"   = 6
    "wos.derived.v1"  = 3
    "wos.bot.jobs.v1" = 3
    "wos.graphed.v1"  = 6
  }
}

resource "confluent_kafka_topic" "wos" {
  for_each = local.topics
  provider = confluent.kafka # the Kafka key, not OAuth; see providers.tf

  kafka_cluster {
    id = confluent_kafka_cluster.events_bus.id
  }
  topic_name       = each.key
  partitions_count = each.value
  rest_endpoint    = confluent_kafka_cluster.events_bus.rest_endpoint

  credentials {
    key    = confluent_api_key.app_manager_kafka.id
    secret = confluent_api_key.app_manager_kafka.secret
  }

  depends_on = [time_sleep.wait_for_key_propagation]
}

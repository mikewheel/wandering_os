variable "environment_id" {
  description = "Confluent environment that holds the event bus. cloud-account-foundry manages it; confluent-deploy.yml passes the repo variable CONFLUENT_ENVIRONMENT_ID."
  type        = string

  # Not sensitive: a sensitive value would show the cluster and the API key as
  # changed in every plan.
  validation {
    condition     = can(regex("^env-[A-Za-z0-9]+$", var.environment_id))
    error_message = "environment_id must be an environment ID, env-..."
  }
}

variable "confluent_identity_pool_id" {
  description = "The project's Confluent identity pool. confluent-deploy.yml passes the repo variable CONFLUENT_IDENTITY_POOL_ID."
  type        = string
}

variable "confluent_oidc_token" {
  description = "A GitHub Actions OIDC token with the audience confluent.cloud. It expires after about 5 minutes, so confluent-deploy.yml mints one for each command."
  type        = string
  sensitive   = true
  ephemeral   = true
}

variable "cluster_display_name" {
  description = "Kafka cluster name — the Wandering OS event bus."
  type        = string
  default     = "wos-events-bus"
}

variable "cloud" {
  description = "Cloud provider. AWS keeps the bus same-cloud as the CDK backend; the old cluster was mistakenly on GCP (cross-cloud egress)."
  type        = string
  default     = "AWS"

  validation {
    condition     = contains(["AWS", "AZURE", "GCP"], var.cloud)
    error_message = "cloud must be one of AWS, AZURE, GCP."
  }
}

variable "region" {
  description = "Cloud region. us-east-1 matches the wandering_os AWS account (458443189947) to avoid cross-cloud/-region data transfer."
  type        = string
  default     = "us-east-1"
}

variable "environment_display_name" {
  description = "Confluent environment that holds the event bus."
  type        = string
  default     = "wandering-os-prod"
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

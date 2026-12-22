terraform {
  # 1.10 for the ephemeral OIDC token variable, 1.11 for use_lockfile.
  required_version = ">= 1.11"

  required_providers {
    confluent = {
      source  = "confluentinc/confluent"
      version = "~> 2.81"
    }
    time = {
      source  = "hashicorp/time"
      version = "~> 0.12"
    }
  }

  # Remote state, in the bucket that cloud-account-foundry made.
  # confluent-deploy.yml passes the settings at init; on a laptop, use
  # backend.hcl.example. Nothing environment-specific is committed.
  backend "s3" {}
}

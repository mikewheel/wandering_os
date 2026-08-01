terraform {
  required_version = ">= 1.6"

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

  # Remote state. Partial config — supply bucket/key/region/lock settings at
  # init time so nothing environment-specific is committed:
  #
  #   terraform init -backend-config=backend.hcl
  #
  # See backend.hcl.example. For a throwaway first apply you may comment this
  # block out to use local state (never commit the resulting *.tfstate).
  backend "s3" {}
}

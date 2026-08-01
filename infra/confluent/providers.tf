# Auth comes from the environment, never from code or tfvars:
#
#   export CONFLUENT_CLOUD_API_KEY=...      # a *Cloud* API key (org/env admin),
#   export CONFLUENT_CLOUD_API_SECRET=...   # NOT a Kafka cluster key
#
# Create one in the Confluent Cloud console (Cloud API keys) or with
# `confluent api-key create --resource cloud`. The provider reads those vars
# directly, so `provider "confluent" {}` stays empty and secret-free.
provider "confluent" {}

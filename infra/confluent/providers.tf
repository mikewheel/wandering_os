# GitHub Actions signs in as the project's Confluent identity pool, which
# cloud-account-foundry made: confluent-deploy.yml passes a fresh GitHub OIDC
# token and the pool's ID. The pool is EnvironmentAdmin of the environment and
# owns the service account wos-app-manager. No Confluent key is stored.
provider "confluent" {
  oauth {
    oauth_external_access_token = var.confluent_oidc_token
    oauth_identity_pool_id      = var.confluent_identity_pool_id
  }
}

# For the topics. With OAuth on, the provider sends a topic's requests the
# GitHub token in place of the topic's Kafka API key, and Basic clusters don't
# accept OAuth. This configuration has no credentials of its own, so each
# topic's credentials block applies.
provider "confluent" {
  alias = "kafka"
}

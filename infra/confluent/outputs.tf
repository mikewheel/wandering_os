output "environment_id" {
  description = "New Confluent environment id."
  value       = confluent_environment.wos.id
}

output "cluster_id" {
  description = "New Basic cluster id (replaces the old Standard lkc-577vdm8)."
  value       = confluent_kafka_cluster.events_bus.id
}

output "bootstrap_endpoint" {
  description = "Full bootstrap endpoint incl. scheme, e.g. SASL_SSL://pkc-xxxxx.us-east-1.aws.confluent.cloud:9092."
  value       = confluent_kafka_cluster.events_bus.bootstrap_endpoint
}

output "bootstrap_servers" {
  description = "host:9092 with the SASL_SSL:// scheme stripped — the exact value for SSM /wos/kafka/bootstrap and WOS_KAFKA_BROKERS."
  value       = trimprefix(confluent_kafka_cluster.events_bus.bootstrap_endpoint, "SASL_SSL://")
}

output "ssm_put_command" {
  description = "Copy-paste to point the backend at the new cluster (then redeploy)."
  value       = "aws ssm put-parameter --name /wos/kafka/bootstrap --overwrite --type String --value '${trimprefix(confluent_kafka_cluster.events_bus.bootstrap_endpoint, "SASL_SSL://")}'"
}

output "rest_endpoint" {
  description = "Kafka REST endpoint (used by this module to manage topics)."
  value       = confluent_kafka_cluster.events_bus.rest_endpoint
}

output "kafka_api_key" {
  description = "Kafka cluster API key — the 'username' for WosBusStack's ConfluentSecret. Read with: terraform output -raw kafka_api_key"
  value       = confluent_api_key.app_manager_kafka.id
  sensitive   = true
}

output "kafka_api_secret" {
  description = "Kafka cluster API secret — the 'password' for WosBusStack's ConfluentSecret. Read with: terraform output -raw kafka_api_secret"
  value       = confluent_api_key.app_manager_kafka.secret
  sensitive   = true
}

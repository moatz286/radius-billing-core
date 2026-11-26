output "github_variables" {
  description = "Set these as GitHub repository variables (GCP_RUN_SERVICE_ACCOUNT, CLOUD_SQL_INSTANCE, VPC_NETWORK, VPC_SUBNET)."
  value = {
    GCP_RUN_SERVICE_ACCOUNT = google_service_account.radius_run.email
    CLOUD_SQL_INSTANCE      = local.sql_connection_name
    VPC_NETWORK             = data.google_compute_network.vpc.name
    VPC_SUBNET              = var.vpc_subnet_name
  }
}

output "github_environment_variables" {
  description = "Set RADACCT_ARCHIVE_BUCKET as a variable on each GitHub environment (staging, production), not on the repository."
  value       = { for k, b in google_storage_bucket.radacct_archive : k => b.name }
}

output "redis_hosts" {
  description = "For reference. The full URL, with its AUTH string, is only in Secret Manager."
  value       = { for k, r in google_redis_instance.radius : k => "${r.host}:${r.port}" }
}

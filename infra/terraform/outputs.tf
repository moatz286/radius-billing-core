output "github_variables" {
  description = "Set these as GitHub repository variables (gh variable set NAME -b VALUE)."
  value = {
    GCP_PROJECT_ID                 = var.project_id
    GCP_REGION                     = var.region
    GAR_REPOSITORY                 = google_artifact_registry_repository.images.repository_id
    GCP_WORKLOAD_IDENTITY_PROVIDER = google_iam_workload_identity_pool_provider.github.name
    GCP_SERVICE_ACCOUNT            = google_service_account.github_actions.email
    GCP_RUN_SERVICE_ACCOUNT        = google_service_account.radius_run.email
    CLOUD_SQL_INSTANCE             = local.sql_connection_name
    VPC_NETWORK                    = google_compute_network.vpc.name
    VPC_SUBNET                     = google_compute_subnetwork.subnet.name
  }
}

output "portal_github_variables" {
  description = "Set these as repository variables on the radius-portal-web repository."
  value = {
    GCP_PROJECT_ID                 = var.project_id
    GCP_REGION                     = var.region
    GAR_REPOSITORY                 = google_artifact_registry_repository.portal_images.repository_id
    GCP_WORKLOAD_IDENTITY_PROVIDER = google_iam_workload_identity_pool_provider.github.name
    GCP_SERVICE_ACCOUNT            = google_service_account.portal_deploy.email
    GCP_RUN_SERVICE_ACCOUNT        = google_service_account.portal_run.email
  }
}

output "github_environment_variables" {
  description = "Set these as variables on each GitHub environment (staging, production), not on the repository."
  value = {
    for k in local.environments : k => {
      RADACCT_ARCHIVE_BUCKET = google_storage_bucket.radacct_archive[k].name
      RECEIPTS_BUCKET        = google_storage_bucket.receipts[k].name
    }
  }
}

output "redis_hosts" {
  description = "For reference. The full URL, with its AUTH string, is only in Secret Manager."
  value       = { for k, r in google_redis_instance.radius : k => "${r.host}:${r.port}" }
}

output "hub" {
  description = "Where routers dial (WG_HUB_ENDPOINT), and how to read the hub's public key (WG_HUB_PUBLIC_KEY)."
  value = {
    for k, a in google_compute_address.hub : k => {
      WG_HUB_ENDPOINT  = "${a.address}:${var.hub_wg_port}"
      WG_HUB_TUNNEL_IP = split("/", var.hub_tunnel_address)[0]
      read_public_key  = "gcloud compute instances get-guest-attributes radius-hub-${k} --zone ${var.hub_zone} --query-path radius/hub-public-key"
    }
  }
}

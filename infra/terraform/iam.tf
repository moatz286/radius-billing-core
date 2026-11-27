# ---- Runtime identity: reads only radius's own secrets and buckets ----

resource "google_service_account" "radius_run" {
  account_id   = "radius-run-sa"
  display_name = "radius-billing-core Cloud Run"
  description  = "Runtime identity for the radius api, job-worker and migrate job"
  depends_on   = [google_project_service.apis]
}

resource "google_project_iam_member" "radius_run_cloudsql" {
  project = var.project_id
  role    = "roles/cloudsql.client"
  member  = "serviceAccount:${google_service_account.radius_run.email}"
}

# Cloud Vision has no fine-grained role of its own: a service account may call it when it may use
# the project's enabled APIs (the same grant sudarad's runtime account has).
resource "google_project_iam_member" "radius_run_service_usage" {
  project = var.project_id
  role    = "roles/serviceusage.serviceUsageConsumer"
  member  = "serviceAccount:${google_service_account.radius_run.email}"
}

resource "google_secret_manager_secret_iam_member" "radius_run_database_url" {
  for_each  = local.environments
  secret_id = google_secret_manager_secret.database_url[each.key].secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.radius_run.email}"
}

resource "google_secret_manager_secret_iam_member" "radius_run_redis_url" {
  for_each  = local.environments
  secret_id = google_secret_manager_secret.redis_url[each.key].secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.radius_run.email}"
}

resource "google_secret_manager_secret_iam_member" "radius_run_jwt_secret" {
  for_each  = local.environments
  secret_id = google_secret_manager_secret.jwt_secret[each.key].secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.radius_run.email}"
}

resource "google_secret_manager_secret_iam_member" "radius_run_bootstrap_token" {
  for_each  = local.environments
  secret_id = google_secret_manager_secret.bootstrap_token[each.key].secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.radius_run.email}"
}

resource "google_secret_manager_secret_iam_member" "radius_run_secret_key" {
  for_each  = local.environments
  secret_id = google_secret_manager_secret.secret_key[each.key].secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.radius_run.email}"
}

# ---- Deploy identity: what GitHub Actions impersonates ----

resource "google_service_account" "github_actions" {
  account_id   = "github-actions-sa"
  display_name = "GitHub Actions"
  description  = "Used by .github/workflows/deploy.yml"
  depends_on   = [google_project_service.apis]
}

resource "google_project_iam_member" "github_actions_run_admin" {
  project = var.project_id
  role    = "roles/run.admin" # deploy services, create and run the migrate job, set public access
  member  = "serviceAccount:${google_service_account.github_actions.email}"
}

# Deploying a service "as" the runtime account needs act-as permission on it.
resource "google_service_account_iam_member" "github_actions_act_as_radius_run" {
  service_account_id = google_service_account.radius_run.name
  role               = "roles/iam.serviceAccountUser"
  member             = "serviceAccount:${google_service_account.github_actions.email}"
}

resource "google_artifact_registry_repository_iam_member" "github_actions_push" {
  repository = google_artifact_registry_repository.images.name
  location   = var.region
  role       = "roles/artifactregistry.writer"
  member     = "serviceAccount:${google_service_account.github_actions.email}"
}

# ---- Workload identity federation: no long-lived keys ----

resource "google_iam_workload_identity_pool" "github" {
  workload_identity_pool_id = "github-pool"
  display_name              = "GitHub Actions"
  depends_on                = [google_project_service.apis]
}

resource "google_iam_workload_identity_pool_provider" "github" {
  workload_identity_pool_id          = google_iam_workload_identity_pool.github.workload_identity_pool_id
  workload_identity_pool_provider_id = "github-provider"
  display_name                       = "GitHub"

  # Only this repository can authenticate, not every repo of the owner.
  # The pool admits only these two repositories. Each is then bound to its own service account below,
  # so being admitted here grants nothing by itself.
  attribute_condition = "assertion.repository in ['${var.github_repository}', '${var.github_portal_repository}']"
  attribute_mapping = {
    "google.subject"       = "assertion.sub"
    "attribute.repository" = "assertion.repository"
    "attribute.ref"        = "assertion.ref"
  }
  oidc {
    issuer_uri = "https://token.actions.githubusercontent.com"
  }
}

resource "google_service_account_iam_member" "github_workload_identity" {
  service_account_id = google_service_account.github_actions.name
  role               = "roles/iam.workloadIdentityUser"
  member             = "principalSet://iam.googleapis.com/${google_iam_workload_identity_pool.github.name}/attribute.repository/${var.github_repository}"
}

# ---- Customer portal: its own, narrower deploy identity ----
# The portal repo can deploy only radius-portal-* Cloud Run services and push only to its own image
# repository. It cannot touch the api, the workers, the database or any secret.

resource "google_service_account" "portal_run" {
  account_id   = "radius-portal-run-sa"
  display_name = "radius-portal-web Cloud Run"
  description  = "Runtime identity for the customer portal. It holds no roles: the portal reads no secrets."
  depends_on   = [google_project_service.apis]
}

resource "google_service_account" "portal_deploy" {
  account_id   = "radius-portal-deploy-sa"
  display_name = "radius-portal-web GitHub Actions"
  description  = "Used by the deploy workflow in the radius-portal-web repository"
  depends_on   = [google_project_service.apis]
}

resource "google_artifact_registry_repository" "portal_images" {
  repository_id = "radius-portal"
  location      = var.region
  format        = "DOCKER"
  description   = "radius-portal-web images"
  depends_on    = [google_project_service.apis]

  cleanup_policies {
    id     = "keep-recent"
    action = "KEEP"
    most_recent_versions {
      keep_count = 20
    }
  }
  cleanup_policies {
    id     = "delete-old"
    action = "DELETE"
    condition {
      older_than = "2592000s" # 30 days
    }
  }
}

resource "google_artifact_registry_repository_iam_member" "portal_deploy_push" {
  repository = google_artifact_registry_repository.portal_images.name
  location   = var.region
  role       = "roles/artifactregistry.writer"
  member     = "serviceAccount:${google_service_account.portal_deploy.email}"
}

# run.admin (it must set public access), restricted by condition to services named radius-portal-*.
resource "google_project_iam_member" "portal_deploy_run_admin" {
  project = var.project_id
  role    = "roles/run.admin"
  member  = "serviceAccount:${google_service_account.portal_deploy.email}"

  condition {
    title       = "portal-services-only"
    description = "Only Cloud Run services whose name starts with radius-portal-"
    expression  = "resource.type == 'run.googleapis.com/Service' && (resource.name.startsWith('projects/${var.project_id}/locations/${var.region}/services/radius-portal-') || resource.name.startsWith('namespaces/${var.project_id}/services/radius-portal-'))"
  }
}

# Cloud Run looks the service up before it exists, and listing needs a project-level read.
resource "google_project_iam_member" "portal_deploy_run_viewer" {
  project = var.project_id
  role    = "roles/run.viewer"
  member  = "serviceAccount:${google_service_account.portal_deploy.email}"
}

# Act-as on the portal's own runtime account only, not on the api's.
resource "google_service_account_iam_member" "portal_deploy_act_as_portal_run" {
  service_account_id = google_service_account.portal_run.name
  role               = "roles/iam.serviceAccountUser"
  member             = "serviceAccount:${google_service_account.portal_deploy.email}"
}

resource "google_service_account_iam_member" "portal_workload_identity" {
  service_account_id = google_service_account.portal_deploy.name
  role               = "roles/iam.workloadIdentityUser"
  member             = "principalSet://iam.googleapis.com/${google_iam_workload_identity_pool.github.name}/attribute.repository/${var.github_portal_repository}"
}

# A dedicated runtime identity, so radius can read only its own secrets and
# bucket (sudarad's cloud-run-sa has project-wide secret access).

resource "google_service_account" "radius_run" {
  account_id   = "radius-run-sa"
  display_name = "radius-billing-core Cloud Run"
  description  = "Runtime identity for the radius api, job-worker and migrate job"
}

resource "google_project_iam_member" "radius_run_cloudsql" {
  project = var.project_id
  role    = "roles/cloudsql.client"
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

# Deploying a service "as" this account needs act-as permission on it.
resource "google_service_account_iam_member" "github_actions_act_as_radius_run" {
  service_account_id = google_service_account.radius_run.name
  role               = "roles/iam.serviceAccountUser"
  member             = "serviceAccount:${data.google_service_account.github_actions.email}"
}

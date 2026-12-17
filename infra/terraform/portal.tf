# The portal's Cloud Run services are created here, empty, so the portal's deploy account never needs
# permission to create services: it gets rights on these services only, and each deploy replaces the
# image. Production was added for the portal's first production release.

resource "google_cloud_run_v2_service" "portal" {
  for_each            = toset(["staging", "production"])
  name                = "radius-portal-${each.key}"
  location            = var.region
  ingress             = "INGRESS_TRAFFIC_ALL"
  deletion_protection = false

  template {
    service_account = google_service_account.portal_run.email
    containers {
      image = "us-docker.pkg.dev/cloudrun/container/hello" # placeholder until the first deploy
    }
  }

  # The deploy workflow owns the image, env vars and scaling after creation.
  lifecycle {
    ignore_changes = [
      template,
      scaling,
      client,
      client_version,
    ]
  }
  depends_on = [google_project_service.apis]
}

resource "google_cloud_run_v2_service_iam_member" "portal_deploy" {
  for_each = google_cloud_run_v2_service.portal
  name     = each.value.name
  location = var.region
  role     = "roles/run.admin" # on this service only; setting public access needs it
  member   = "serviceAccount:${google_service_account.portal_deploy.email}"
}

resource "google_cloud_run_v2_service_iam_member" "portal_public" {
  for_each = google_cloud_run_v2_service.portal
  name     = each.value.name
  location = var.region
  role     = "roles/run.invoker"
  member   = "allUsers"
}

resource "google_artifact_registry_repository" "images" {
  repository_id = "radius"
  location      = var.region
  format        = "DOCKER"
  description   = "radius-billing-core images"
  depends_on    = [google_project_service.apis]

  # Keep the 20 most recent versions of each image; the rest are pruned.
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

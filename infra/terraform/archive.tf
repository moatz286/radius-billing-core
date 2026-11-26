# Where radacct retention writes retired partitions (RADACCT_ARCHIVE_BUCKET).
# One bucket per environment: the object keys are the same in both.

resource "google_storage_bucket" "radacct_archive" {
  for_each = local.environments

  name                        = "${var.project_id}-radius-archive-${each.key}"
  location                    = var.region
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"
  force_destroy               = false

  # An overwritten or deleted archive stays recoverable.
  versioning {
    enabled = true
  }

  lifecycle {
    prevent_destroy = true
  }
}

# Create and read only. The job cannot delete or replace an archive, even if
# its code or credentials are misused.
resource "google_storage_bucket_iam_member" "radius_run_archive_create" {
  for_each = local.environments
  bucket   = google_storage_bucket.radacct_archive[each.key].name
  role     = "roles/storage.objectCreator"
  member   = "serviceAccount:${google_service_account.radius_run.email}"
}

resource "google_storage_bucket_iam_member" "radius_run_archive_read" {
  for_each = local.environments
  bucket   = google_storage_bucket.radacct_archive[each.key].name
  role     = "roles/storage.objectViewer"
  member   = "serviceAccount:${google_service_account.radius_run.email}"
}

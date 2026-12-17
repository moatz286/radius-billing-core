# One-time bootstrap for the radius-billing project: the bucket that holds the
# main configuration's Terraform state. It cannot be part of that configuration
# (the state needs somewhere to live first), so this one keeps its own state in
# a local file. Losing that file is harmless: the bucket is simply imported again.
#
#   cd infra/bootstrap && terraform init && terraform apply

terraform {
  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "6.8.0"
    }
  }
}

variable "project_id" {
  description = "The generated project ID (the console shows the display name radius-billing)."
  type        = string
  default     = "orbital-ship-515911-f1"
}

variable "name_prefix" {
  description = "Prefix for globally unique bucket names."
  type        = string
  default     = "radius-billing"
}

variable "region" {
  type    = string
  default = "me-central1"
}

provider "google" {
  project = var.project_id
  region  = var.region
}

resource "google_project_service" "bootstrap" {
  for_each           = toset(["serviceusage.googleapis.com", "cloudresourcemanager.googleapis.com", "storage.googleapis.com"])
  service            = each.key
  disable_on_destroy = false
}

# The state holds the database and Redis passwords: private, versioned.
resource "google_storage_bucket" "tfstate" {
  name                        = "${var.name_prefix}-tfstate"
  location                    = var.region
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"
  force_destroy               = false

  versioning {
    enabled = true
  }

  lifecycle {
    prevent_destroy = true
  }

  depends_on = [google_project_service.bootstrap]
}

output "state_bucket" {
  value = google_storage_bucket.tfstate.name
}

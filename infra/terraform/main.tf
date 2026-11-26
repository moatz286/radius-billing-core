# Infrastructure for radius-billing-core: databases, Redis, secrets, a service
# account and the archive buckets. It lives next to the sudarad project's
# network and Cloud SQL instance and only ADDS to them; nothing here changes
# an existing sudarad resource. State is separate from sudarad's.
#
# Run by hand with credentials that can administer the project:
#   terraform init && terraform plan
# Nothing here is applied by CI.

terraform {
  backend "gcs" {
    bucket = "sudarad-terraform-state"
    prefix = "radius-billing/state"
  }

  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "6.8.0"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.0"
    }
  }
}

provider "google" {
  project = var.project_id
  region  = var.region
}

# The names match DEPLOY_ENV in .github/workflows/deploy.yml:
# development -> staging, main -> production.
locals {
  environments = toset(["staging", "production"])
  # Cloud SQL socket path used in the connection URL.
  sql_connection_name = data.google_sql_database_instance.shared.connection_name
}

# ==================== EXISTING SUDARAD RESOURCES (read only) ====================

data "google_compute_network" "vpc" {
  name = var.vpc_network_name
}

data "google_sql_database_instance" "shared" {
  name = var.sql_instance_name
}

data "google_service_account" "github_actions" {
  account_id = "github-actions-sa"
}

# ==================== APIS ====================

resource "google_project_service" "redis" {
  service            = "redis.googleapis.com"
  disable_on_destroy = false
}

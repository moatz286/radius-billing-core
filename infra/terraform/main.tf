# Infrastructure for radius-billing-core, in its own GCP project: network,
# Cloud SQL, Redis, secrets, deploy identity, registry and archive buckets.
#
# Run by hand with credentials that can administer the project. Bootstrap
# first (infra/bootstrap creates the state bucket), then:
#   terraform init && terraform plan
# Nothing here is applied by CI.

terraform {
  backend "gcs" {
    bucket = "radius-billing-tfstate"
    prefix = "state"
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
  environments        = toset(["staging", "production"])
  sql_connection_name = google_sql_database_instance.main.connection_name
}

data "google_project" "this" {}

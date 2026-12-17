# The hub: one VM per environment that terminates the routers' WireGuard tunnels and runs FreeRADIUS and
# the net-worker. They cannot run on Cloud Run: routers send RADIUS over UDP through their tunnels, and
# the net-worker sends disconnects back the same way.
#
# The VM pulls: a timer (infra/hub/reconcile.sh) fetches its settings from Secret Manager, syncs the
# WireGuard peers and FreeRADIUS routers from the database, and runs the newest images. Nothing deploys
# *to* the VM, so no deploy credential and no SSH are needed.
#
# One machine is a single point of failure. That is accepted for staging; production should have two before launch (see infra/hub/README.md).

locals {
  hub_environments = toset(["staging", "production"])
}

variable "hub_machine_type" {
  type    = string
  default = "e2-small"
}

variable "hub_zone" {
  type    = string
  default = "me-central1-a"
}

variable "hub_wg_port" {
  type    = number
  default = 51820
}

variable "hub_winbox_ports" {
  description = "TCP port range the hub forwards to routers' Winbox while remote access is on; must match the API's WINBOX_PORT_MIN-WINBOX_PORT_MAX."
  type        = string
  default     = "20000-29999"
}

variable "hub_tunnel_address" {
  description = "The hub's address inside the tunnel, with the prefix covering every router's tunnel address."
  type        = string
  default     = "10.200.0.1/16"
}

resource "google_service_account" "hub" {
  account_id   = "radius-hub-sa"
  display_name = "radius hub VM"
  description  = "Runs FreeRADIUS and the net-worker. Reads its own secrets and the images, nothing else."
  depends_on   = [google_project_service.apis]
}

resource "google_project_iam_member" "hub_logging" {
  project = var.project_id
  role    = "roles/logging.logWriter"
  member  = "serviceAccount:${google_service_account.hub.email}"
}

resource "google_artifact_registry_repository_iam_member" "hub_pull" {
  repository = google_artifact_registry_repository.images.name
  location   = var.region
  role       = "roles/artifactregistry.reader"
  member     = "serviceAccount:${google_service_account.hub.email}"
}

# A WireGuard private key is 32 random bytes in base64. It lives in Secret Manager so that replacing the
# VM keeps the hub's identity: routers keep working without being set up again.
resource "random_id" "hub_wg_key" {
  for_each    = local.hub_environments
  byte_length = 32
}

resource "google_secret_manager_secret" "hub_wg_key" {
  for_each  = local.hub_environments
  secret_id = "radius-hub-wg-key-${each.key}"
  replication {
    auto {}
  }
  depends_on = [google_project_service.apis]
}

resource "google_secret_manager_secret_version" "hub_wg_key" {
  for_each    = local.hub_environments
  secret      = google_secret_manager_secret.hub_wg_key[each.key].id
  secret_data = random_id.hub_wg_key[each.key].b64_std
}

# What the containers and the sync script need, as KEY=VALUE lines. Over the private IP, not the Cloud SQL
# socket Cloud Run uses.
resource "google_secret_manager_secret" "hub_env" {
  for_each  = local.hub_environments
  secret_id = "radius-hub-env-${each.key}"
  replication {
    auto {}
  }
  depends_on = [google_project_service.apis]
}

resource "google_secret_manager_secret_version" "hub_env" {
  for_each = local.hub_environments
  secret   = google_secret_manager_secret.hub_env[each.key].id
  secret_data = join("\n", [
    "RADIUS_DB_HOST=${google_sql_database_instance.main.private_ip_address}",
    "RADIUS_DB_USER=${google_sql_user.radius_app[each.key].name}",
    "RADIUS_DB_PASSWORD=${random_password.db[each.key].result}",
    "RADIUS_DB_NAME=${google_sql_database.radius[each.key].name}",
    # node-postgres reads sslmode=no-verify; libpq (psql) reads sslmode=require. Cloud SQL's certificate is
    # signed by the instance's own CA, which neither is given: the link is inside the private network.
    "DATABASE_URL=postgresql://${google_sql_user.radius_app[each.key].name}:${random_password.db[each.key].result}@${google_sql_database_instance.main.private_ip_address}:5432/${google_sql_database.radius[each.key].name}?sslmode=no-verify",
    "PSQL_URL=postgresql://${google_sql_user.radius_app[each.key].name}:${random_password.db[each.key].result}@${google_sql_database_instance.main.private_ip_address}:5432/${google_sql_database.radius[each.key].name}?sslmode=require",
    "SECRET_ENCRYPTION_KEY=${random_id.secret_key[each.key].b64_std}",
    "",
  ])
}

resource "google_secret_manager_secret_iam_member" "hub_env" {
  for_each  = local.hub_environments
  secret_id = google_secret_manager_secret.hub_env[each.key].secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.hub.email}"
}

resource "google_secret_manager_secret_iam_member" "hub_wg_key" {
  for_each  = local.hub_environments
  secret_id = google_secret_manager_secret.hub_wg_key[each.key].secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.hub.email}"
}

resource "google_compute_address" "hub" {
  for_each   = local.hub_environments
  name       = "radius-hub-${each.key}"
  region     = var.region
  depends_on = [google_project_service.apis]
}

# Routers dial the hub's WireGuard port. RADIUS itself is never exposed: it only travels inside the tunnels.
resource "google_compute_firewall" "hub_wireguard" {
  name          = "radius-hub-wireguard"
  network       = google_compute_network.vpc.name
  direction     = "INGRESS"
  source_ranges = ["0.0.0.0/0"]
  target_tags   = ["radius-hub"]
  allow {
    protocol = "udp"
    ports    = [tostring(var.hub_wg_port)]
  }
}

# Remote Winbox: the hub forwards one port per router to the router's Winbox while remote access is switched on (see
# docs/monitoring.md). Nothing listens on a port until the API opens it, and it closes by itself.
resource "google_compute_firewall" "hub_winbox" {
  name          = "radius-hub-winbox"
  network       = google_compute_network.vpc.name
  direction     = "INGRESS"
  source_ranges = ["0.0.0.0/0"]
  target_tags   = ["radius-hub"]
  allow {
    protocol = "tcp"
    ports    = [var.hub_winbox_ports]
  }
}

# Administration is over Identity-Aware Proxy (gcloud compute ssh --tunnel-through-iap): no public SSH.
resource "google_compute_firewall" "hub_iap_ssh" {
  name          = "radius-hub-iap-ssh"
  network       = google_compute_network.vpc.name
  direction     = "INGRESS"
  source_ranges = ["35.235.240.0/20"]
  target_tags   = ["radius-hub"]
  allow {
    protocol = "tcp"
    ports    = ["22"]
  }
}

resource "google_compute_instance" "hub" {
  for_each     = local.hub_environments
  name         = "radius-hub-${each.key}"
  machine_type = var.hub_machine_type
  zone         = var.hub_zone
  tags         = ["radius-hub"]

  allow_stopping_for_update = true

  boot_disk {
    initialize_params {
      image = "debian-cloud/debian-12"
      size  = 20
      type  = "pd-balanced"
    }
  }

  network_interface {
    subnetwork = google_compute_subnetwork.subnet.id
    access_config {
      nat_ip = google_compute_address.hub[each.key].address
    }
  }

  shielded_instance_config {
    enable_secure_boot          = true
    enable_vtpm                 = true
    enable_integrity_monitoring = true
  }

  service_account {
    email  = google_service_account.hub.email
    scopes = ["cloud-platform"]
  }

  metadata = {
    enable-guest-attributes = "TRUE"
    enable-oslogin          = "TRUE"
    startup-script          = file("${path.module}/../hub/startup.sh")
    reconcile-script        = file("${path.module}/../hub/reconcile.sh")
    project                 = var.project_id
    region                  = var.region
    repository              = google_artifact_registry_repository.images.repository_id
    environment             = each.key
    env-secret              = google_secret_manager_secret.hub_env[each.key].secret_id
    wg-key-secret           = google_secret_manager_secret.hub_wg_key[each.key].secret_id
    wg-address              = var.hub_tunnel_address
    wg-port                 = tostring(var.hub_wg_port)
  }

  depends_on = [
    google_secret_manager_secret_version.hub_env,
    google_secret_manager_secret_version.hub_wg_key,
    google_secret_manager_secret_iam_member.hub_env,
    google_secret_manager_secret_iam_member.hub_wg_key,
    google_artifact_registry_repository_iam_member.hub_pull,
  ]
}

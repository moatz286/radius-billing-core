resource "google_compute_network" "vpc" {
  name                    = "radius-vpc"
  auto_create_subnetworks = false
  depends_on              = [google_project_service.apis]
}

# Cloud Run reaches Redis and Cloud SQL through Direct VPC egress on this subnet.
resource "google_compute_subnetwork" "subnet" {
  name                     = "radius-subnet"
  ip_cidr_range            = var.subnet_cidr
  region                   = var.region
  network                  = google_compute_network.vpc.id
  private_ip_google_access = true
}

# Private services access: the peering Cloud SQL and Memorystore live behind.
resource "google_compute_global_address" "private_services" {
  name          = "radius-private-services"
  purpose       = "VPC_PEERING"
  address_type  = "INTERNAL"
  prefix_length = 16
  network       = google_compute_network.vpc.id
}

resource "google_service_networking_connection" "private_services" {
  network                 = google_compute_network.vpc.id
  service                 = "servicenetworking.googleapis.com"
  reserved_peering_ranges = [google_compute_global_address.private_services.name]
  depends_on              = [google_project_service.apis]
}

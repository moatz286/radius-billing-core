# One private-IP Postgres 15 instance; a database and login per environment.

resource "google_sql_database_instance" "main" {
  name                = "radius-postgres"
  database_version    = "POSTGRES_15"
  region              = var.region
  deletion_protection = true

  depends_on = [google_service_networking_connection.private_services]

  settings {
    tier                        = var.db_tier
    availability_type           = "ZONAL"
    disk_autoresize             = true
    deletion_protection_enabled = true

    backup_configuration {
      enabled                        = true
      point_in_time_recovery_enabled = true
      start_time                     = "21:00" # 00:00 in Khartoum
    }

    ip_configuration {
      ipv4_enabled                                  = false
      private_network                               = google_compute_network.vpc.id
      enable_private_path_for_google_cloud_services = true
    }
  }

  lifecycle {
    # The API reports an unset maintenance window as day=0/hour=0.
    ignore_changes = [settings[0].maintenance_window]
  }
}

resource "google_sql_database" "radius" {
  for_each        = local.environments
  name            = "radius_${each.key}"
  instance        = google_sql_database_instance.main.name
  deletion_policy = "ABANDON"

  # Losing this database means losing every voucher and accounting row.
  lifecycle {
    prevent_destroy = true
  }
}

resource "random_password" "db" {
  for_each = local.environments
  length   = 24
  special  = false # keeps the connection URL free of escaping
}

# Users created through the API join the cloudsqlsuperuser role, which is what
# lets the migrate job create tables, partitions and triggers.
resource "google_sql_user" "radius_app" {
  for_each = local.environments
  name     = "radius-app-${each.key}"
  instance = google_sql_database_instance.main.name
  password = random_password.db[each.key].result
}

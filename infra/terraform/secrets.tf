# Secret names are what .github/workflows/deploy.yml mounts:
#   radius-database-url-<staging|production>, radius-redis-url-<staging|production>

resource "google_secret_manager_secret" "database_url" {
  for_each  = local.environments
  secret_id = "radius-database-url-${each.key}"
  replication {
    auto {}
  }
  depends_on = [google_project_service.apis]
}

resource "google_secret_manager_secret_version" "database_url" {
  for_each = local.environments
  secret   = google_secret_manager_secret.database_url[each.key].id
  # Cloud SQL unix-socket form. The password has no special characters, so it
  # needs no escaping.
  secret_data = format(
    "postgresql://%s:%s@localhost/%s?host=/cloudsql/%s&sslmode=disable",
    google_sql_user.radius_app[each.key].name,
    random_password.db[each.key].result,
    google_sql_database.radius[each.key].name,
    local.sql_connection_name,
  )
}

resource "google_secret_manager_secret" "redis_url" {
  for_each  = local.environments
  secret_id = "radius-redis-url-${each.key}"
  replication {
    auto {}
  }
  depends_on = [google_project_service.apis]
}

resource "google_secret_manager_secret_version" "redis_url" {
  for_each = local.environments
  secret   = google_secret_manager_secret.redis_url[each.key].id
  # An empty user name with the AUTH string as the password.
  secret_data = format(
    "redis://:%s@%s:%d",
    google_redis_instance.radius[each.key].auth_string,
    google_redis_instance.radius[each.key].host,
    google_redis_instance.radius[each.key].port,
  )
}

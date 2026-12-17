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

# ---- API secrets (apps/api refuses to start without JWT_SECRET) ----

resource "random_password" "jwt" {
  for_each = local.environments
  length   = 64
  special  = false
}

resource "google_secret_manager_secret" "jwt_secret" {
  for_each  = local.environments
  secret_id = "radius-jwt-secret-${each.key}"
  replication {
    auto {}
  }
  depends_on = [google_project_service.apis]
}

resource "google_secret_manager_secret_version" "jwt_secret" {
  for_each    = local.environments
  secret      = google_secret_manager_secret.jwt_secret[each.key].id
  secret_data = random_password.jwt[each.key].result
}

# Opens POST /auth/bootstrap, which creates the first super admin and then closes for good.
resource "random_password" "bootstrap" {
  for_each = local.environments
  length   = 40
  special  = false
}

resource "google_secret_manager_secret" "bootstrap_token" {
  for_each  = local.environments
  secret_id = "radius-bootstrap-token-${each.key}"
  replication {
    auto {}
  }
  depends_on = [google_project_service.apis]
}

resource "google_secret_manager_secret_version" "bootstrap_token" {
  for_each    = local.environments
  secret      = google_secret_manager_secret.bootstrap_token[each.key].id
  secret_data = random_password.bootstrap[each.key].result
}

# Encrypts the router passwords stored for managing devices (SECRET_ENCRYPTION_KEY, AES-256-GCM).
# Losing or replacing this key makes the stored passwords unreadable: they would have to be entered again.
resource "random_id" "secret_key" {
  for_each    = local.environments
  byte_length = 32
}

resource "google_secret_manager_secret" "secret_key" {
  for_each  = local.environments
  secret_id = "radius-secret-key-${each.key}"
  replication {
    auto {}
  }
  depends_on = [google_project_service.apis]
}

resource "google_secret_manager_secret_version" "secret_key" {
  for_each    = local.environments
  secret      = google_secret_manager_secret.secret_key[each.key].id
  secret_data = random_id.secret_key[each.key].b64_std
}

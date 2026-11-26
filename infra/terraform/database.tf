# One database and one login per environment on the shared Cloud SQL instance.
# Adding databases and users does not modify the instance itself.

resource "google_sql_database" "radius" {
  for_each = local.environments
  name     = "radius_${each.key}"
  instance = data.google_sql_database_instance.shared.name

  # Losing this database means losing every voucher and accounting row.
  deletion_policy = "ABANDON"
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
  instance = data.google_sql_database_instance.shared.name
  password = random_password.db[each.key].result
}

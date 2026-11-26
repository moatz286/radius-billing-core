# One Memorystore instance per environment. The queue names carry no
# environment prefix, so staging and production must not share a Redis.

resource "google_redis_instance" "radius" {
  for_each = local.environments

  name           = "radius-redis-${each.key}"
  region         = var.region
  tier           = var.redis_tier[each.key]
  memory_size_gb = var.redis_memory_gb
  redis_version  = "REDIS_7_0"
  display_name   = "radius ${each.key} job queues"

  # The VPC already has private services access (Cloud SQL uses it).
  authorized_network = data.google_compute_network.vpc.id
  connect_mode       = "PRIVATE_SERVICE_ACCESS"

  auth_enabled            = true
  transit_encryption_mode = "DISABLED" # traffic stays inside the VPC

  redis_configs = {
    # BullMQ requires this: with an eviction policy Redis can silently drop
    # queued jobs when memory fills, and BullMQ warns about it at startup.
    "maxmemory-policy" = "noeviction"
  }

  depends_on = [google_project_service.redis]

  lifecycle {
    prevent_destroy = true
  }
}

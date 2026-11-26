variable "project_id" {
  description = "GCP project that hosts radius-billing-core (shared with sudarad)."
  type        = string
  default     = "sudarad"
}

variable "region" {
  type    = string
  default = "me-central1"
}

variable "vpc_network_name" {
  description = "Existing VPC that Cloud SQL and Memorystore attach to."
  type        = string
  default     = "sudarad-vpc"
}

variable "sql_instance_name" {
  description = "Existing Cloud SQL (Postgres 15) instance. radius gets its own databases and users on it."
  type        = string
  default     = "sudarad-postgres"
}

variable "redis_memory_gb" {
  description = "Memory per Redis instance (one per environment). BullMQ keeps little data; 1 GB is plenty."
  type        = number
  default     = 1
}

variable "redis_tier" {
  description = "BASIC has no replica and loses queued jobs on a restart; STANDARD_HA fails over."
  type        = map(string)
  default = {
    staging    = "BASIC"
    production = "BASIC"
  }
}

variable "vpc_subnet_name" {
  description = "Existing subnet that Cloud Run's Direct VPC egress uses."
  type        = string
  default     = "sudarad-subnet"
}

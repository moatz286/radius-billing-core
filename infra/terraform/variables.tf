variable "project_id" {
  description = "The generated project ID (the console shows the display name radius-billing)."
  type        = string
  default     = "orbital-ship-515911-f1"
}

variable "name_prefix" {
  description = "Prefix for globally unique bucket names."
  type        = string
  default     = "radius-billing"
}

variable "region" {
  type    = string
  default = "me-central1"
}

variable "github_portal_repository" {
  description = "owner/name of the customer portal repository. It deploys with its own, narrower service account."
  type        = string
  default     = "moatz286/radius-portal-web"
}

variable "github_repository" {
  description = "owner/name of the repository allowed to deploy (workload identity is restricted to it)."
  type        = string
  default     = "moatz286/radius-billing-core"
}

variable "subnet_cidr" {
  description = "Range for Cloud Run's Direct VPC egress."
  type        = string
  default     = "10.10.0.0/24"
}

variable "db_tier" {
  description = "Cloud SQL machine type. One instance holds both environments' databases."
  type        = string
  default     = "db-custom-1-3840"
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

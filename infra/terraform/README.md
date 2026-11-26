# radius-billing-core infrastructure (project `radius-billing`, ID `orbital-ship-515911-f1`, `me-central1`)

Everything radius needs, in its own project. Per environment (`staging`, `production`):

| What | Name |
|---|---|
| Database + login (one shared Postgres 15 instance, private IP, PITR backups) | `radius_<env>`, `radius-app-<env>` on `radius-postgres` |
| Memorystore Redis (BullMQ queues) | `radius-redis-<env>` |
| Secrets the deploy mounts | `radius-database-url-<env>`, `radius-redis-url-<env>` |
| Retention archive bucket | `radius-billing-archive-<env>` (versioned, create and read only) |

Shared: VPC `radius-vpc` + subnet, Artifact Registry `radius`, runtime account
`radius-run-sa` (its own secrets, Cloud SQL, archive buckets only), deploy account
`github-actions-sa`, and a workload identity pool that accepts **only** `moatz286/radius-billing-core`.

## Apply (by hand)

```
cd infra/bootstrap && terraform init && terraform apply   # once: the state bucket
cd ../terraform && terraform init && terraform plan       # read it: only additions
terraform apply
terraform output github_variables
```

Then set those as GitHub repository variables, and `RADACCT_ARCHIVE_BUCKET`
(from `github_environment_variables`) on each GitHub environment.

## Things to know

- State holds the database and Redis passwords; the state bucket is private and versioned.
- Redis `BASIC` has no replica: a restart loses queued jobs (schedules are recreated at startup).
  Use `STANDARD_HA` for production if that matters.
- One Cloud SQL instance (`db-custom-1-3840`, zonal) serves both environments. Split it if staging
  load should never touch production.
- Passwords are generated once and stay stable. Rotating one: taint its `random_password`, apply, redeploy.
- FreeRADIUS needs its own login to write `radacct`; not created here.
- Memorystore and Cloud SQL take 5 to 15 minutes to create.

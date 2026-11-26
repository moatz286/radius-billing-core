# radius-billing-core infrastructure

Adds to the existing `sudarad` project, per environment (`staging`, `production`):

| What | Name |
|---|---|
| Database + login on the shared Cloud SQL instance | `radius_<env>`, `radius-app-<env>` |
| Memorystore Redis (BullMQ queues) | `radius-redis-<env>` |
| Secrets the deploy mounts | `radius-database-url-<env>`, `radius-redis-url-<env>` |
| Runtime service account | `radius-run-sa` (secrets, Cloud SQL, archive bucket only) |
| Retention archive bucket | `<project>-radius-archive-<env>` (versioned, create and read only) |

It reads, and never changes, sudarad's VPC, subnet, Cloud SQL instance and
`github-actions-sa`. State is in `sudarad-terraform-state` under `radius-billing/state`.

## Apply (by hand)

```
cd infra/terraform
terraform init
terraform plan      # read it: expect only additions
terraform apply
terraform output github_variables
```

Then set the GitHub variables from the outputs (`gh variable set ... -R moatz286/radius-billing-core`),
and `RADACCT_ARCHIVE_BUCKET` on each environment.

## Things to know

- Terraform state holds the database and Redis passwords. The state bucket must stay private.
- Redis `BASIC` has no replica: a restart loses queued jobs (the schedules are recreated at startup).
  Use `STANDARD_HA` for production if that matters.
- The database passwords are generated once and stay stable. Rotating one means tainting its
  `random_password` and re-applying, then redeploying.
- The instance is a shared `db-f1-micro` (sudarad's). The radius database adds load to it; resize or
  split it if accounting volume grows.
- FreeRADIUS needs its own login to write `radacct`; that is not created here.

# radius-billing-core

Prepaid internet vouchers for ISPs and hotspot operators: sell and print vouchers, take payment by Bankak
transfer, authenticate users through FreeRADIUS, and meter their usage. Multi-tenant (one provider per
tenant), with resellers who sell from a prepaid wallet.

```
 customer / POS / admin ──► api (NestJS) ──► PostgreSQL ◄── FreeRADIUS ◄── MikroTik NAS (over WireGuard)
                                  │               ▲
                                  └──► job-worker (BullMQ on Redis): rollups, retention, lifecycle, reaper
```

| Part | What it does |
|---|---|
| `apps/api` | HTTP API: sign-in, plans, vouchers, subscriber accounts (`docs/subscribers.md`), resellers and wallets, POS sales, payments and receipt review, the captive portal, devices, sessions, reports |
| `apps/job-worker` | Scheduled jobs (all times Khartoum, UTC+2): voucher lifecycle (every minute), stale-session reaper (5 min), usage rollup (00:20), partition upkeep (02:10), radacct retention (03:30, dry-run by default) |
| `apps/net-worker` | Talks to the routers: delivers queued disconnects and live limit changes (RADIUS Disconnect and CoA). Runs where it can reach the devices, see `docs/devices.md` |
| `libs/radius` | The glue to FreeRADIUS and the routers: plan and voucher rows, code generation, lifecycle, the RADIUS packet codec, queued device commands |
| `libs/payments` | Reading receipt and statement screenshots (Google Cloud Vision, or Tesseract), parsing, matching and settling; see `docs/ocr.md` |
| `infra/freeradius` | The FreeRADIUS image config and its end-to-end test |
| `infra/terraform` | The GCP project: network, Cloud SQL, Redis, secrets, buckets, deploy identity |

## How a voucher lives

1. An admin creates a **plan** (speed, time and data caps, validity). Its limits become FreeRADIUS group rows.
2. **Vouchers** are generated (a batch, a POS sale, or an online purchase) and made loginable in the same transaction.
3. At the first login FreeRADIUS accepts it; the **lifecycle job** marks it ACTIVE and starts its validity clock.
4. Accounting flows into `radacct`; a trigger keeps `voucher_usage` current as sessions close, and FreeRADIUS counts caps from it.
5. When time, data or validity runs out the voucher is refused (by FreeRADIUS at once, by the lifecycle job in the status), and anyone online on it is disconnected by the net-worker. Disabling a voucher, or an admin's disconnect, does the same; editing a plan's speed updates sessions already online.

Money is an append-only ledger (`Transaction`); a reseller's wallet cannot pass its credit limit (a database constraint),
and every sale is idempotent (`Idempotency-Key`).

## Working on it

```bash
npm ci
npm run prisma:generate
npm run typecheck && npm run lint
npm test                      # unit tests; database tests are skipped without TEST_DATABASE_URL
infra/freeradius/e2e.sh       # the whole chain against a real FreeRADIUS (needs Docker)
```

Database tests need PostgreSQL (and Redis for the queue tests):

```bash
TEST_DATABASE_URL=postgresql://postgres:pw@localhost:5432/radius_test \
TEST_REDIS_URL=redis://localhost:6379 npm test
```

Tips: run Postgres with `-c fsync=off -c synchronous_commit=off` (and on tmpfs) for tests; it is several times faster.
Run `npm run typecheck`, not only `tsc -p tsconfig.json`: the root config misses errors the app builds report.

## Configuration (apps/api)

| Variable | |
|---|---|
| `DATABASE_URL`, `JWT_SECRET` (32+ bytes) | required |
| `RECEIPTS_BUCKET`, `SECRET_ENCRYPTION_KEY` (32 bytes, base64) | required in production |
| `BOOTSTRAP_TOKEN` | enables the one-time `POST /auth/bootstrap` that creates the first super admin |
| `OCR_ENGINE` (`none`, `vision` or `tesseract`), `VISION_LANGUAGE_HINTS` (`ar,en`) | optional; deployed with `vision`. `tesseract` needs the image built with `WITH_OCR=true` |
| `REDIS_URL` | optional; makes the customer app's login lockout count in Redis, shared by every API instance. Unset: each instance counts alone |
| `CORS_ORIGINS`, `TOKEN_TTL` (`12h`), `PORT` | optional |

The environment is validated at startup and every problem is named at once.

## First run on a new environment

1. Apply the Terraform in `infra/` (see `infra/terraform/README.md`) and set the GitHub variables it prints.
2. Push to `development` (staging) or `main` (production). CI, migrations and deploy run.
3. Create the first administrator, once, with the token from Secret Manager (`radius-bootstrap-token-<env>`):
   `POST /auth/bootstrap` with header `X-Bootstrap-Token` and `{ "email", "password" }` (12+ characters).
4. As that super admin: `POST /tenants` to onboard a provider, who then sets payment details (`PUT /payments/settings`),
   registers devices (`POST /nas`), and creates plans.
5. Set `RADACCT_RETENTION_MODE` only after you have watched a few dry runs; `drop` deletes data (after archiving and verifying it).

## Not built yet

- Online payment providers and webhooks: needs a provider chosen.
- RouterOS API management and WireGuard peer management in the net-worker (health probes are done).
- The web portal, admin UI and POS app (`radius-portal-web`, `radius-pos-mobile`) are scaffolds.
- Running FreeRADIUS and the net-worker in production: both need UDP and a WireGuard path to the devices, so not Cloud Run. See `docs/devices.md`.

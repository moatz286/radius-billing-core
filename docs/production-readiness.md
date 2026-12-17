# Production readiness plan

Run `infra/prod-preflight.sh` any time: it is read-only and lists what still blocks a production deploy.

## Phase 1 - Unblock the first deploy (needs the owner's OK: it changes production settings)
1. Redis secret `radius-redis-url-production`: new version with only the host swapped to the instance's current address (`gcloud redis instances describe radius-redis-production`). The instance address has changed more than once, so re-check right before.
2. Create `radius-observe-app-key-production` and `radius-observe-app-secret-production` (own key pair from the Observe dashboard); grant `radius-run-sa` secretAccessor.
3. GitHub `production` environment variables: `CORS_ORIGINS` (the production portal address), `PORTAL_BASE_URL` (same), and the three `WG_HUB_*` values once the production hub exists.
4. Decide the production domain and TLS (Cloud Run URL is fine for a pilot).

## Phase 2 - Pilot deploy
1. Merge `development` into `main` through a pull request (87 commits: review the list, run the full suite).
2. Deploy runs CI first, then creates the three production services; confirm `/health`, run migrations, create the owner account with the bootstrap token, then rotate the bootstrap token.
3. Smoke test with one friendly provider: login, plan, cards (print/PDF/QR), sell, a subscriber login through a real router and RADIUS.

## Phase 3 - Safety net (before more providers)
1. Alerts: error rate, latency, job-worker down, Redis/DB down, database disk; notify by e-mail/WhatsApp.
2. Restore drill: restore a database backup into a scratch instance and confirm the app starts on it (backups and point-in-time recovery are already on).
3. Database high availability (regional) once there are paying providers.
4. Load test the login/accounting path and the card-printing endpoints at the expected size; set Cloud Run min instances for the API.
5. Security pass: change every password that was pasted into chat, review rate limits and CORS, dependency audit, owner-only routes, secrets rotation notes.

## Phase 4 - Payments and growth
1. Online payment gateways with real test money, then live.
2. Staff-user creation for owners, test-data cleanup, mobile POS app brought up to the current API.
3. Wider rollout provider by provider.

## Status
- 2026-12-17: Production is live (API, job-worker, hub, portal; first owner created). Earlier steps: production Redis secret (version 2); GitHub production variables CORS_ORIGINS and PORTAL_BASE_URL (Cloud Run address for the pilot: cards printed now keep pointing there); production hub VM `radius-hub-production` (34.18.27.30:51820) with WG_HUB_* set. Hub containers start working after the first production deploy pushes the `:production` images. Observe keys for production stored in Secret Manager (radius-run-sa can read them); the API reports as radius-api-production when DEPLOY_ENV=production. Hub is a single VM (add a second before launch).

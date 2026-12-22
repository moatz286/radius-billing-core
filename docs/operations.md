# Expenses, card history, extensions, hotspot page, public store, monitoring

Who may call what: **staff** means a provider's administrator (a staff role needs the named permission; one without a role
has them all), **owner** means the platform owner (a super admin), **seller** means a reseller too. A super admin names
`tenantId`; anyone else acts on their own provider. Lists page with `limit` and `cursor` and return `nextCursor`.

New permissions for staff roles: `expenses.manage`, `audit.view`, `hotspot.manage`. `reports.view` now also covers the
financial report and the network-usage report.

## Expenses and the financial report

`POST /expenses` (staff `expenses.manage`) `{ "category": "Rent", "amount": "300.50", "note"?, "spentOn"?: "2026-12-01" }`
(`spentOn` defaults to today in Khartoum; the amount must be more than zero). `GET /expenses?category=&from=&to=` returns
`{ items, nextCursor, total }` where `total` is the sum of everything matching the filters, not only this page.
`PATCH /expenses/:id` (any of category, amount, note (nullable), spentOn) and `DELETE /expenses/:id` → `{ "deleted": true }`.

`GET /reports/financial?from=&to=` (staff `reports.view`, default the last 30 days, at most 366) →
```json
{ "from": "…", "to": "…",
  "days": [{ "day": "2026-12-01", "revenue": "1000.00", "expenses": "400.00", "net": "600.00" }],
  "totals": { "revenue": "1000.00", "expenses": "400.00", "net": "600.00" },
  "expensesByCategory": [{ "category": "Power", "count": 1, "total": "400.00" }] }
```
Revenue is the same figure as `GET /reports/sales` (voucher and online sales, subscription renewals and add-ons, less refunds).

## Card history, deleting cards, activity log

`GET /vouchers` takes `view=sold|expired|deleted` (sold: handed out; expired: expired or used up; deleted: removed by an
administrator). Without a `view`, **deleted cards are left out** of the list, the export and the summary counts. A voucher
now also has `deletedAt`.

`POST /vouchers/delete` (staff `vouchers.manage`): `{ "codes": ["ABCD1234", …] }` (up to 500) **or**
`{ "expired": true, "olderThanDays"?: 30 }`. Response `{ "deleted": 12, "skipped": [{ "code", "reason" }], "more": false }`.
Only finished cards (expired, used up, refunded) and cards never handed out (unused or disabled, no sale) are deleted; a card in
use or sold but unused is skipped with a reason (`in use`, `sold, not used yet`, `not found`). The login is removed at once, the
row stays as the record (and the usage history), and the deletion is written to the activity log. Deleting every expired card
does at most 5000 per call; `more: true` means call again.

`GET /audit-logs?entity=&entityId=&action=&actor=&from=&to=` (staff `audit.view`) → `{ items: [{ id, at, actor, actorEmail,
action, entity, entityId, meta }], nextCursor }`, newest first. `action` matches the start (`voucher` finds `voucher.delete`,
`voucher.disable`...). Entities include `Voucher`, `VoucherBatch`, `Plan`, `Subscriber`, `Expense`, `NasDevice`, `Tenant`.

## Temporary extensions

`POST /subscribers/:id/extensions` (staff `subscribers.adjust`) `{ "days": 1-30, "reason"?: "…" }` opens the account for that many
days from the end of the paid period (from now when it has already ended). One open extension per subscriber (409
`EXTENSION_ALREADY_ACTIVE`); a disabled subscriber is refused (409 `SUBSCRIBER_DISABLED`). **The next renewal counts from the real
end of the paid period**, so the days given are not a gift on top; that renewal marks the extension `SETTLED`.
`POST /subscribers/:id/extensions/:extensionId/cancel` restores the paid end (and cuts the subscriber off if it has passed).
`GET /subscriber-extensions?subscriberId=&status=ACTIVE|SETTLED|ENDED|CANCELLED` is the log (staff `subscribers.adjust`).
An extension is `{ id, subscriberId, username, fullName, previousExpiresAt, extendedUntil, reason, status, grantedBy, createdAt,
closedAt }`. One whose time ran out reads as `ENDED`.

## Hotspot login page and walled garden

Settings: `GET /settings/hotspot` (staff `hotspot.manage`), `PATCH /settings/hotspot` (**owner**):
`{ title, welcome, logoUrl (https or null), primaryColor ("#rrggbb"), supportPhone, terms, walledGarden: ["pay.example.com", "*.cdn.example.com"] }`.
`GET /settings/hotspot/walled-garden.rsc` (staff `devices.manage`) is a RouterOS script that replaces the router's walled-garden
entries (those commented `radius-billing`) with the list; paste it into the router's terminal.

Notices: `POST|GET /hotspot-announcements`, `PATCH|DELETE /hotspot-announcements/:id` (staff `hotspot.manage`):
`{ title, body, startsAt?, endsAt?, isActive }`; each comes back with `live` (on and inside its dates).

Public (no sign-in): `GET /portal/:slug/hotspot` → `{ name, title, welcome, logoUrl, primaryColor, supportPhone, terms, notices }`
(the walled garden is not included), and `GET /portal/:slug/hotspot/login.html`, the router's `login.html`: download it onto
the router (`/tool fetch url=… dst-path=hotspot/login.html`). It is a plain username/password form using the router's own
`$(link-login-only)` fields, so the hotspot profile must allow `http-pap` (the router set-up script adds it). Everything a provider typed is HTML-escaped.

## Public store, widget, web POS

`GET|PATCH /settings/storefront` (read: staff `hotspot.manage`; write: **owner**):
`{ enabled, title, description, logoUrl, primaryColor, contactPhone, whatsapp, planIds: [uuid] | null }` (`null`: every active plan).
Public: `GET /store/:slug` → the store's branding, `plans`, `currency`, `acceptingPayments`, `payTo` and `buyUrl`; 404 while
disabled. Open to any website (CORS `*`). To buy, the web app uses the existing portal flow (`POST /portal/:slug/purchases`, then the
receipt upload). `buyUrl` is `STORE_BASE_URL/<slug>` when that setting is present.
`GET /store/:slug/widget.js`: `<div id="radius-store"></div><script src="https://API/store/<slug>/widget.js"></script>` puts the
price list on any page (set `PUBLIC_API_URL` when the API sits behind a proxy).

`GET /pos/catalog` (seller): `{ discountPct, plans: [{ …plan, cost }] }`, `cost` being what this seller pays (a reseller's
discount applied; an administrator pays the price). The web POS then posts to `/pos/sales` as before.

## Device monitoring, VPN, network usage, login summary

- `GET /nas/:id/monitor?hours=24` (staff `devices.manage`, up to 168): `{ points: [{ at, ok, cpuLoad, uptimeSeconds }] (at most 300),
  summary: { samples, availabilityPct, avgCpu, maxCpu, consecutiveFailures, lastFailureAt, lastError, reboots } }`. The net-worker
  records one sample per router per probe (default every minute) and keeps a week.
- `GET /monitoring/vpn?status=` (staff `devices.manage`): the WireGuard tunnels as the hub sees them: `{ total, connected, stale, down,
  never, unknown, items: [{ id, shortname, tunnelIp, status, lastHandshakeAt, handshakeAgeSeconds, rxBytes, txBytes, checkedAt,
  remoteAccess }] }`. `connected`: handshake within 3 minutes; `stale`: within 15; `down`: older; `never`: none yet; `unknown`: the
  hub has not reported in the last 5 minutes (so the state cannot be trusted).
- `GET /monitoring/network?from=&to=` (staff `reports.view`): customer traffic per device and per Khartoum day from accounting.
  `inputOctets` is what customers uploaded, `outputOctets` what they downloaded.
- `GET /logs/logins/summary?from=&to=` (seller, same visibility as `/logs/logins`, default 7 days, at most 92): `{ totals, days: [{ day,
  accepted, rejected }], topRejectedAccounts: [{ username, rejected }], devices: [{ device, accepted, rejected }] }`.

## Remote Winbox

`GET /nas/:id/remote-access` (staff `devices.manage`) and `PUT /nas/:id/remote-access` (**owner**) `{ "enabled": true, "minutes": 5-480 }`
(default 60) →
```json
{ "configured": true, "enabled": true, "host": "hub.example.com", "port": 20417, "address": "hub.example.com:20417",
  "until": "…", "remainingSeconds": 1790 }
```
Open Winbox to `address`. Each router keeps the same port. It closes by itself when the time is up (or with `enabled: false`).

How it works: the API only records the port and the end time. The hub's `reconcile.sh` (every minute) forwards that TCP port to the
router's Winbox (8291) through its tunnel while the time has not passed, so **opening or closing takes up to a minute**. It also
copies each tunnel's last handshake and byte counts into the `nas` table, which is what `/monitoring/vpn` reads.

To switch it on for a deployment:
1. API settings: `WINBOX_PUBLIC_HOST` (the hub's public name or address; a GitHub environment variable of the same name, applied by the deploy), `WINBOX_PORT_MIN`/`WINBOX_PORT_MAX` (default 20000-29999).
   Without `WINBOX_PUBLIC_HOST` the call answers 409 `REMOTE_ACCESS_NOT_CONFIGURED`.
2. Terraform: `hub_winbox_ports` (default `20000-29999`, keep it equal to the range above) opens those ports on the hub. Nothing
   listens on a port until a router's remote access is on.
3. Each router must accept Winbox from the hub's tunnel address. The set-up script does this; paste it again on a router set up
   before that. Its Winbox service must be on (`/ip service set winbox disabled=no`) and not limited to other addresses.
Anyone who reaches the port still needs the router's own login: keep strong router passwords.

## Search

`GET /search?q=&limit=` (any signed-in user; `q` 2 to 60 characters, `limit` per kind 1 to 20, default 6; 60 a minute). One box over everything the caller may already see:
`{ subscribers: [{ id, username, fullName, phone, status }], vouchers: [{ code, status, planName }], resellers: [{ id, name, phone }], tickets: [{ id, subject, status }] }`.

- Subscribers match on part of the login or name, or on the phone written any way (`0912345678`, `+249 91 234 5678`, `00249…`). Deleted ones are left out.
- Cards match on the start of the code (dashes and case ignored, 3 characters or more); deleted cards are left out.
- A reseller sees only their own subscribers and cards, and no resellers or tickets. Tickets need `support.manage`. A super admin passes `tenantId`.

## Importing cards from another system

`POST /voucher-batches/import` (`vouchers.manage`) `{ planId, codes: [up to 2000], resellerId?, outletId?, layout? }` keeps the codes printed on cards made elsewhere,
so those cards keep working. Codes are trimmed and upper-cased; each must be 4 to 32 letters or digits. The reply is `{ id, imported, skipped: [{ code, reason }] }`
with `reason` `invalid`, `duplicate` (listed twice) or `exists` (already a card, a subscriber's login or a RADIUS login, in any provider). The rest become one
READY batch of UNUSED cards on the plan, counted against the provider's cards-per-month limit. Nothing is imported (and `id` is null) when every code clashes.
Audited as `voucher-batch.import`.

## Platform notices

The platform owner posts notices (maintenance, what is new) that every signed-in user sees while they are live.

- `GET /notices` (any signed-in user): the notices showing now, newest first: `[{ id, title, body, startsAt, endsAt, isActive, live, createdAt }]`.
- Owner only: `GET /platform/notices` (all, with `live`), `POST /platform/notices` `{ title (≤120), body (≤1500), startsAt?, endsAt?, isActive? }`,
  `PATCH /platform/notices/:id`, `DELETE /platform/notices/:id`. Audited as `notice.*`. Migration `20261227000000_platform_notices`.

## Working as a provider (owner impersonation)

`POST /tenants/:id/impersonate` (platform owner, for providers they may act on) `{ reason (5 to 300 characters), userId?, allowChanges? }` opens a session as the provider's main
administrator, or as the staff member or reseller `userId`. The reply has the same shape as a sign-in (`accessToken`, `expiresAt`, `user`) plus `readOnly`.

- **Read-only unless `allowChanges: true`.** In a read-only session every request that is not GET, HEAD or OPTIONS is 403 `IMPERSONATION_READ_ONLY` (sign-out is the one exception).
- **30 minutes, not renewable.** It also ends at sign-out, and the moment the owner is deactivated or loses the provider.
- Even with changes allowed, `auth/change-password`, `users` and `staff-roles` stay closed (403, `IMPERSONATION_BLOCKED` or the route's own refusal). Owner-only routes stay closed too, because the session has the target's role.
- You cannot start one from inside another, nor work as a super admin or as a user of another provider.
- `GET /auth/me` returns `impersonatedBy` (the owner's id) and `readOnly` for such a session, so a screen can show a banner.
- **Audit, in the provider's own activity log:** `impersonation.start` (actor = the owner, with the reason, the account and whether it is read-only), `impersonation.action` for each
  change made (method and path), and `impersonation.end` at sign-out.

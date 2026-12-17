# Subscriber accounts

A **subscriber** is a customer with a standing login (PPPoE or hotspot) who renews a plan, unlike a voucher, which is
used once. The login lives in the same FreeRADIUS tables as a voucher's (`radcheck`, `radusergroup`, `radreply`), so
the router, the plan limits (speed, simultaneous use, time and data caps) and the disconnect machinery are the same.

Money, errors, `Idempotency-Key` and the Khartoum conventions are as in `frontend-api.md`.

## States

| Status | Login | How it gets there |
|---|---|---|
| `PENDING` | closed | created with `activate: false`; never paid |
| `ACTIVE` | open until `expiresAt` | a first period or a renewal was paid |
| `EXPIRED` | closed, and sessions are cut off | the job-worker (every minute) found `expiresAt` in the past |
| `DISABLED` | closed, and sessions are cut off | an admin pressed disable; **enable** returns it to ACTIVE, EXPIRED or PENDING as the dates say |

FreeRADIUS also refuses logins after `expiresAt` by itself (the `Expiration` row), so the status lag of up to a minute
never lets anyone in.

## Endpoints

A seller is a reseller (sees and acts on **their own** subscribers only; they pay from the wallet, with their discount) or an
admin (the whole tenant; direct sales). Locking, deleting and changing a plan without a sale are admin-only (403 for a reseller).

| | |
|---|---|
| `POST /subscribers` | add a customer (and charge the first period) |
| `GET /subscribers` | list: `status`, `service`, `planId`, `resellerId`, `q` (username, name or phone), `online=true\|false`, `debtors=true\|false`, `expiringInDays`, `limit`, `cursor` |
| `GET /subscribers/summary` | `{ total, pending, active, expired, disabled, online, expiringIn3Days, debtors, totalDebt, totalCredit }` (money as strings; `totalDebt` is a positive figure) |
| `GET /subscribers/:id` | one subscriber with `recentSessions` (10) and `renewals` (10) |
| `PATCH /subscribers/:id` | `fullName`, `phone`, `address`, `notes`, `staticIp`, `boundMac` (null clears), `planId` (admin; free; sessions are ended so the new limits apply), `resellerId` (admin; a reseller, or `null` for the provider) |
| `POST /subscribers/:id/expiry` | admin: `{ "expiresAt": "2026-12-31T00:00:00Z" }` sets the end of the paid period by hand, free. Past: expires now. Future: open until then (a never-paid account is opened). 409 `SUBSCRIBER_DISABLED` if disabled |
| `POST /subscribers/:id/balance` | `{ "amount": "500", "note"? }` + `Idempotency-Key`: the customer paid in (a reseller for their own customers) |
| `POST /subscribers/:id/debt` | admin, same body: an amount the customer owes |
| `GET /subscribers/:id/ledger` | the subscriber's own ledger, newest first: `{ balance, items, nextCursor }` |
| `POST /subscribers/:id/usage` | admin: record consumption by hand, `{ "mode": "add"\|"set", "usedMiB"?, "usedSeconds"? }` + `Idempotency-Key` |
| `POST /subscribers/:id/quota` | admin: grant extra for the rest of this period, `{ "extraMiB"?, "extraSeconds"? }` + `Idempotency-Key` |
| `GET /subscribers/:id/usage-history` | traffic per Khartoum day for charts, see "Usage history" |
| `GET /subscribers/:id/sessions` | the session history, newest first, paged |
| `GET /subscribers/:id/sessions/export` | the same as a CSV |
| `GET /reports/subscribers/top-usage` | the heaviest users of a range |
| `POST /subscribers/import` | admin: move customers in from a CSV, see "Import" |
| `POST /subscribers/:id/charges/:transactionId/refund` | admin: take back a renewal, an activation or an add-on, see "Refunds" |
| `POST /subscribers/:id/addons` | buy an add-on package (needs `Idempotency-Key`), see below |
| `POST /subscribers/bulk` | one action over many subscribers, see below |
| `POST /subscribers/:id/renew` | buy more time |
| `POST /subscribers/:id/password` | `{ "password"? }` → a new one, shown only in this response |
| `POST /subscribers/:id/disconnect` | end the online sessions → `{ queued }` |
| `POST /subscribers/:id/disable` · `/enable` | admin |
| `DELETE /subscribers/:id` | admin; 409 `SUBSCRIBER_ONLINE` while online; the ledger and accounting stay |

### `POST /subscribers` (needs `Idempotency-Key` unless `activate` is false)
```json
{ "username": "ali.home", "fullName": "Ali Hassan", "planId": "…", "service": "PPPOE", "password": "optional",
  "phone": "0912345678", "address": "…", "notes": "…", "staticIp": "10.50.0.9", "boundMac": "AA:BB:CC:DD:EE:01",
  "resellerId": "admin only, optional", "activate": true }
```
`username`: 3-40 characters, **lowercase** letters, digits and `. _ -` (400 otherwise: the router sends the name as typed, and "Ali" and
"ali" would be two logins). Taken, or the same as a voucher code → 409 `SUBSCRIBER_USERNAME_TAKEN`. → 201:
```json
{ "subscriber": { "id": "…", "username": "ali.home", "fullName": "Ali Hassan", "status": "ACTIVE", "service": "PPPOE",
    "planId": "…", "planCode": "HOME", "planName": "Home", "resellerId": null, "resellerName": null,
    "phone": null, "address": null, "notes": null, "staticIp": null, "boundMac": null,
    "activatedAt": "…", "expiresAt": "…", "daysLeft": 30, "createdAt": "…",
    "online": false, "usage": { "seconds": 0, "bytes": 0, "lastSessionAt": null } },
  "password": "k7m2qx9a",
  "activation": { "transactionId": "…", "total": "900.00", "retailTotal": "1000.00", "tender": null, "balance": "600.00", "shiftId": null } }
```
`password` is the only time it is shown (`null` on a replay of the same key). `activation` is `null` without `activate`.
`total` is what left the wallet (`"0.00"` for an admin), `retailTotal` the price.

### `POST /subscribers/:id/renew` (needs `Idempotency-Key`)
`{ "periods": 1, "planId": "…", "tender": { "method": "CASH", "received": "1500" } }`, all optional. → 201
`{ subscriber, previousExpiresAt, transactionId, total, retailTotal, tender, balance, shiftId }`.
- A period is the plan's validity. It **starts when the current one ends**, or now if it already has; `periods` buys several.
- `planId` renews onto another plan (priced at that plan); the sessions are ended so the new limits apply.
- What was used so far stops counting against the plan's time and data caps (the old figures are kept in the ledger row's `meta.usageBefore`).
- Errors: 402 `WALLET_INSUFFICIENT`, 400 `TENDER_TOO_LOW`, 409 `SUBSCRIBER_DISABLED`, 409 `IDEMPOTENCY_KEY_REUSED`. A retry returns the same result with `"replayed": true`.
- The ledger row is `SUBSCRIPTION` (`GET /transactions?type=SUBSCRIPTION`), linked to the subscriber and the cashier's open shift, so shifts count it.
  A renewal can be refunded, see "Refunds".

## Usage history

All four take `from` and `to` (Khartoum days, `2026-12-01`; default the last 30 days, at most 366) and are visible to whoever can see the subscriber (a reseller only their own).

- `GET /subscribers/:id/usage-history` → `{ subscriberId, username, from, to, totals, days }`. `days` has one entry for **every** day in the range (zeros included, so a chart needs no gap filling): `{ day, sessions, seconds, inputOctets, outputOctets }`. `totals` adds `averageBytesPerDay` and `busiestDay: { day, bytes }`. A session counts on the day it **started**. Days the nightly rollup has covered come from it (it outlives radacct's 13 months online); today and any day not rolled up yet are counted from the sessions.
- `GET /subscribers/:id/sessions?limit&cursor` → `{ from, to, items, nextCursor }`, newest first, `limit` up to 200; pass `nextCursor` back as `cursor`. Items are as in `recentSessions` of the subscriber: `startedAt, stoppedAt, seconds, inputOctets, outputOctets, ip, mac, device, terminateCause`. `inputOctets` is what the customer **sent** (upload) and `outputOctets` what they **received** (download), as the router counts them.
- `GET /subscribers/:id/sessions/export` → a CSV (UTF-8 with a byte order mark, Khartoum time, up to 10,000 sessions) with download and upload columns.
- `GET /reports/subscribers/top-usage?sort=bytes|seconds&limit&planId&groupId` → `{ from, to, sort, items: [{ rank, subscriberId, username, fullName, planCode, sessions, seconds, inputOctets, outputOctets, totalBytes }] }`. For a reseller it covers only their own customers.

## Import

`POST /subscribers/import` (admin) moves customers in from another system. Body: `{ "csv": "<the file's text>", "planId"?, "resellerId"?, "createGroups"?: false, "dryRun"?: true }`.

- **`dryRun` is on unless you turn it off**, so a first try only reports. Send `"dryRun": false` to write. Nothing is charged: balances and end dates are taken as they are.
- The first line is the header; names are not case-sensitive and `_`, `-` and spaces are ignored. `username` and `name` (or `fullname`) are required. Optional: `password` (generated when empty, and returned once in the report), `plan` (a plan **code**; `planId` is the default for rows without one), `expires` (`2026-12-31` or `31/12/2026`, valid through the end of that day in Khartoum, or a full date and time), `balance` (a debt is negative, recorded as an opening entry in the customer's ledger), `group` (by name), `phone`, `address`, `notes`, `service` (`PPPOE` or `HOTSPOT`), `staticip`, `mac`. Other columns are listed in `ignoredColumns`. Commas, semicolons (Excel) or tabs are accepted, with a byte order mark.
- A row with an end date in the future becomes `ACTIVE`, one in the past `EXPIRED`, one without a date `PENDING` (closed until paid).
- At most 2000 rows and about 900 KB a time. Each row is its own transaction: a bad row never stops the others.
- Reply: `{ dryRun, fileError, summary: { rows, ok, failed, newGroups, withBalance, generatedPasswords }, ignoredColumns, rows: [{ row, username, ok, error?: { code, message }, password? }] }` where `row` is the file's own line number. A file that cannot be used at all has `fileError` (`CSV_EMPTY`, `CSV_UNREADABLE`, `CSV_MISSING_COLUMNS`, `CSV_TOO_MANY_ROWS`, `PLAN_NOT_FOUND`, `RESELLER_NOT_FOUND`). Row error codes: `INVALID_USERNAME`, `DUPLICATE_IN_FILE`, `USERNAME_TAKEN`, `INVALID_NAME`, `INVALID_PASSWORD`, `PLAN_NOT_FOUND`, `INVALID_SERVICE`, `INVALID_EXPIRY`, `INVALID_BALANCE`, `INVALID_IP`, `INVALID_MAC`, `GROUP_NOT_FOUND`.
- Sending the same file twice is safe: every row of the second run fails with `USERNAME_TAKEN`.

## Refunds

`POST /subscribers/:id/charges/:transactionId/refund` (admin) takes back one charge: the `transactionId` of a renewal, an activation or an add-on, as returned when it was bought and listed in `renewals`. One charge can be refunded once (409 `CHARGE_ALREADY_REFUNDED`).

- **The money returns** to where it came from: a reseller's wallet gets back what it paid, and if the customer paid from their own balance it is credited back as a `REFUND` entry in their ledger. Cash is counted as a refund in the shift that took it.
- **A renewal or activation is undone:** the end date goes back to what it was (an activation goes back to `PENDING`, closed until paid), the plan goes back if the renewal changed it, and the usage the renewal reset is counted again. Only the **latest** period change can be refunded; if a later renewal exists or the end date was changed by hand it is 409 `REFUND_NOT_LATEST`, so refund the later one first.
- **An add-on** takes its extra data or time away again. Once a renewal has started a new period it cannot be refunded (409 `REFUND_NOT_LATEST`).
- A charge with no record of what it changed is 409 `CHARGE_NOT_REFUNDABLE`.
- 201 `{ refund: { transactionId, refundOf, retailRefunded, walletRefunded, balanceRefunded, balance, createdAt }, subscriber }`. `walletRefunded` is `null` for an admin's direct sale and `balanceRefunded` is `null` unless the balance paid.

## Usage and quota

Every subscriber response carries `quota`: what is left of the plan's caps for this period (usage counts **finished** sessions; `null` where the plan has no cap):
```json
"quota": { "data": { "capBytes": 1048576000, "usedBytes": 314572800, "remainingBytes": 734003200 },
           "time": { "capSeconds": null, "usedSeconds": 5400, "remainingSeconds": null } }
```
- Both need an `Idempotency-Key` (400 without one). A retry with the same key and the same body changes nothing and returns the subscriber with `"replayed": true`; the same key with another body is 409 `IDEMPOTENCY_KEY_REUSED`.
- `POST …/usage` records consumption the system did not see (a customer moved here, a correction). `add` adds to what is counted, `set` replaces the figure you give (the other is left alone).
- `POST …/quota` grants extra data or time **on top of the plan**, by lowering what counts as used, so `remainingBytes` can exceed `capBytes`. It lasts until the next renewal, which starts a fresh period.
- Both are admin only, audited with the figures before the change, and **not idempotent**: a repeated request adds again.
- Online subscribers who use up a cap are disconnected by the job-worker (every minute), counting what their open session has used so far; the next login is refused by FreeRADIUS until a renewal or a grant.

## Add-on packages

Extra data and/or time a subscriber buys **on top of the plan** during the current period (the plan's own cap is unchanged; the extra is gone at the next renewal).

- `POST /addons` (admin) `{ "code": "GB5", "name": "5 GB", "price": "300", "extraMiB": 5120, "extraSeconds": null }`: at least one of `extraMiB` and `extraSeconds`.
  `GET /addons` (`active=true\|false`; a reseller sees only the active ones), `PATCH /addons/:id` (`name`, `price`, `extraMiB`, `extraSeconds`, `isActive`). The code is fixed. Switch one off with `isActive: false`; there is no delete, so past sales stay readable.
- `POST /subscribers/:id/addons` `{ "addOnId": "…", "tender"?, "payWith"?: "BALANCE", "allowDebt"? }` + `Idempotency-Key` → 201
  `{ addOn, subscriber, transactionId, total, retailTotal, tender, balance, shiftId }`. Paid exactly like a renewal (reseller wallet at their discount, an admin directly, cash with change, or the customer's balance), and appears in the
  subscriber's `renewals` and ledger (`kind: "ADDON"`). Only an `ACTIVE` subscriber can buy one (409 `SUBSCRIBER_NOT_ACTIVE`: renew first). A retry with the same key returns the first result with `"replayed": true`.

## Balance and debt

Every subscriber has a `balance` (a money string): **positive is credit** the customer paid in, **negative is debt** they owe.
`debtSince` is when it last went below zero (`null` while it is zero or more), for "stop debtors after N days" policies.

- `POST /subscribers/:id/balance` raises it; paying in more than the debt clears the debt first, and the rest is credit.
- `POST /subscribers/:id/debt` lowers it (admin).
- `POST /subscribers/:id/renew` with `"payWith": "BALANCE"` takes the retail price from the balance instead of cash (not together with `tender`).
  If the balance is short: 402 `SUBSCRIBER_BALANCE_INSUFFICIENT` with `available` and `retailTotal`, and nothing is charged anywhere. Add `"allowDebt": true` to renew on credit:
  the balance goes negative by the shortfall. A reseller's wallet is charged the same either way (their cost), the balance is only between the reseller and the customer.
- Every change is a ledger row (`TOPUP`, `DEBT`, `RENEWAL` with `transactionId`), written in the same transaction as the balance, and rows are never edited or deleted.
  A retried request with the same `Idempotency-Key` returns the first result with `"replayed": true`; the same key with another amount is 409 `IDEMPOTENCY_KEY_REUSED`.
- `POST …/balance` also takes `"method": "CASH"` (the default) or `"TRANSFER"`. A **cash** top-up taken while the cashier has a shift open counts in that shift's `cashTotal` (and `topUps`),
  so the till reconciles; a transfer does not. A renewal or add-on paid in cash with `tender` counts the same way; one paid `BALANCE` is not cash.
- Subscription renewals and add-ons are takings in `/reports/sales` and `/reports/summary`, like voucher sales.

## Bulk actions: `POST /subscribers/bulk`

```json
{ "action": "renew", "ids": ["…", "…"], "periods": 1 }
{ "action": "disable", "filter": { "status": "EXPIRED", "q": "ali" } }
```
Select with **`ids`** (1-500) or with **`filter`** (the list's `status`, `service`, `planId`, `resellerId`, `q`, `online`, `expiringInDays`; at most 500
match, else 400): exactly one of them. Super admins add `tenantId`.

| `action` | extra fields | who |
|---|---|---|
| `renew` | `periods` (default 1), `planId`, `payWith`, `allowDebt` | seller; needs `Idempotency-Key` |
| `disconnect` | | seller |
| `disable`, `enable`, `delete` | | admin |
| `changePlan` | `planId` | admin |
| `assignReseller` | `resellerId` (`null` = the provider) | admin |
| `setExpiry` | `expiresAt` | admin |
| `addBalance` | `amount`, `note` | seller; needs `Idempotency-Key` |
| `addDebt` | `amount`, `note` | admin; needs `Idempotency-Key` |
| `setAutoRenew` | `enabled` (true/false) | seller (their own) |
| `assignGroup` | `groupId` (`null` = no group) | seller (their own) |

A reseller using an admin action gets 403 for the whole request. Otherwise every subscriber is its own transaction, so one failure never undoes or blocks the others:
```json
{ "action": "renew", "requested": 3, "succeeded": 2, "failed": 1,
  "results": [ { "id": "…", "username": "ali", "ok": true },
               { "id": "…", "username": "omar", "ok": false, "code": "WALLET_INSUFFICIENT", "message": "Insufficient balance" },
               { "id": "…", "username": null, "ok": false, "code": "NOT_FOUND", "message": "Subscriber not found" } ] }
```
Results are in the order of `ids`. `code` is the same code the single endpoint would give (`SUBSCRIBER_DISABLED`, `SUBSCRIBER_ONLINE`, `WALLET_INSUFFICIENT`, …); another
tenant's or another reseller's subscriber is `NOT_FOUND`. **Retrying a renewal with the same `Idempotency-Key` is safe**: those already renewed are not charged again,
and the ones that failed are tried again.

## Groups

A provider's own labels for sets of subscribers (a neighbourhood, a tower, a school) to filter by and to act on in bulk. A subscriber is in at most one group.

| Endpoint | Who | |
|---|---|---|
| `GET /subscriber-groups` | seller | every group with `subscribers` (a reseller sees the count of their own customers) |
| `POST /subscriber-groups` `{ name, notes? }` | admin | 409 if the name is taken |
| `PATCH /subscriber-groups/:id` `{ name?, notes? }` | admin | |
| `DELETE /subscriber-groups/:id` | admin | its subscribers stay, with no group; returns `{ deleted, released }` |

Set `groupId` on `POST /subscribers`, `PATCH /subscribers/:id` (`null` removes it) or with the bulk action `assignGroup`. Subscribers carry `groupId` and `groupName`; the list filters with `?groupId=` or `?ungrouped=true`, and a bulk `filter` takes the same, so "renew everyone in North tower" is one call.

## Trash

`DELETE /subscribers/:id` (and the bulk `delete`) no longer removes anything: the subscriber becomes `TRASHED`, the login is closed at once, and it disappears from the list, search, summary counts and every other endpoint (404). It is still refused while online. The username stays reserved, so it cannot be taken while the subscriber can come back. The response is `{ deleted: true, inTrash: true }`. The summary has `inTrash`.

All of these are the admin's:

| Endpoint | |
|---|---|
| `GET /subscribers/trash?q=&limit=&cursor=` | `{ retentionDays: 30, items, nextCursor }`; each item has `trashedAt` and `purgeAt` |
| `POST /subscribers/trash/restore` `{ ids }` | back as it was: `DISABLED` if an admin had locked it, otherwise `ACTIVE` until its paid end, `EXPIRED` after it, `PENDING` if never paid |
| `POST /subscribers/trash/purge` `{ ids }` or `{ all: true }` | deleted for good: the login goes; the ledgers, transactions and accounting history stay |

Restore and purge answer like a bulk action (`succeeded`, `failed`, `results` with `NOT_FOUND` for an id not in the trash). Nothing in the trash is renewed, suspended or expired by the job-worker, and after 30 days the job-worker purges it by itself. The provider's "delete expired accounts" policy removes accounts outright, without the trash.

## Auto-renew

Set `autoRenew: true` on create or `PATCH /subscribers/:id` (a seller for their own customers, an admin for any), or in bulk with `setAutoRenew`. The list filters with `?autoRenew=true|false`.

When the paid period ends, the job-worker (every minute, before it would end the period) renews **one period of the plan the subscriber is on**, paid from their own balance:
- It **never takes the customer into debt**. If the balance is below the plan price nothing is charged, `autoRenewError` is `BALANCE_INSUFFICIENT`, and the account expires as usual. A top-up is enough: the next run renews it, even after it expired.
- A reseller's customer draws the reseller's wallet at cost (their discount applies), as a manual renewal does. If the wallet cannot cover it, `autoRenewError` is `WALLET_INSUFFICIENT` and it is retried after 30 minutes. Other values: `PLAN_INACTIVE` (the plan was retired; change it), `ERROR`.
- The new period starts now and ends at the provider's expiry hour (`/settings/subscribers`); usage counters reset, as in a renewal.
- It leaves a `SUBSCRIPTION` transaction (`createdBy: null`, no shift, `meta.auto: true`) and a `RENEWAL` ledger entry noted `auto-renew`. A disabled subscriber is not renewed.
- Switching `autoRenew` off or on clears `autoRenewError`. The subscriber carries `autoRenew` and `autoRenewError`.

## Provider policies: `/settings/subscribers`

What a provider chooses for **its own** subscribers. Tenant admins only (a super admin adds `?tenantId=`). All three are off by default.

`GET /settings/subscribers` → the current values; `PATCH /settings/subscribers` changes only what is sent (nested objects merge) and answers with the new values plus a `preview`:
```json
{ "expiryHour": 0,
  "stopDebtors": { "enabled": true, "afterDays": 3 },
  "deleteExpired": { "enabled": true, "afterMonths": 3 },
  "preview": { "wouldSuspend": 12, "wouldDelete": 40 } }
```

| Setting | Meaning |
|---|---|
| `expiryHour` (0-23 or `null`) | A paid period ends at this **Khartoum** hour instead of the exact minute it was bought. The end is **rounded up** to the next such hour, so a customer never loses time he paid for. Applies to renewals and first activations from now on; a manual `expiry` stays exact. |
| `stopDebtors` `{ enabled, afterDays 1-60 }` | A subscriber who has owed money (`debtSince`) for this long is **suspended**: locked, cut off if online, `status: DISABLED` with `disabledReason: "DEBT"`. A payment that brings the balance to zero or more lifts it by itself (`disabledReason: "ADMIN"` locks are never lifted by a payment). Enabling a suspended debtor by hand while the debt stands **restarts the grace period**. |
| `deleteExpired` `{ enabled, afterMonths 1-24 }` | An `EXPIRED` subscriber whose period ended more than this long ago is **deleted**, login included. **Irreversible.** Subscribers who owe money are kept. The ledgers and accounting history stay. Each run writes an audit row (`subscriber.purge-expired`) naming the first 50 usernames. |

`GET /settings/subscribers/preview` says how many subscribers the saved policies would act on right now. **Check it before switching a policy on:**
the job-worker (every minute) applies it to everyone already past the limit at the next run, up to 200 per tenant per run.

Not copied from other panels, on purpose: a per-tenant "devices per card" and "bind a card to its first device" already exist **per plan** (`simultaneousUse`, `macBind`),
and our logins are not tied to a particular router, so "allow login from any server" has nothing to switch.

## Notes for the router

The set-up script (`POST /nas`, `GET /nas/:id/provision`) points both the hotspot and PPP at RADIUS
(`/radius add service=hotspot,ppp` and `/ppp aaa set use-radius=yes accounting=yes`). A router set up before this needs those two lines
added by hand. A local `/ppp secret` still wins over RADIUS. The PPPoE server's profile and pool still belong to the operator:
`staticIp` is sent as `Framed-IP-Address`, and the plan's speed as `Mikrotik-Rate-Limit`.
Sessions of subscribers appear in `GET /sessions` (the `voucher` field holds the username) with their plan.

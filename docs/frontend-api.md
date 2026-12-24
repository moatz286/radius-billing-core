# API reference for the frontends (admin dashboard and POS)

Base URL: the API (`https://radius-api-staging-….run.app` on staging). JSON in and out, except where a CSV or an
image is named. Money is a **string** with two decimals (`"1500.00"`). Times are ISO 8601 in UTC, except the CSV
export, which is Khartoum time. A "Khartoum day" parameter is `YYYY-MM-DD` and means that calendar day in Khartoum.

Send `Authorization: Bearer <accessToken>` on everything except the public portal and payment endpoints.
A sale or adjustment needs an `Idempotency-Key` header (8-100 characters of letters, digits and `. _ : -`): a retry
with the same key and the same body returns the original result instead of doing it twice.

**Machine-readable spec.** `GET /docs-json` is the OpenAPI 3 document (routes, query parameters and request
bodies, generated from the Zod schemas) and `/docs` is an interactive page. Use it to generate a typed client
(for example `npx openapi-typescript <base>/docs-json -o api.d.ts`). Response bodies are not described in it:
those are in this guide and the other files in `docs/`.

Customer reminders (settings, gateway test and the send log) are in `docs/reminders.md`. Expenses and the financial report, card history and deletion, the activity log, temporary extensions, the hotspot login page, the public store and widget, the web POS catalog, and device and VPN monitoring with remote Winbox are in `docs/operations.md`. Support tickets and the FAQ are in `docs/support.md`.

## Errors

Every error is `{ "statusCode": 409, "error": "Conflict", "message": "…English text…", "code": "SOME_CODE" }`.
**Switch on `code`, never on `message`.** Validation errors (400) have no `code`; they name the bad field in `message`.

| code | status | when | extra fields |
|---|---|---|---|
| `WALLET_INSUFFICIENT` | 402 | the sale would take the reseller past their credit limit | `available` (money) |
| `IDEMPOTENCY_KEY_REUSED` | 409 | the same `Idempotency-Key` was used for a different sale or adjustment | |
| `TENDER_TOO_LOW` | 400 | cash received is less than the price | `retailTotal`, `received` |
| `SALE_ALREADY_REFUNDED` | 409 | refunding a sale that was already refunded | |
| `REFUND_VOUCHERS_IN_USE` | 409 | refunding a sale whose vouchers were already used | |
| `STAFF_ROLE_IN_USE` | 409 | deleting a staff role that users still have | |
| `CHARGE_ALREADY_REFUNDED` | 409 | refunding a renewal or add-on that was already refunded | |
| `REFUND_NOT_LATEST` | 409 | refunding a renewal that a later one or a hand edit of the end date has replaced | |
| `CHARGE_NOT_REFUNDABLE` | 409 | refunding a charge that has no record of what it changed | |
| `RECEIPT_ALREADY_PENDING` | 409 | a receipt is already waiting for review on this payment | |
| `RECEIPT_TOO_MANY` | 409 | five receipts were already uploaded for this payment | |
| `RECEIPT_DUPLICATE_TRX` | 409 | this Trx. ID or this image already backs another payment | |
| `PAYMENT_ALREADY_COMPLETE` | 409 | uploading to a payment that is already paid | |
| `PAYMENT_NOT_OPEN` | 409 | the payment changed state while the receipt was uploading | |
| `PAYMENT_EXPIRED` | 410 | the payment's time ran out | |
| `SESSION_ALREADY_QUEUED` | 409 | a disconnect for this session is already waiting (or its device is not registered) | |
| `SHIFT_ALREADY_OPEN` | 409 | opening a shift while one is open | `shiftId` of the open one |
| `SHIFT_CLOSED` | 409 | closing a shift that is already closed | |
| `NO_OPEN_SHIFT` | 404 | `GET /pos/shifts/current` with no open shift | |
| `DEVICE_HAS_OPEN_SESSIONS` | 409 | deleting a device that customers are online through | `openSessions` |
| `SUBSCRIBER_USERNAME_TAKEN` | 409 | the username is used by a subscriber or a voucher | |
| `SUBSCRIBER_DISABLED` | 409 | renewing a disabled subscriber | |
| `SUBSCRIBER_ONLINE` | 409 | deleting a subscriber who is online | |
| `SUBSCRIBER_NOT_ACTIVE` | 409 | buying an add-on for a subscriber who is not active | |
| `SUBSCRIBER_BALANCE_INSUFFICIENT` | 402 | renewing from a balance that does not cover it (without `allowDebt`) | `available`, `retailTotal` |
| `EXTENSION_ALREADY_ACTIVE` | 409 | granting an extension while the subscriber already has an open one | |
| `EXTENSION_NOT_ACTIVE` | 409 | cancelling an extension that is already over | |
| `REMOTE_ACCESS_NOT_CONFIGURED` | 409 | switching remote Winbox on when the server has no `WINBOX_PUBLIC_HOST` | |
| `REMOTE_ACCESS_NO_PORT` | 409 | every remote access port is taken | |
| `DEVICE_INACTIVE` | 409 | switching remote access on for a device that is switched off | |
| `VOUCHER_NOT_REISSUABLE` | 409 | the card was used, never sold, refunded or deleted, so it cannot be replaced | |
| `APP_NOT_ENABLED` | 403 | the provider has not switched the customer app on | |
| `APP_PERMISSION_DENIED` | 403 | the provider has not allowed this in the customer app | `permission` |
| `APP_ACCOUNT_LOCKED` | 429 | five wrong passwords in a row; try again in 15 minutes | |

New codes may be added; existing ones are not renamed.

## Auth

`POST /auth/login` `{ "email", "password" }` →
```json
{ "accessToken": "eyJ…", "tokenType": "Bearer", "expiresIn": 43200, "expiresAt": "2026-11-28T06:00:00.000Z",
  "user": { "id": "…", "role": "TENANT_ADMIN", "tenantId": "…", "resellerId": null, "email": "a@b.c", "locale": "ar", "permissions": null } }
```
`expiresIn` is **seconds** from now (OAuth's `expires_in`). There is no refresh token: sign in again when it expires.
Roles are read from the database on every request, never from the token.

`POST /auth/logout` (any signed-in user) → `{ "revoked": true }`. The token sent stops working at once (401 from then
on). Other tokens of the same user, such as another browser, keep working. Call it on "Sign out", then drop the token.

## Staff roles (`/staff-roles`)

An administrator (`role: TENANT_ADMIN`) normally can do everything for their provider. For staff who should not, give them a **staff role**: a list of permissions. A staff member with a role can do **only** what it names on top of what every signed-in user can already do (sell, renew, create subscribers, the POS); everything else that is administrator-only answers 403. **Managing users and roles is never part of a role**: only an administrator without a role hands out access, so nobody can give themselves more.

- `GET /auth/me` and the sign-in reply carry `user.permissions`: `null` for an administrator without a role (everything, and the only kind that manages users and roles) and for everyone who is not an administrator, or the list for one with a role. Hide what is not on the list.
- `GET /staff-roles/permissions` → `[{ key, description }]`, everything a role can hold: `subscribers.adjust`, `subscribers.suspend`, `subscribers.delete`, `subscribers.refund`, `subscribers.import`, `subscribers.setup`, `plans.manage`, `devices.manage`, `resellers.manage`, `wallet.adjust`, `sales.refund`, `vouchers.manage`, `cards.manage`, `payments.review`, `payments.settings`, `sessions.disconnect`, `reports.view`.
- `GET /staff-roles`, `POST /staff-roles { name, description?, permissions[] }`, `PATCH /staff-roles/:id`, `DELETE /staff-roles/:id` (only for an administrator without a role). A role lists its `users`; one still in use cannot be deleted (409 `STAFF_ROLE_IN_USE`). An unknown permission is 400; duplicates are dropped.
- Give a role with `POST /users { …, staffRoleId }` or `PATCH /users/:id { staffRoleId }` (`null` takes it away: everything again). Only for an administrator of a provider, only a role of the same provider, and not for yourself. `users` rows carry `staffRoleId`.
- Roles are read on **every request**: editing a role, or taking it away, applies to the next call, with no need to sign in again.
- Some actions inside routes that every user reaches need a permission too: changing a subscriber's plan or reseller (`subscribers.adjust`) and bulk disable/enable (`subscribers.suspend`), delete (`subscribers.delete`), change plan, reseller, end date or debt (`subscribers.adjust`).

## Point of sale

### `POST /pos/sales`
Reseller: sells from the wallet. Tenant admin (and super admin, for the plan's tenant): sells **directly**, with no
wallet and no debit; the ledger row has no reseller and records the retail price as revenue.

```json
{ "planId": "…", "quantity": 2, "layout": "T80", "tender": { "method": "CASH", "received": "3000" } }
```
`layout` (`A4`, `T58`, `T80`; default `T80`) and `tender` are optional. `received` must be at least the price
(`price x quantity`, before any reseller discount), else 400 `TENDER_TOO_LOW`. → 201:
```json
{ "transactionId": "…", "batchId": "…", "total": "1800.00", "retailTotal": "2000.00",
  "tender": { "method": "CASH", "received": "3000.00", "change": "1000.00" },
  "balance": "98200.00", "layout": "T80", "shiftId": "…",
  "plan": { "id": "…", "code": "WEEK", "name": "Weekly", "price": "1000.00" },
  "codes": ["ABCD2345", "EFGH6789"] }
```
- `total` is what left the wallet (`"0.00"` and `balance: null` for an admin's direct sale).
- `retailTotal` is price x quantity. `tender` is `null` when none was given.
- `shiftId` is the user's open shift, or `null`.
- `codes` are sorted. A retry with the same key **and the same body** returns the same sale with `"replayed": true`;
  the same key with a different plan, quantity or tender is 409 `IDEMPOTENCY_KEY_REUSED`.

### `POST /sales/:transactionId/refund` (tenant admin)
Works for wallet sales (credits the wallet) and direct sales (nothing to credit; `balanceAfter` is `null`).
Counts against the shift that made the sale. → the REFUND transaction (below).

### `GET /transactions`
Query: `limit`, `cursor`, `type`, `resellerId`, `tenantId` (super admin), and **`userId`**: only the rows that user made.
A tenant admin may use any user of the tenant; a reseller may use only their own id (anything else is 403) and always
sees only their own reseller's rows. → `{ "items": [Transaction], "nextCursor": "…" | null }`
```json
{ "id": "…", "type": "VOUCHER_SALE", "status": "SUCCEEDED", "amount": "-1800.00", "balanceAfter": "98200.00",
  "resellerId": "…", "batchId": "…", "createdBy": "<user id>", "shiftId": "…", "createdAt": "…",
  "meta": { "planId": "…", "planCode": "WEEK", "quantity": 2, "unitPrice": "1000.00", "discountPct": "10.00",
            "retailTotal": "2000.00", "walletCost": "1800.00", "direct": false,
            "tender": { "method": "CASH", "received": "3000.00", "change": "1000.00" } } }
```
`createdBy` is set on sales, adjustments, refunds and top-ups; it is `null` on older rows and on online sales.
A reseller's `amount` is the wallet debit; an admin's direct sale carries the retail price.
A REFUND's `meta` has `refundOf` and `retailRefunded`.

## Shifts (seller policy; tenant users only)

A user has at most one open shift. Sales made while it is open link to it. All money is a string.

- `POST /pos/shifts/open` `{ "openingFloat": "500", "notes": "…" }` (both optional; float defaults to `"0"`) → 201 a Shift.
  A second open is 409 `SHIFT_ALREADY_OPEN`.
- `POST /pos/shifts/:id/close` `{ "countedCash": "2950", "notes": "…" }` → 201 the closed Shift.
  The owner or a tenant admin may close it. Closing twice is 409 `SHIFT_CLOSED`.
- `GET /pos/shifts/current` → the user's open Shift, or 404 `NO_OPEN_SHIFT`.
- `GET /pos/shifts/:id` → a Shift (your own; an admin may read any in the tenant).
- `GET /pos/shifts?status=OPEN|CLOSED&userId=&from=&to=&limit=&cursor=` → `{ items: [Shift], nextCursor }`, newest first.
  `from`/`to` are Khartoum days by when the shift opened. A cashier sees only their own (another `userId` is 403);
  an admin sees the tenant's; a super admin must pass `tenantId`.

```json
{ "id": "…", "status": "CLOSED", "openedAt": "…", "closedAt": "…", "notes": null,
  "cashier": { "id": "…", "email": "kiosk@x.test", "resellerName": "Kiosk One" },
  "openingFloat": "1000.00",
  "totals": { "salesCount": 1, "subscriptionCount": 0, "vouchersSold": 2, "retailTotal": "2000.00", "walletCost": "1800.00",
              "refundCount": 0, "refunds": "0.00", "topUps": "0.00", "cashTotal": "2000.00", "cashRefunds": "0.00" },
  "expectedCash": "3000.00", "countedCash": "2950.00", "variance": "-50.00" }
```
- `retailTotal` is what customers were charged for voucher sales **and subscription renewals and add-ons**; `walletCost` what they cost the wallet (`"0.00"` for an admin).
  `salesCount` counts voucher sales, `subscriptionCount` renewals and add-ons, `vouchersSold` the vouchers. `topUps` is cash paid into subscribers' balances during the shift, and `cashTotal` includes it.
- `refunds` is the retail value refunded for sales of this shift; `cashTotal` is cash taken (handed over less change)
  and `cashRefunds` the part of the refunds that were cash sales.
- `expectedCash` = `openingFloat + cashTotal - cashRefunds`. While open it is live; at close it is **frozen**. A refund
  made after closing shows in `totals` but does not change `expectedCash`, `countedCash` or `variance`.
- `variance` = `countedCash - expectedCash` (`null` until closed): negative means the till is short.

## Vouchers

`GET /vouchers` (`status`, `planId`, `batchId`, `resellerId`, `q` = code prefix, `view` = `used`, `sold`, `expired` or `deleted`,
`dateBy` = `created` (default), `sold` or `used`, `from` and `to` = Khartoum days, both included, `limit`, `cursor`) items carry the
names, so no second lookup is needed:
```json
{ "id": "…", "code": "ABCD2345", "status": "UNUSED", "planId": "…", "planCode": "WEEK", "planName": "Weekly",
  "batchId": "…", "resellerId": "…", "resellerName": "Kiosk One", "soldAt": null, "activatedAt": null,
  "expiresAt": null, "createdAt": "…",
  "traffic": { "sessions": 0, "seconds": 0, "inputOctets": 0, "outputOctets": 0, "leftOctets": 2147483648 } }
```
`traffic` (list only) includes sessions still open; `inputOctets` is what the customer sent; `leftOctets` is null when the plan has no data limit.
`resellerName` is `null` for stock with no reseller. The same fields are on `GET /vouchers/:code` and the disable/enable replies.

`GET /vouchers/summary` (the list's filters except `status`, `view` and paging) answers `{ total, used, notUsed, sold, byStatus, earned }`; `used`
counts every card a customer has logged in with, whatever its state now. Deleted cards are left out. `earned` is
`{ total, recorded: { cards, amount }, unrecorded: { cards, amount } }`: `recorded` is what was really paid for cards sold through the platform (a
reseller's card at what their wallet was charged); `unrecorded` is used cards with no sale on record (printed stock handed out by hand), at their plan's
price today, so it is an estimate. Refunded cards earn nothing. `earned` is null for a reseller.

`POST /vouchers/:code/reissue` (`vouchers.manage`) replaces a **sold card that was never used** with a new one: same plan, batch, reseller, sale time
and added gigabytes. The old card stops working in the same transaction, no sale is recorded and nothing is charged. Answers the new card
plus `replaces` and `replayed`; asking again returns the same new card. 409 `VOUCHER_NOT_REISSUABLE` for a card that was used, never sold,
refunded or deleted. A retried sale, a refund and the online payment page all follow the card to its replacement.

`GET /vouchers/export` (tenant admin; 10 a minute per user): the same filters (no paging) → `text/csv; charset=utf-8`,
`Content-Disposition: attachment; filename="vouchers-2026-11-27.csv"`. Starts with a UTF-8 byte order mark; header
`Code,Status,Plan code,Plan,Reseller,Batch,Sold at,Activated at,Expires at,Created at,Sessions,Online seconds,Downloaded bytes,Uploaded bytes,Data left bytes`; dates `2026-11-27 14:05:09` in
Khartoum time; text that a spreadsheet could run as a formula is prefixed with `'`. Fetch it with the bearer header
and save the response body as a file (a plain link cannot send the header).

## Payment receipts (tenant admin)

`GET /payments/receipts` — query: `decision` = `PENDING` (default) | `APPROVED` | `REJECTED` | `ALL`, `from`/`to`
(Khartoum days, by upload time), `trxId` (11 digits; Arabic-Indic digits accepted), `limit`, `cursor`, `tenantId`
(super admin). Waiting receipts are oldest first (the queue); every other view is newest first. Items:
```json
{ "id": "…", "claimedTrxId": "20000000001", "decision": "APPROVED", "rejectReason": null,
  "checks": [{ "code": "amount_exact", "result": "pass", "detail": "…" }], "parsed": { },
  "uploadedAt": "…", "reviewedAt": "…", "reviewedBy": "<user id>",
  "imageUrl": "/payments/receipts/<id>/image",
  "plan": { "id": "…", "code": "WEEK", "name": "Weekly" }, "customerMac": "AA:BB:CC:DD:EE:01",
  "reference": { "id": "…", "code": "K7M2QX", "kind": "ONLINE_SALE", "amount": "1500.00", "status": "PAID", "expiresAt": "…" } }
```
`plan` and `customerMac` are `null` for top-ups and for purchases made without a hotspot hand-over.
`reviewedBy` is a user id, or `"system"` for an automatic settlement.

## Reseller top-up (what the POS needs)

1. `POST /wallet/topups` (a reseller) `{ "amount": "2500.50" }` → 201
```json
{ "id": "<payment id>", "code": "K7M2QX", "amount": "2500.50", "kind": "TOPUP", "status": "OPEN",
  "expiresAt": "2026-11-27T15:00:00.000Z", "payTo": { "account": "1000 2000 3000 0001", "title": "Shop Internet" } }
```
   The reseller pays `amount` exactly to `payTo.account` through Bankak and keeps the 11-digit Trx. ID.
   409 if the provider has not set a receiving account yet; 400 for a non-positive amount or a non-reseller.
2. `POST /payments/:id/receipt?trxId=<11 digits>`: the body is the screenshot itself (`Content-Type: image/jpeg`,
   `image/png` or `image/webp`, at most 5 MB). No sign-in needed: the payment id is the secret. → `{ "receiptId", "status": "PAID" | "AWAITING_REVIEW" }`.
   Errors: `RECEIPT_ALREADY_PENDING`, `RECEIPT_TOO_MANY`, `RECEIPT_DUPLICATE_TRX`, `PAYMENT_EXPIRED`, `PAYMENT_ALREADY_COMPLETE`.
3. Poll `GET /payments/:id/status` (public; every 5 s while waiting) →
   `{ "id", "code", "amount", "kind": "TOPUP", "status", "expiresAt", "rejectReason"? }` where `status` is `OPEN`,
   `AWAITING_REVIEW`, `PAID`, `EXPIRED` or `CANCELLED`. `rejectReason` appears after a rejection, and the payment returns to `OPEN` so the
   reseller can upload again until it expires. When `PAID`, read the new balance from `GET /wallet`.

## Devices

See `devices.md`: `GET /nas` (with `status` and `q`), `GET /nas/summary`, `POST /nas`, `PATCH /nas/:id`, `DELETE /nas/:id`, `POST /nas/:id/rotate-secret`, health and the router set-up script.

## Subscribers

See `subscribers.md`: customers with a standing PPPoE or hotspot login, renewed with `POST /subscribers/:id/renew`, with a balance and debt, bulk actions and the provider's policies (`/settings/subscribers`).

## Platform packages

What providers sign up to. `GET /platform/tiers` (public): the ones on offer, cheapest first:
`{ code, nameAr, nameEn, subscribers, servers, cards, giftSubscribers, giftCards, price, isActive }`. The platform owner reads all of them at
`GET /platform/tiers/all` and creates or replaces one with `PUT /platform/tiers/:code` (the fields above without `code`; `price` is a number).
`isActive: false` stops offering it. A change reaches new sign-ups and later changes of package only: what a provider pays is stored on the
provider (`PUT /tenants/:id/billing`).

## Login attempts

`GET /logs/logins` (any signed-in user; a reseller sees only their own customers): every attempt FreeRADIUS answered, newest first.
Query: `username` (a voucher code in any case, or a subscriber's name), `result` = `accepted` | `rejected`, `from`/`to` (Khartoum days), `limit`, `cursor`, `tenantId` (super admin).
```json
{ "items": [ { "id": "812", "username": "ali.home", "accepted": false, "at": "…", "mac": "AA:BB:CC:00:00:01", "device": "pppoe-in1", "reason": "expired",
               "account": { "kind": "SUBSCRIBER", "status": "EXPIRED", "planCode": "HOME" } } ], "nextCursor": "790" }
```
`account` is what the name belongs to **now** (`VOUCHER` or `SUBSCRIBER`, its status, its plan), which usually explains a rejection; `null` for a name that belongs to nobody.
`reason` is the likeliest cause of a rejection, worked out from what the account is now (`null` when accepted): `unknown_account`, `replaced`,
`deleted`, `disabled`, `expired`, `depleted`, `refunded`, `other_device`, or `check_password` (the account is fine: a wrong password, or more
devices than the plan allows).
- The attempted password is **not stored and never returned**. (FreeRADIUS used to log it in clear text; it no longer does, and existing rows were cleared.)
- An attempt for a name that belongs to no one cannot be tied to a provider, so a tenant does not see those: only a super admin does.

## Plans: burst

A plan (`POST /plans`, `PATCH /plans/:id`, and every plan returned) has an optional MikroTik **burst**: the connection may go faster than the plan speed for a short time.
```json
"burst": { "downKbps": 4096, "upKbps": 1024, "thresholdDownKbps": 1500, "thresholdUpKbps": 400, "timeSeconds": 10 }
```
`null` means no burst. All five values are required together; the burst speed may not be lower than the plan speed (400), and a threshold may not be higher than its burst speed (400).
`PATCH` with `"burst": null` removes it. Changing a burst, like changing a speed, updates sessions already online.

## Plans: fair use and speed windows

Two more optional rules on a plan (`POST /plans`, `PATCH /plans/:id`, and every plan returned). Both change speed **without disconnecting anyone**: sessions already online are told the new speed (a limit change to the router), and new logins get it from FreeRADIUS.

**Fair use** slows a subscriber after they have used a set amount of data in the period, instead of cutting them off:
```json
"fairUse": { "afterMiB": 51200, "downKbps": 1024, "upKbps": 256 }
```
`null` means no rule. Usage is the finished sessions plus what the open ones have used so far. Within about a minute of reaching `afterMiB` the subscriber moves to the plan's slower speed (the plan's other limits, such as a data cap, still apply); a renewal, or extra quota granted with `POST /subscribers/:id/quota`, that brings the usage back under the line returns them to full speed. The subscriber's detail has `throttled: true` while they are slowed. The slower speed cannot be higher than the plan's (400), and `afterMiB` must be below the plan's data cap if it has one (400). Removing or editing the rule applies to people already slowed. For **subscribers** only; vouchers are not slowed.

**Speed windows** give the plan another speed at certain times of the day (Khartoum time), such as a night boost:
```json
"speedWindows": [ { "from": "00:00", "to": "06:00", "downKbps": 8192, "upKbps": 2048 } ]
```
`[]` means none. At most four, `HH:MM` (24 hours), never overlapping (touching is fine); `to` earlier than `from` runs past midnight (`22:00` to `02:00`). A window's speed replaces the plan's speed, burst included, while it lasts, for subscribers **and** vouchers on the plan; people slowed by fair use keep their slower speed. The speed changes within a minute of a window starting or ending.

## Distributor revenue (`/reports/distributors`)

For a period (`from`, `to`: Khartoum days, default the last 30; at most 366 days), what each distributor (reseller) sold and what it cost them. A sale has two prices: **retail** (what the customer pays) and **cost** (what the distributor's wallet was charged after their discount). The difference is the distributor's **margin**. Voucher sales and subscription activations/renewals (including automatic ones) count; refunds give both prices back.

- `GET /reports/distributors?from=&to=&resellerId=` → `{ from, to, items, totals }`. Every distributor of the provider has an item (zeros if idle): `sales`, `retailTotal`, `walletCost`, `refunds`, `refundedRetail`, `refundedCost`, **`netRetail`**, **`netCost`**, **`margin`** (net of refunds), `topUps`, `adjustments` (the period's wallet credits), `balance` and `creditLimit` (now), `discountPct`. A reseller gets only their own item.
- `GET /reports/distributors/:id/log?from=&to=&type=&limit=&cursor=` → the ledger, newest first, `{ items, nextCursor }`. `type` is `VOUCHER_SALE`, `SUBSCRIPTION`, `REFUND`, `TOPUP` or `ADJUSTMENT`. Each line: `amount` (the wallet's movement), `retail` and `margin` (null for money that is not a sale; negative on a refund), `balanceAfter`, `planCode`, `quantity`, `subscriber`, `batchId`, `refundOf`, `auto`, `note`, `createdBy`. The margins of the lines add up to the summary's. A reseller reaches only their own log (404 for another's).

Sales an admin makes directly (no wallet involved) are not a distributor's and are in `/reports/sales`.

## Card print designs (`/card-designs`)

A **design** says how voucher cards look when printed. It is data, and the server turns a batch into a **printable page** (HTML and CSS sized in millimetres) that the browser prints or saves as a PDF; there is no PDF to download.

| Endpoint | Who | |
|---|---|---|
| `POST /card-designs` `{ name, layout?, config?, isDefault? }` | admin | 409 if the name is taken |
| `GET /card-designs`, `GET /card-designs/:id` | seller | the default first |
| `PATCH /card-designs/:id` `{ name?, layout?, config?, isDefault? }` | admin | `config` replaces the whole config |
| `DELETE /card-designs/:id` | admin | |
| `GET /card-designs/:id/preview` | seller | `text/html`: sample cards |
| `GET /batches/:id/print?designId=` | seller | `text/html`: the batch's cards. An admin prints any batch of the provider; a reseller only their own (404 otherwise) |

`layout` is `A4` (a sheet of cards, `config.columns` across) or `T58` / `T80` (a thermal roll, one card a row, the width of the roll). With no `designId` the provider's default design is used (setting `isDefault` clears the previous one), else a plain design on the batch's own layout.

`config` (every field optional, these are the defaults): `columns: 3`, `cardWidthMm: 62`, `cardHeightMm: 38`, `gapMm: 3`, `backgroundColor: "#ffffff"`, `textColor: "#111111"`, `accentColor: "#0b5ed7"`, `title: ""` (the provider's name), `footer: ""`, `logoUrl` (an `https` address), `fields: ["planName","price","validity"]` (any of `planName`, `price`, `validity`, `data`, `speed`, `uptime`, in the order printed), `codeLabel: "Code"`, `currency: ""`, `codeFontPt: 16`, `border: true`, `radiusMm: 2`. Colours are `#rrggbb`. Open the page in a tab or an iframe and call `print()`. The page carries a CSP that allows no script and only `https` images.

## Sales outlets (`/outlets`)

An **outlet** is a shop or point that cards are handed to for selling. It belongs to the provider (`resellerId: null`) or to one distributor. A reseller manages and sees only their own outlets; an admin sees all of the provider's and may name `resellerId` when creating one.

| Endpoint | |
|---|---|
| `POST /outlets` `{ name, phone?, address?, notes?, resellerId? }` | 409 if the name is taken |
| `GET /outlets?q=&active=&resellerId=` | each with `stats` |
| `GET /outlets/:id` | the same, with `batches`: each batch handed to it, with `planCode`, `quantity`, `used`, `unused` |
| `PATCH /outlets/:id` `{ name?, phone?, address?, notes?, isActive? }` | |
| `DELETE /outlets/:id` | the batches stay, with no outlet: `{ deleted, releasedBatches }` |
| `PATCH /batches/:id/outlet` `{ outletId }` | hand an existing batch to an outlet, or take it back with `null` |

A sale (`POST /pos/sales`) and an admin's `POST /voucher-batches` take `outletId`. The outlet must be active and have the same owner as the sale: a reseller names one of their own, an admin one of the provider's own (404 otherwise). The same `Idempotency-Key` with another `outletId` is `IDEMPOTENCY_KEY_REUSED`.

`stats`: `batches`; `cards` handed over (refunded ones left out); `unused` (not yet logged in); `used` (logged in at least once: active, expired or depleted); `handedValue` and `usedValue`, the cards at their plans' retail prices.

## Customer app (`/app`)

What a subscriber does for themselves, from a phone app or a web page. It is **a separate door from the staff's**: a customer signs in with their own RADIUS login, gets their own kind of token, and that token opens only `/app`. A staff token does not open `/app`, and a customer token does not open anything else (401).

The provider chooses what customers may do, in `GET`/`PATCH /settings/customer-app` (admin): `enabled` (the master switch, **off by default**), `viewUsage`, `viewLedger`, `renew`, `buyAddOns`, `changePassword` (the defaults are `true, true, false, false, true`). Each request is checked against the provider's current settings, so switching one off takes effect at once; a refused one is 403 `APP_PERMISSION_DENIED` with the `permission` name, and while `enabled` is off everything is 403 `APP_NOT_ENABLED`.

| Endpoint | Needs | |
|---|---|---|
| `POST /app/login` `{ username, password }` | | `{ accessToken, tokenType: "Bearer", expiresIn, expiresAt }`. A wrong password and an unknown name are the same 401. Five wrong passwords lock that username for 15 minutes (429 `APP_ACCOUNT_LOCKED`; counted per API server process). A suspended account is 409 `SUBSCRIBER_DISABLED`; a deleted one is 401. 10 a minute per address. |
| `GET /app/me` | | their name, status, `plan`, `expiresAt`, `daysLeft`, `balance` (negative when they owe), `autoRenew`, `permissions`; and with `viewUsage`: `online`, `usage`, `quota`. Never the provider's notes, the reseller, the static IP or the bound MAC. |
| `GET /app/ledger?limit=&cursor=` | `viewLedger` | their balance movements: `kind`, `amount`, `balanceAfter`, `createdAt` |
| `POST /app/renew` `{ periods? }` (1-12) | `renew`, `Idempotency-Key` | one or more periods of their own plan, paid from their balance. **Never into debt:** 402 `SUBSCRIBER_BALANCE_INSUFFICIENT`. A reseller's customer draws the reseller's wallet at cost, as a renewal made at the counter does. Repeating a key does not charge twice (`replayed: true`). |
| `GET /app/addons`, `POST /app/addons` `{ addOnId }` | `buyAddOns` (`Idempotency-Key` to buy) | extra data or time, paid from the balance, never into debt |
| `POST /app/password` `{ currentPassword, newPassword }` | `changePassword` | needs the current one. It ends **every** session, this one too: sign in again. 10 a minute. |

Tokens last 12 hours, with no refresh. A token also stops working when the account is suspended or deleted, the app is switched off, or the password changes. Customers top up through the provider (cash or transfer at a counter), not through the app.

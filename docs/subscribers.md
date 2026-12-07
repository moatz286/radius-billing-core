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
| `GET /subscribers` | list: `status`, `service`, `planId`, `resellerId`, `q` (username, name or phone), `online=true\|false`, `expiringInDays`, `limit`, `cursor` |
| `GET /subscribers/summary` | `{ total, pending, active, expired, disabled, online, expiringIn3Days }` |
| `GET /subscribers/:id` | one subscriber with `recentSessions` (10) and `renewals` (10) |
| `PATCH /subscribers/:id` | `fullName`, `phone`, `address`, `notes`, `staticIp`, `boundMac` (null clears), `planId` (admin; free; sessions are ended so the new limits apply) |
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
  There is no refund for a renewal yet.

## Notes for the router

The set-up script (`POST /nas`, `GET /nas/:id/provision`) points both the hotspot and PPP at RADIUS
(`/radius add service=hotspot,ppp` and `/ppp aaa set use-radius=yes accounting=yes`). A router set up before this needs those two lines
added by hand. A local `/ppp secret` still wins over RADIUS. The PPPoE server's profile and pool still belong to the operator:
`staticIp` is sent as `Framed-IP-Address`, and the plan's speed as `Mikrotik-Rate-Limit`.
Sessions of subscribers appear in `GET /sessions` (the `voucher` field holds the username) with their plan.

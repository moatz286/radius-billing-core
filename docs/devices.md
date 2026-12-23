# Network devices

How a router (MikroTik/RouterOS) and the platform talk to each other.

```
router ──RADIUS auth/acct (UDP 1812/1813)──► FreeRADIUS ──► database
router ◄──Disconnect / CoA (UDP 3799)──────── net-worker ◄── database (the command outbox)
```

Both directions run over the device's WireGuard tunnel. The device's **tunnel address** is its identity
everywhere: it is the `nas` table's `nasname`, the address FreeRADIUS matches clients by, and the address
the net-worker sends to.

## The device endpoints (final)

All need a tenant admin (a super admin names `tenantId`). A device is **never** returned with its RADIUS secret or its
router password, except the one-time `radiusSecret` below.

**`POST /nas`** (201)
```json
{ "shortname": "Branch router", "tunnelIp": "10.200.1.2", "wgPublicKey": "<44 base64 chars>",
  "description": "Omdurman", "apiUser": "billing", "apiPassword": "router-password", "apiPort": 8729 }
```
Only `shortname` is required. Left out, the server picks the tunnel address, makes the WireGuard key, and makes a read-only API login
(`kartnet-api`, random password) that the script creates. `apiPassword` needs `apiUser`; `apiPort` defaults to 8729. `apiUser` may not be
`admin` (400). Many routers can be added at once: each gets its own address. 409 if the tunnel address or the WireGuard key is already registered. Response: the device (below)
plus **`radiusSecret`** (shown only now), **`routerosScript`** (the set-up script with that secret in it),
`missingSettings` (server settings the script still shows as `<placeholders>`) and a `note`.

**The device** (also from `GET /nas`, `GET /nas/:id` and `PATCH`):
```json
{ "id": 7, "tenantId": "…", "shortname": "Branch router", "tunnelIp": "10.200.1.2", "wgPublicKey": "…",
  "description": "Omdurman", "apiUser": "billing", "hasApiPassword": true, "apiPort": 8729, "isActive": true,
  "lastSeenAt": null,
  "health": { "status": "unknown", "reason": "no_data" }, "lastAccountingAt": null, "openSessions": 0, "failedCommands": 0,
  "probe": { "at": null, "ok": null, "error": null, "version": null, "board": null, "uptimeSeconds": null, "cpuLoad": null } }
```
`health.status` is `online`, `degraded`, `offline`, `unknown` or `disabled` (see Health below); `health.reason` is a code to translate.

**`PATCH /nas/:id`** (200, the device above). Any of `shortname`, `description` (nullable), `apiUser` (nullable),
`apiPassword` (nullable: `null` removes it), `apiPort`, `wgPublicKey`, `isActive`. At least one. **`tunnelIp` cannot be
changed** (it is the device's identity: add a new device instead). Switching `isActive` off removes its tunnel peer and
RADIUS client within about a minute.

**`GET /nas`** → an array of devices. Optional `status` (`online`, `degraded`, `offline`, `unknown`, `disabled`) and `q`
(matches name, tunnel address or description, ignoring case). `lastSeenAt` is the later of the last good probe and the
last accounting packet, so a router with no API login still has one.

**`GET /nas/summary`** → `{ "total": 12, "online": 8, "degraded": 1, "offline": 1, "unknown": 1, "disabled": 1, "openSessions": 143 }`,
for the header of the device screen.

**`DELETE /nas/:id`** → `{ "deleted": true }`. Refused with 409 `DEVICE_HAS_OPEN_SESSIONS` (and `openSessions`) while customers
are online through it. Its tunnel peer and RADIUS client go within about a minute. Use `isActive: false` to keep the record.

**`POST /nas/:id/rotate-secret`** (200)
```json
{ "id": 7, "radiusSecret": "<24 characters>", "routerosScript": "# …", "missingSettings": [] }
```
The old secret stops working when FreeRADIUS picks up the change (within about a minute). Put the new one on the router.
This is the only way to see a secret again: there is no endpoint that reads one.

**`GET /nas/:id/provision`** → `{ "routerosScript", "missingSettings" }`, the script with `<RADIUS shared secret>` in place of the secret.

## Groups and the map

A device can have a **group** (a label of the provider's own: a district, a site, a mast) and a **place** on the map. All of it is the admin's.

| Endpoint | |
|---|---|
| `GET /nas-groups` | every group with `devices`, the number in it |
| `POST /nas-groups` `{ name, notes? }` | 409 if the name is taken |
| `PATCH /nas-groups/:id` `{ name?, notes? }` | |
| `DELETE /nas-groups/:id` | its devices stay, with no group; returns `{ deleted, released }` |
| `GET /nas/map` | placed devices only (see below); takes the same filters as the list |

`POST /nas` and `PATCH /nas/:id` take `groupId` (`null` removes it), `latitude` and `longitude` (both, or both `null` to take it off the map; degrees, -90..90 and -180..180) and `address` (free text). The device carries `groupId`, `groupName`, `latitude`, `longitude` and `address`; the list filters with `?groupId=` and `?ungrouped=true`, as well as `status` and `q`.

`GET /nas/map` answers `{ devices: [ { id, shortname, latitude, longitude, address, groupId, groupName, isActive, health, openSessions } ], unplaced }`: what a marker needs (colour it by `health.status`, size or badge it by `openSessions`), and how many devices have no coordinates yet so the screen can nudge for them. `?status=offline&groupId=…` narrows the map like the list.

## Register a device

`POST /nas` with the device's tunnel address and WireGuard public key. The response shows the RADIUS
**shared secret once**: put it on the router. `POST /nas/:id/rotate-secret` replaces it.
FreeRADIUS reads devices when it starts or reloads (`SIGHUP`), so a new device works after a reload.

## Router settings (RouterOS)

```
/radius add service=hotspot,ppp address=<FreeRADIUS tunnel address> secret=<shared secret> src-address=<the device's tunnel address>
/radius incoming set accept=yes port=3799
/ip hotspot profile set [find] use-radius=yes radius-accounting=yes radius-interim-update=received
/ppp aaa set use-radius=yes accounting=yes interim-update=5m      # PPPoE subscribers
```

- `src-address` must be the tunnel address: FreeRADIUS records a session against the address its packets come from.
- `radius incoming accept=yes` is what lets the router obey a disconnect or a speed change.
- Interim updates should come from the plan (`Acct-Interim-Interval`, sent by FreeRADIUS), not be fixed on the router.

## The net-worker

Delivers commands queued in `SessionCommand`: disconnect a session (voucher expired, depleted, disabled, or an
admin's request) and change a live session's speed (a plan was edited). It needs:

- the database (`DATABASE_URL`), and
- a route to every device's tunnel address on UDP 3799.

That is the WireGuard hub, so run it there (or anywhere the tunnels terminate), not on Cloud Run:

```
docker build --build-arg APP=net-worker --target runner -t radius-net-worker .
docker run -e DATABASE_URL=... -e PORT=8080 radius-net-worker
```

| Setting | Default | |
|---|---|---|
| `NET_WORKER_POLL_MS` | 2000 | how often it looks for work |
| `NET_WORKER_MAX_ATTEMPTS` | 5 | tries before a command is marked FAILED (waits 30 s, 1 min, 2 min, ...) |
| `COA_TIMEOUT_MS` | 3000 | wait for a device's answer |
| `COA_PORT` | 3799 | the devices' incoming port |

`GET /health` and `GET /ready` (database) are for the host's monitoring. Run two for availability: each command is
claimed by one of them.

`GET /sessions/commands` shows what became of each command: `ACKED` (done), `GONE` (the device had no such session, already
over), `REJECTED` (the device refused: check `radius incoming`), `FAILED` (never answered: check the tunnel and the secret).

## Bring a router up (WireGuard + RADIUS)

`POST /nas` (and `POST /nas/:id/rotate-secret`) also return `routerosScript`: a RouterOS 7 script that creates the
tunnel interface, peers it with the hub, points RADIUS at FreeRADIUS, accepts disconnects, and (when an API login was
given) opens a **read-only** API that only the hub's address may use. `GET /nas/:id/provision` returns the same script
later, with `<RADIUS shared secret>` in place of the secret (it is shown once).

**The script never changes a router user it did not make.** The hub's login is read-only and limited to the hub's address, so an
existing user of the same name is updated only if it is already in the script's own group `billing-read`; otherwise the script prints a
warning and leaves it. (For a short time in December 2026 it did not check: a device saved with `apiUser: "admin"` had its admin's password
replaced, made read-only and closed to everyone but the hub. `POST /nas/:id/rotate-secret` now moves such a device to `kartnet-api`.) To get
back in, from any user still in the group `full`:
`/user set [find name=admin] group=full address="" password="<a new password>"`. With no such user left, the router must be reset.

The script can be pasted again: it replaces only what it made before (interface `wg-billing`, comments `billing` and
`billing hub`). The later copy keeps the router's key, RADIUS secret and API password, so it is also how to repair a router.
RouterOS makes no route from a WireGuard peer's `allowed-address`; the script adds the route to the hub itself. A router set up
before it did has a tunnel but no RADIUS and no probe: paste the script again.

### A router that already uses another RADIUS server

RouterOS asks the first enabled `/radius` entry for the service and tries the next **only when it gets no answer**. A rejection is
final. So while another system's server is above ours and answers, our cards fail with "invalid username or password"; with ours
first, the other system's cards fail. The script does not choose: it adds ours last and prints a warning. To move over, import the
old cards (`POST /voucher-batches/import`), then disable the other entries: `/radius disable [find address!=<the billing address>]`.

The script needs the hub's details from the API's environment. A missing one shows as a `<placeholder>`, and the response's
`missingSettings` names it:

| Setting | Meaning |
|---|---|
| `WG_HUB_PUBLIC_KEY` | the hub's WireGuard public key |
| `WG_HUB_ENDPOINT` | `host:port` the routers dial |
| `WG_HUB_TUNNEL_IP` | the hub's address inside the tunnel |
| `RADIUS_SERVER_TUNNEL_IP` | where FreeRADIUS listens in the tunnel (defaults to the hub) |

### WireGuard or SSTP

Routers dial the hub over WireGuard only. Compared with SSTP:

| | WireGuard (UDP 51820) | SSTP (TCP 443 or 4443) |
|---|---|---|
| Speed on a lossy link | good | poor: TCP inside TCP, one lost packet stalls everything in the tunnel |
| Cost on the hub | in the kernel, one interface for every router | a process and a TLS session per router |
| After an address change or outage | carries on with the next packet | must notice, reconnect and sign in |
| Network that blocks UDP | does not work | works: this is its one advantage |

The tunnel carries RADIUS, disconnects, probes and Winbox, not customers' traffic, so throughput hardly matters and recovery does. Keep
WireGuard. If routers are found on networks that block UDP (`tunnel_never` or `tunnel_down` on a router that has internet), try another UDP
port first; an SSTP server on the hub for those routers alone would be the next step. It is not built.

The hub's side: `GET /nas/wireguard/hub-peers` (platform operator) returns one `[Peer]` block per active router, to add to the
hub's WireGuard config. The hub is one machine for the whole platform, so by design this lists **every** provider's routers
(a public key and a tunnel address each; leaving a provider out would cut its routers off). `?tenantId=` narrows it to one of
the caller's own providers.

## Health

`GET /nas` and `GET /nas/:id` carry `health: { status, reason }` plus `lastAccountingAt`, `openSessions`, `failedCommands`
and the last `probe`:

| Status | When |
|---|---|
| `online` | the router answered a probe in the last 5 minutes, or sent accounting in the last 15 |
| `degraded` | online, but CPU is 90% or more, or disconnects to it ran out of tries in the last hour; or it refuses the stored API login |
| `offline` | the tunnel is down or the latest probe failed, **and** no accounting is arriving |
| `unknown` | nothing recent either way: no API login, or the net-worker is not probing. Never reported as offline |
| `disabled` | switched off |

`reason` is one of `probe_ok`, `accounting_recent`, `high_cpu`, `commands_failing`, `login_refused` (reachable, but the API user or password is
wrong; cards are not affected), `tunnel_never` (never connected), `tunnel_down` (no handshake for 15 minutes), `probe_failed` (the tunnel is
fine but the API does not answer), `stale`, `no_data`, `switched_off`.

### The probe

The net-worker logs in to each active router that has an API login (`apiUser` + password) and reads `/system/resource`,
every `PROBE_INTERVAL_MS` (default 60 s), and records version, board, uptime and CPU on the device. Only the net-worker can do
this: it is the one with a route to the tunnels. It needs `SECRET_ENCRYPTION_KEY` (the same one the API uses) to read the
stored passwords; without it nothing is probed and the log says why.

| Setting | Default | |
|---|---|---|
| `PROBE_INTERVAL_MS` | 60000 | time between passes |
| `PROBE_TIMEOUT_MS` | 5000 | per router, for connecting and for each answer |
| `PROBE_CONCURRENCY` | 10 | routers probed at once. A router whose tunnel the hub reports down is failed at once, so dead routers do not hold up the rest |
| `ROUTEROS_TLS` | true | use the API-SSL service (8729). `false` uses the plain API |

The connection does not verify the router's certificate: a router's own certificate is self-signed, and the connection runs
inside the WireGuard tunnel to a device already identified by its key. The probe user only needs the `read` and `api` policies.

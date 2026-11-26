# Network devices

How a router (MikroTik/RouterOS) and the platform talk to each other.

```
router ──RADIUS auth/acct (UDP 1812/1813)──► FreeRADIUS ──► database
router ◄──Disconnect / CoA (UDP 3799)──────── net-worker ◄── database (the command outbox)
```

Both directions run over the device's WireGuard tunnel. The device's **tunnel address** is its identity
everywhere: it is the `nas` table's `nasname`, the address FreeRADIUS matches clients by, and the address
the net-worker sends to.

## Register a device

`POST /nas` with the device's tunnel address and WireGuard public key. The response shows the RADIUS
**shared secret once**: put it on the router. `POST /nas/:id/rotate-secret` replaces it.
FreeRADIUS reads devices when it starts or reloads (`SIGHUP`), so a new device works after a reload.

## Router settings (RouterOS)

```
/radius add service=hotspot address=<FreeRADIUS tunnel address> secret=<shared secret> src-address=<the device's tunnel address>
/radius incoming set accept=yes port=3799
/ip hotspot profile set [find] use-radius=yes radius-accounting=yes radius-interim-update=received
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

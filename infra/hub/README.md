# The hub: FreeRADIUS, the net-worker and the WireGuard tunnels

One VM per environment (`radius-hub-staging`; production is added the same way). Routers dial its WireGuard port;
RADIUS and disconnects travel inside the tunnels. Defined in `infra/terraform/hub.tf`.

```
router ──WireGuard (UDP 51820)──► hub VM ── FreeRADIUS ──► Cloud SQL (private IP)
                                     └──── net-worker ──► Cloud SQL, and CoA back down the tunnel
```

## How it stays current

Nothing deploys *to* the VM. A systemd timer runs `reconcile.sh` every minute (fetched from instance metadata, so
`terraform apply` is how it changes). Each pass:

- reads the environment (`radius-hub-env-<env>`) and the WireGuard key (`radius-hub-wg-key-<env>`) from Secret Manager;
- keeps `wg0` up with one peer per **active router in the `nas` table**: add a router through the API and its tunnel
  appears within a minute (a malformed key or address is skipped, not written);
- pulls `radius-freeradius:<env>` and `radius-net-worker:<env>` (the deploy pushes these tags) and replaces a container
  only when its image or environment changed;
- restarts FreeRADIUS when a router is added, removed or its secret changes, because it reads routers only at start.

So a push to `development` is live on the staging hub about a minute after the build finishes.

## Setting up

1. `terraform apply` creates the VM, its address, firewall and secrets.
2. Read the hub's public key (it publishes it itself):
   `gcloud compute instances get-guest-attributes radius-hub-staging --zone me-central1-a --query-path radius/hub-public-key`
3. Set the GitHub environment variables `WG_HUB_PUBLIC_KEY`, `WG_HUB_ENDPOINT` (`terraform output hub`) and
   `WG_HUB_TUNNEL_IP`, so the API's router scripts are complete.

The hub's key lives in Secret Manager, so replacing the VM keeps its identity: routers need no change.

## Looking at it

Only WireGuard's UDP port is open to the internet; administration is over IAP, no public SSH:

```
gcloud compute ssh radius-hub-staging --zone me-central1-a --tunnel-through-iap
sudo docker ps; sudo wg show wg0; sudo journalctl -t radius-reconcile -n 20
sudo docker logs net-worker      # container logs also go to Cloud Logging
curl localhost:8080/ready        # the net-worker's database check
```

## Limits

- **One VM is a single point of failure.** If it is down, no router can log a customer in. Fine for staging; production
  should run two hubs (each router peered with both) before launch.
- FreeRADIUS restarts for a second or two when the router list changes.
- The database link uses TLS without verifying Cloud SQL's certificate, inside the private network.

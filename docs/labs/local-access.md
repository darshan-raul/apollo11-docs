---
title: "Local Gateway and Browser Access"
description: "Choose an access route for native Linux or Docker Desktop, understand TLS Secret ownership, verify HTTPS and SAN rejection, and clean up local trust changes."
---

# Local Gateway and browser access

Use this reference after Stage 2 substage 5, or with a running Stage 3–7 Helm/Kustomize dev snapshot. Commands assume context `kind-apollo11` (or `kind-apollo11-dev`) and namespace `apollo-airlines-apps`. Argo CD (Stage 5B) uses per-environment namespaces.

See also the shared upstream reference [`docs/local-https.md`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/docs/local-https.md).

## Choose the route from your host

<ComparisonView
  title="Local Access Routes: Native Linux vs. Docker Desktop"
  subtitle="Docker Desktop runs kind inside a VM so the MetalLB L2 bridge (172.18.0.x) is not directly routable from macOS or Windows hosts."
  left={{
    title: "Native Linux (Docker Engine)",
    badge: "Direct MetalLB L2 IP",
    tone: "data",
    summary: "Your host shares the Docker bridge directly, so MetalLB's 172.18.0.50 VIP answers from curl and browsers.",
    points: [
      {label: "Gateway IP reachability", value: "Directly routable from host (172.18.0.50)"},
      {label: "CLI verification", value: "curl --cacert /tmp/apollo-ca.crt --resolve ...:443:$GW"},
      {label: "Browser path", value: "/etc/hosts entry + import $CA_FILE into browser trust"},
      {label: "Script support", value: "verify-tls.sh runs directly from host"}
    ],
    verdict: "Tests both MetalLB L2 ARP reachability and Envoy Gateway HTTPS end-to-end."
  }}
  right={{
    title: "macOS / Windows (Docker Desktop)",
    badge: "kubectl port-forward 18443:443",
    tone: "warn",
    summary: "kind nodes live inside the Docker Desktop VM; tunnel to Envoy via port-forward or exec into a node.",
    points: [
      {label: "Gateway IP reachability", value: "Not routable from host (use docker exec apollo11-control-plane curl)"},
      {label: "CLI verification", value: "port-forward svc/$ENVOY_SERVICE 18443:443 + --resolve ...:18443:127.0.0.1"},
      {label: "Browser path", value: "Unverified course path (or cloud-provider-kind / sudo 443:443)"},
      {label: "What it proves", value: "Envoy TLS termination, SANs, and HTTPRoutes (not L2 ARP)"}
    ],
    verdict: "Use the 18443:443 port-forward curl route as your primary verified HTTPS workflow."
  }}
/>

| Host | Gateway access | Passenger browser |
|---|---|---|
| Native Linux with Docker Engine | MetalLB L2 IP (`172.18.0.50-100`, typically `172.18.0.50`), directly routable from host | `/etc/hosts` mapping and local certificate trust, below |
| macOS/Windows with Docker Desktop | `kubectl port-forward` to the Envoy Gateway Service (`18443:443` for `curl --resolve`, or `sudo -E ... 443:443 80:80` for browser) or [`cloud-provider-kind`](https://github.com/kubernetes-sigs/cloud-provider-kind) (`Apollo11/README.md`) | Direct Stage 2–7 Gateway browser access on Docker Desktop is not a verified course path; prefer the `curl` HTTPS workflow below |

- **Stage 1 vs. Stage 2+ access:** Launchpad (`localhost:3000`) uses Docker Compose host ports, and **all 10 Stage 1 Services are `type: ClusterIP`** accessed via `kubectl port-forward` (zero host ports). Mapped `NodePort`s (`30080–30084`) begin in Stage 2 Substage 2 (`02-nodeport`), Traefik Ingress (`30080`/`30443`) in Substage 3, MetalLB `LoadBalancer` in Substage 4, and Envoy Gateway HTTPS in Substage 5.
- **Frontend `VITE_*` build-time URLs:** The `frontend` NGINX bundle bakes `VITE_IDENTITY_URL`, `VITE_FLIGHT_URL`, `VITE_BOOKING_URL`, and `VITE_SEARCH_URL` at `docker build` time (`http://` in Stage 2 Substages 1–4; `https://` in Stage 2 Substage 5 through Stage 7). Opening a port-forward to `frontend` alone does not fix later-stage browser calls—its JavaScript calls the four API hostnames on HTTPS port `443`—and switching between HTTP and HTTPS stages always requires rebuilding `frontend`.

:::caution[Unverified]
The port-forward and browser trust recipes below are checked against the pinned `18c887e` manifests and `stages/stage{2,5}/scripts/verify-tls.sh`, but browser trust stores vary across OSes and releases. The recorded Stage 2 and Stage 5 trusted-HTTPS verifiers test directly against the MetalLB IP on Linux. Do not interpret a successful port-forward health check as proof of a complete browser workflow.
:::

## How TLS termination and local access paths work

- **Direct MetalLB path (Linux):** MetalLB announces `172.18.0.50` via L2 ARP on the `kind` Docker bridge. Packets reach the Envoy proxy Pod on port `443`, where Envoy terminates TLS using the wildcard certificate referenced by the `Gateway` listener (`DNS:*.apollo.local,DNS:apollo.local`) and forwards plaintext HTTP internally to the matching `ClusterIP` Service endpoints (`identity`, `flight`, `booking`, `search`, `notification`, `frontend`, and `grafana` in Stage 6+).
- **`kubectl port-forward` path:** Opens a SPDY/WebSocket stream `workstation -> kube-apiserver -> kubelet -> single Envoy Pod` on port `443`. That verifies Envoy TLS termination, SNI matching, and `HTTPRoute` dispatch, **not** MetalLB L2 ARP reachability.

| Check | What it proves | What it does NOT prove |
|---|---|---|
| `curl --cacert "$CA_FILE" --resolve "...:18443:127.0.0.1"` | Envoy terminates TLS, presents valid SANs for `*.apollo.local`, and routes `HTTPRoute`s to Ready backends | Does **not** test MetalLB IP routing from the host or OS/browser CA trust |
| `curl -k https://...` | A TCP/TLS socket answered | Does **not** verify certificate chain or hostname SANs (never use `-k` as verification) |

Condensed `Gateway` TLS listener contract (grounded in `stages/stage2/k8s/substages/05-envoy-gateway/01-gateway.yaml` and `stages/stage5/helm/apollo11/templates/gateway/gateway.yaml`):

```yaml
apiVersion: gateway.networking.k8s.io/v1
kind: Gateway
metadata:
  name: apollo-gateway
  namespace: apollo-airlines-apps
spec:
  gatewayClassName: eg
  listeners:
    - name: https
      port: 443
      protocol: HTTPS
      tls:
        mode: Terminate
        certificateRefs:
          - name: apollo-tls-secret   # apollo-edge-tls in Stages 5–7
      allowedRoutes:
        namespaces:
          from: All
```

Inspect listener TLS fields directly against your cluster's Gateway API CRD schema:

```bash
kubectl explain gateway.spec.listeners.tls
```

## TLS certificates and Secret ownership

Secret names and namespaces depend on the ingress/gateway controller and packaging stage (`Apollo11/docs/local-https.md`):

| Stage scope | Controller | Secret name | Namespace(s) | Ownership |
|---|---|---|---|---|
| **Stage 2 Substage 3** (`03-traefik-ingress-tls`) | Traefik Ingress | `apollo-tls-secret` | `apollo-airlines-apps` **and** `apollo-airlines-ui` | Created by `generate-certs.sh` |
| **Stage 2 Substage 5 – Stage 4** | Envoy Gateway | `apollo-tls-secret` | `apollo-airlines-apps` | Created by `generate-certs.sh` |
| **Stages 5–7** (`helm` / `kustomize`) | Envoy Gateway | `apollo-edge-tls` | `apollo-airlines-apps` | Created outside Helm/Kustomize release ownership (`generate-certs.sh`) |
| **Stage 5 Optional Argo CD (5B)** | Envoy Gateway | `apollo-edge-tls` | `apollo-airlines-{dev,staging,prod}-{apps,ui}` | Pre-created per tenant by `argocd/scripts/bootstrap.sh` |

- **Traefik Substage 3 caveat:** Traefik pools TLS Secrets across namespaces. If you break Substage 3 TLS intentionally, delete `apollo-tls-secret` in **both** `apollo-airlines-apps` and `apollo-airlines-ui`.

### Generating certificates (`generate-certs.sh` or optional `mkcert`)

Every HTTPS stage provides a context-guarded certificate script (`kind-apollo11` or `kind-apollo11-dev`). Its path differs in Stage 2:

| Stage | Script (from the `Apollo11` root) | Secret it writes |
|---|---|---|
| Stage 2 | `stages/stage2/k8s/substages/03-traefik-ingress-tls/generate-certs.sh` | `apollo-tls-secret` in `apollo-airlines-apps` **and** `apollo-airlines-ui` |
| Stages 3–4 | `stages/stage<N>/scripts/generate-certs.sh` | `apollo-tls-secret` |
| Stages 5–7 | `stages/stage<N>/scripts/generate-certs.sh` | `apollo-edge-tls` |

```bash
export KUBE_CONTEXT=kind-apollo11
bash stages/stage2/k8s/substages/03-traefik-ingress-tls/generate-certs.sh   # Stage 2; keeps existing Secrets unless --rotate is passed
```

- **Stage 2 partial-state caveat:** the script checks each namespace separately. If only one namespace lost its Secret, it writes a **new** certificate there and keeps the old one in the other. The two copies then differ. Use `--rotate` to put the same certificate in both.

If you prefer a locally trusted CA (`mkcert`) so browsers trust `*.apollo.local` without manual authority imports:

```bash
mkcert -install
mkcert -cert-file /tmp/apollo-mkcert.crt -key-file /tmp/apollo-mkcert.key '*.apollo.local' apollo.local

TLS_SECRET=apollo-tls-secret    # Stages 2–4; use apollo-edge-tls for Stages 5–7
kubectl --context "$KUBE_CONTEXT" -n apollo-airlines-apps create secret tls "$TLS_SECRET" \
  --cert=/tmp/apollo-mkcert.crt --key=/tmp/apollo-mkcert.key --dry-run=client -o yaml | \
  kubectl --context "$KUBE_CONTEXT" apply -f -
```

- For Stage 2 Substage 3 (Traefik), apply the same Secret into `apollo-airlines-ui` as well. Never commit `.key` files to Git.
- **Verification changes with mkcert.** The Secret's `tls.crt` is now a leaf signed by the mkcert CA, not a self-signed certificate. Passing it as `--cacert` (as below) fails with curl exit `60`. Use `CA_FILE="$(mkcert -CAROOT)/rootCA.pem"` instead of extracting `tls.crt`.

## HTTPS through a local port-forward

This route needs `kubectl`, `curl`, `jq`, and a free local port `18443` (`18443:443`). It keeps certificate trust scoped to `curl` and needs no `/etc/hosts` edits. In one terminal, from the `Apollo11` root:

```bash
kubectl config use-context kind-apollo11
ENVOY_SERVICE=$(kubectl -n envoy-gateway-system get svc \
  -l gateway.envoyproxy.io/owning-gateway-name=apollo-gateway \
  -o jsonpath='{.items[0].metadata.name}')
test -n "$ENVOY_SERVICE" && kubectl -n envoy-gateway-system \
  port-forward "svc/$ENVOY_SERVICE" 18443:443
```

Expect `Forwarding from 127.0.0.1:18443 -> ...`. Leave that terminal running. In a second terminal, open a Bash shell:

```bash
bash
CA_FILE=$(mktemp)
TLS_SECRET=apollo-tls-secret    # Stages 2–4; use apollo-edge-tls for Stages 5–7
kubectl -n apollo-airlines-apps get secret "$TLS_SECRET" \
  -o jsonpath='{.data.tls\.crt}' | base64 -d > "$CA_FILE"
openssl x509 -in "$CA_FILE" -noout -subject -issuer -dates -ext subjectAltName

route() {
  local host="$1" path="$2"
  shift 2
  curl --fail-with-body --silent --show-error --max-time 15 \
    --cacert "$CA_FILE" --resolve "$host:18443:127.0.0.1" \
    "$@" "https://$host:18443$path"
}

route frontend.apollo.local / -o /dev/null
route identity.apollo.local /healthz

# Negative SAN verification: untrusted hostname must fail with curl exit code 60
curl -sS --max-time 15 --cacert "$CA_FILE" \
  --resolve "untrusted.apollo.invalid:18443:127.0.0.1" \
  https://untrusted.apollo.invalid:18443/healthz || echo "curl exit: $?"
```

```text
{"status":"ok"}
curl: (60) SSL: no alternative certificate subject name matches target host name 'untrusted.apollo.invalid'
curl exit: 60
```

Select a real available flight and run a reversible booking:

```bash
TOKEN=$(route identity.apollo.local /api/users/login \
  -H 'Content-Type: application/json' \
  -d '{"email":"passenger@apolloairlines.com","password":"pass123"}' | jq -er .token)
FLIGHT=$(route flight.apollo.local /api/flights | \
  jq -ec 'first(.flights[] | select(.status == "SCHEDULED" and .availableSeats > 0))')
FLIGHT_ID=$(printf '%s' "$FLIGHT" | jq -er .id)
SEARCH_QUERY=$(printf '%s' "$FLIGHT" | \
  jq -r '"origin=\(.origin | @uri)&destination=\(.destination | @uri)&date=\(.departureTime[:10] | @uri)"')
route search.apollo.local "/api/search?$SEARCH_QUERY" | jq '{total, results}'
BOOKING=$(route booking.apollo.local /api/bookings \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d "{\"flightId\":\"$FLIGHT_ID\"}")
printf '%s\n' "$BOOKING" | jq .
BOOKING_ID=$(printf '%s' "$BOOKING" | jq -er .id)
route booking.apollo.local "/api/bookings/$BOOKING_ID" \
  -X DELETE -H "Authorization: Bearer $TOKEN"
route booking.apollo.local "/api/bookings/$BOOKING_ID" \
  -H "Authorization: Bearer $TOKEN" | jq -e '.status == "CANCELLED"'
```

```text
{"message":"Booking cancelled"}
true
```

Require populated search results, a booking ID, `Booking cancelled`, and a final `true`. Stop at a failed command and inspect its response before proceeding. If interrupted after creation, run the `DELETE` and final `GET` with the saved booking ID before cleanup.

To run the Stage 7 `k6` capacity test over the `18443:443` port-forward on Docker Desktop (because `apollo-edge-tls` carries `*.apollo.local` DNS SANs without `127.0.0.1`, add `--insecure-skip-tls-verify` when connecting to `https://127.0.0.1:18443`, or map `search.apollo.local` to `127.0.0.1` in `/etc/hosts` and target `https://search.apollo.local:18443` with `SSL_CERT_FILE="$CA_FILE"`):

```bash
BASE_URL=https://127.0.0.1:18443 HOST_HEADER=search.apollo.local \
  k6 run --insecure-skip-tls-verify stages/stage7/k6/capacity.js
```

*(On Docker Desktop when testing the browser SPA on standard port `443`, `Apollo11/README.md` documents either mapping the `*.apollo.local` hostnames to `127.0.0.1` with `sudo -E kubectl port-forward -n envoy-gateway-system "svc/${ENVOY_SERVICE}" 443:443 80:80`, or running `cloud-provider-kind`, with the caveat that host browser trust remains unverified.)*

## Browser on a routable Linux host

1. Read the MetalLB address assigned to the Gateway:
   ```bash
   GATEWAY_IP=$(kubectl -n envoy-gateway-system get svc \
     -l gateway.envoyproxy.io/owning-gateway-name=apollo-gateway \
     -o jsonpath='{.items[0].status.loadBalancer.ingress[0].ip}')
   echo "$GATEWAY_IP"   # typically 172.18.0.50
   ```
2. Extract the TLS certificate as above (`CA_FILE`) and verify **both** positive HTTPS routing and negative SAN rejection directly against `$GATEWAY_IP`:
   ```bash
   curl -fsS --cacert "$CA_FILE" --resolve "identity.apollo.local:443:${GATEWAY_IP}" \
     https://identity.apollo.local/healthz
   curl -sS --cacert "$CA_FILE" --resolve "untrusted.apollo.invalid:443:${GATEWAY_IP}" \
     https://untrusted.apollo.invalid/healthz || echo "curl exit: $?"
   ```
   If this times out, use the port-forward route above; a hosts-file entry cannot repair L2 routing.
3. Edit `/etc/hosts` with administrator privileges. Add one marked line using the real address (note `notification.apollo.local` also has a Gateway route, and `grafana.apollo.local` arrives in Stage 6 via a cross-namespace `HTTPRoute` in `apollo-observability`):
   ```text
   172.18.0.50 frontend.apollo.local identity.apollo.local flight.apollo.local booking.apollo.local search.apollo.local grafana.apollo.local # Apollo11 lab
   ```
   Remove or update older entries for those names.
4. Import `$CA_FILE` into a dedicated browser profile (or use `mkcert` above). In Firefox: Settings → Privacy & Security → Certificates → View Certificates → Authorities → Import, and enable trust for identifying websites. If the browser refuses it as an authority, use the `curl` route and retain the error rather than disabling certificate checks. Other browsers may use a different trust store; importing into one does not configure the others.
5. Open `https://frontend.apollo.local`. Sign in as `passenger@apolloairlines.com` / `pass123`, search a seeded route/date, book, then cancel. In Developer Tools → Network, require successful `https://` API calls to `identity.apollo.local`, `flight.apollo.local`, `booking.apollo.local`, and `search.apollo.local` with zero certificate or mixed-content errors.

Changing clusters or regenerating the TLS Secret (`generate-certs.sh --rotate`) changes the address or certificate. Re-extract and compare them before updating mappings or trust.

## Clean up host changes

- Cancel any booking created above before removing access.
- Stop the port-forward with `Ctrl+C` in its terminal.
- In the Bash shell holding `CA_FILE`, run `rm -f "$CA_FILE"`, then `exit`.
- Remove the marked `# Apollo11 lab` line from `/etc/hosts` if you added it. Remove the imported lab certificate from the browser's Authorities list, or delete the dedicated test profile. Removing the extracted file alone does not revoke browser trust.
- Run the installed stage's documented teardown when finished with the stage.

For failures, check the [networking troubleshooting flow](../troubleshooting), [Operate the edge: Ingress, Gateway routes and TLS](../operate/ingress-and-gateway.md) (Envoy access log, listener status, `openssl s_client`) and the stage's `Gateway` listener and `HTTPRoute` `Accepted`/`ResolvedRefs` conditions before changing application code.

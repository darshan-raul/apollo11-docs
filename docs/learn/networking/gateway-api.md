---
title: "Gateway API: infrastructure, routes, and permission"
description: "Deploy Stage 2 Substage 5 (Envoy Gateway), split platform Gateways from app HTTPRoutes, authorize cross-namespace traffic with ReferenceGrant, and inspect live route status."
---

# Gateway API: infrastructure, routes, and permission

*Stage 2 · Guidance*

:::info[What you will build and learn]
- Understand how Envoy Gateway separates the **control plane (`xDS`: LDS, RDS, CDS, EDS)** from the **Envoy Proxy data plane** before running Substage 5.
- Deploy Substage 5 (**Envoy Gateway** + MetalLB)—the canonical edge architecture carried forward into Stages 3–7.
- Separate **`GatewayClass`** (cluster admin), **`Gateway`** (platform team), **`HTTPRoute`** (app team), and **`ReferenceGrant`** (cross-namespace permission).
- Inspect per-object status conditions (`Accepted`, `Programmed`, `ResolvedRefs`) and test cross-namespace routing and `301` HTTPS redirects.
:::

`Ingress` forced platform teams (ports, TLS certificates) and app teams (hostnames, paths) to edit the same object, and pushed features like redirects into untyped annotations. **Gateway API** splits those roles into distinct, typed Kubernetes resources with explicit status conditions on every hop.

| Object | Owner | What it declares |
|---|---|---|
| **`GatewayClass`** | Cluster admin | Which controller runs this class (`eg` → Envoy Gateway) |
| **`Gateway`** | Platform team | Ports `80`/`443`, TLS Secret (`apollo-tls-secret`), and which namespaces may attach (`allowedRoutes`) |
| **`HTTPRoute`** | App team | Hostnames (`booking.apollo.local`), filters (like `301` HTTPS redirect), and backend `Service`s |
| **`ReferenceGrant`** | Target namespace owner | Permission for an `HTTPRoute` in another namespace to point at a `Service` here |

## How Envoy Gateway separates reconciliation, `xDS` push, and traffic

<FlowStepper
  title="Gateway API: Reconciliation, xDS Push & Request Flow"
  subtitle="Envoy Gateway turns role-oriented CRDs into live TLS/HTTP routing—and writes granular status conditions back."
  viewBox="0 0 900 350"
  zones={[
    {id: "cp", label: "1. Control Plane Reconciliation & Status", x: 16, y: 16, width: 868, height: 158, tone: "control"},
    {id: "dp", label: "2. Data Plane Request Path (MetalLB 172.18.0.50)", x: 16, y: 190, width: 868, height: 142, tone: "edge"}
  ]}
  nodes={[
    {id: "gw", label: "GatewayClass + Gateway", sublabel: "eg · apollo-gateway (:80/:443)", x: 34, y: 44, width: 204, height: 52, tone: "control"},
    {id: "routes", label: "8 HTTPRoutes + RefGrant", sublabel: "Host rules + cross-ns grant", x: 34, y: 108, width: 204, height: 50, tone: "workload"},
    {id: "ctl", label: "Envoy Gateway Ctrl", sublabel: "Watches CRDs + writes status", x: 344, y: 74, width: 206, height: 56, tone: "control"},
    {id: "status", label: "API Status Conditions", sublabel: "Programmed · ResolvedRefs", x: 644, y: 74, width: 218, height: 56, tone: "data"},
    {id: "client", label: "Browser / curl", sublabel: "HTTPS *.apollo.local", x: 38, y: 238, width: 180, height: 56, tone: "edge"},
    {id: "proxy", label: "Envoy Proxy Pod", sublabel: "TLS termination + xDS routes", x: 344, y: 238, width: 206, height: 56, tone: "warn"},
    {id: "pod", label: "Backend App Pod", sublabel: "Ready EndpointSlice IP", x: 644, y: 238, width: 218, height: 56, tone: "data"}
  ]}
  edges={[
    {id: "e1", from: "gw", to: "ctl", label: "Gateway specs"},
    {id: "e2", from: "routes", to: "ctl", label: "Routes + Grants"},
    {id: "e3", from: "ctl", to: "proxy", label: "xDS (L/R/C/EDS)"},
    {id: "e4", from: "ctl", to: "status", label: "Conditions", dashed: true},
    {id: "e5", from: "client", to: "proxy", label: "MetalLB :443"},
    {id: "e6", from: "proxy", to: "pod", label: "Pod IP direct"}
  ]}
  steps={[
    {
      badge: "Step 1 · Declare",
      title: "Platform team owns Gateway; app routes declare HTTPRoutes",
      description: "Gateway apollo-gateway defines ports and one shared TLS Secret, while 8 HTTPRoutes map *.apollo.local hostnames.",
      activeNodes: ["gw", "routes", "ctl"],
      activeEdges: ["e1", "e2"]
    },
    {
      badge: "Step 2 · Push",
      title: "Envoy Gateway streams config dynamically to Envoy",
      description: "The controller compiles CRDs + EndpointSlices and pushes LDS/RDS/CDS/EDS updates over xDS to Envoy Pods live without Pod restarts.",
      activeNodes: ["ctl", "proxy"],
      activeEdges: ["e3"]
    },
    {
      badge: "Step 3 · Status",
      title: "Controller updates Gateway & HTTPRoute status conditions",
      description: "Gateway reports Accepted=True and Programmed=True with its MetalLB IP; each HTTPRoute confirms Accepted and ResolvedRefs.",
      activeNodes: ["ctl", "status"],
      activeEdges: ["e4"]
    },
    {
      badge: "Step 4 · Edge TLS",
      title: "Client connects to MetalLB IP 172.18.0.50:443",
      description: "Envoy terminates TLS using the single apollo-tls-secret in apollo-airlines-apps (no need to duplicate Secrets into -ui).",
      activeNodes: ["client", "proxy"],
      activeEdges: ["e5"]
    },
    {
      badge: "Step 5 · Deliver",
      title: "Envoy forwards directly to a ready EndpointSlice Pod IP",
      description: "Envoy routes the HTTP request straight to a healthy backend Pod.",
      activeNodes: ["client", "proxy", "pod"],
      activeEdges: ["e5", "e6"]
    }
  ]}
/>

Rather than rewriting flat config files and reloading worker processes on every change (as reload-based proxies like NGINX or HAProxy traditionally do), Envoy Gateway's control plane compiles Kubernetes resources into four **`xDS` APIs** streamed over gRPC straight into Envoy's memory—applying route and Pod IP updates without dropping active connections:

| `xDS` API | Derived from | What it configures inside Envoy Proxy |
|---|---|---|
| **`LDS`** (Listener Discovery Service) | `Gateway.spec.listeners` | Which ports (`80`, `443`) to bind and which TLS mode (`Terminate` vs. `Passthrough`—see [Ingress and TLS](./ingress-and-tls#how-sni-tls-termination-and-tls-passthrough-work)) to apply |
| **`RDS`** (Route Discovery Service) | `HTTPRoute` rules & filters | Hostname, path, header matches, redirects (`301`), and traffic splits |
| **`CDS`** (Cluster Discovery Service) | `backendRefs` (`Service` targets) | Upstream logical service pools, load-balancing policy, and timeouts |
| **`EDS`** (Endpoint Discovery Service) | `EndpointSlice` ready Pod IPs | Live healthy backend Pod `IP:port` endpoints for each cluster |

### Production Gateway API & automated TLS

Moving beyond basic host routing in production relies on four standard additions:

- **`URLRewrite` filter:** Strips or rewrites path prefixes cleanly inside `HTTPRoute.spec.rules[].filters` (for example, forwarding `/api/flights` to `/flights`), replacing Ingress's vendor-specific annotations.
- **Route `timeouts`:** Per-rule `timeouts.request` and `timeouts.backendRequest` let the gateway fail fast on stalled upstreams instead of tying up worker connections forever.
- **`BackendTLSPolicy`:** Re-encrypts traffic from Envoy to backend Pods when compliance requires end-to-end TLS rather than plaintext inside the cluster after edge termination.
- **Automated TLS with `cert-manager`:** In production, `cert-manager` replaces manual self-signed scripts (`generate-certs.sh`) by watching `ClusterIssuer → Certificate → Secret` CRDs and renewing ACME certificates automatically (using HTTP-01 for public hostnames or DNS-01 for wildcards and private domains).

## Step 1: Deploy Substage 5 and test routes + status

Apply Substage 5 from `Apollo11/` (omit `--skip-build` so `frontend` rebuilds with `https://*.apollo.local` URLs):

```bash
bash stages/stage2/scripts/apply.sh --substage 5
kubectl get crd | grep -E 'gateway|envoyproxy'
kubectl get pods -n envoy-gateway-system
kubectl get gatewayclass,gateway -A
kubectl get httproute -A
kubectl get referencegrant -A
kubectl describe httproute flight -n apollo-airlines-apps
kubectl logs -n envoy-gateway-system -l control-plane=envoy-gateway --tail=30
kubectl logs -n envoy-gateway-system -l gateway.envoyproxy.io/owning-gateway-name=apollo-gateway --tail=30
GW=$(kubectl get gateway apollo-gateway -n apollo-airlines-apps -o jsonpath='{.status.addresses[0].value}')
echo "Gateway IP=$GW"
```

From `stages/stage2/k8s/substages/05-envoy-gateway/00a-gatewayclass.yaml` and `00b-envoyproxy.yaml`, `GatewayClass/eg` binds the Envoy Gateway controller while `EnvoyProxy/envoyproxy-lb-config` instructs it to expose the Envoy data-plane Service as `type: LoadBalancer` (fulfilled by MetalLB):

```yaml
apiVersion: gateway.networking.k8s.io/v1
kind: GatewayClass
metadata:
  name: eg
spec:
  controllerName: gateway.envoyproxy.io/gatewayclass-controller
---
apiVersion: gateway.envoyproxy.io/v1alpha1
kind: EnvoyProxy
metadata:
  name: envoyproxy-lb-config
  namespace: apollo-airlines-apps
spec:
  provider:
    type: Kubernetes
    kubernetes:
      envoyService:
        type: LoadBalancer
```

Verify the `Gateway` is `Accepted=True` and `Programmed=True`, and test core routes, the cross-namespace route (`cross-ns.apollo.local`), and the `301` redirect (`redirect.apollo.local`) on Linux (or via `docker exec apollo11-control-plane curl ...` on Docker Desktop; `-D -` dumps response headers to stdout so `grep` can inspect the `301` `Location:` header):

```bash
kubectl get gateway apollo-gateway -n apollo-airlines-apps -o jsonpath='{range .status.conditions[*]}{.type}={.status} {end}{"\n"}'
for h in identity flight booking search; do
  printf '%-9s ' $h; curl -s -o /dev/null -w '%{http_code}\n' -H "Host: $h.apollo.local" http://$GW/healthz
done
curl -s -o /dev/null -w 'cross-ns %{http_code}\n' -H "Host: cross-ns.apollo.local" http://$GW/
curl -s -D - -o /dev/null -H "Host: redirect.apollo.local" http://$GW/ | grep -iE '^(HTTP/|location:)'
```

## Two separate cross-namespace permissions (`allowedRoutes` vs. `ReferenceGrant`)

<ComparisonView
  title="Cross-Namespace Gateway Permissions: allowedRoutes vs. ReferenceGrant"
  subtitle="Gateway API separates 'who can attach to this Gateway' from 'which cross-namespace Service an attached route can target'."
  left={{
    title: "Gateway allowedRoutes",
    badge: "Accepted=False",
    tone: "control",
    summary: "Lives on the Gateway listener and decides which namespaces may attach HTTPRoutes.",
    points: [
      {label: "Who owns it", value: "Platform team (on Gateway/apollo-gateway)"},
      {label: "Stage 2 setting", value: "namespaces.from: All (Same would block -ui)"},
      {label: "Failure condition", value: "Accepted=False (NotAllowedByListeners)"},
      {label: "Client symptom", value: "HTTP 404 (NR) — route never installed in Envoy"}
    ],
    verdict: "Fix the Gateway listener's allowedRoutes when a route is refused attachment."
  }}
  right={{
    title: "ReferenceGrant",
    badge: "ResolvedRefs=False",
    tone: "warn",
    summary: "Lives in the target Service's namespace and opts in to cross-namespace backendRefs.",
    points: [
      {label: "Who owns it", value: "Target namespace owner (apollo-airlines-ui)"},
      {label: "Stage 2 example", value: "01a-referencegrant.yaml permits -apps -> frontend:3000"},
      {label: "Failure condition", value: "ResolvedRefs=False (RefNotPermitted)"},
      {label: "Client symptom", value: "HTTP 500 — route attached, backend refused"}
    ],
    verdict: "Add/fix ReferenceGrant in the Service's namespace when ResolvedRefs=False."
  }}
/>

Look at `stages/stage2/k8s/substages/05-envoy-gateway/` (`01-gateway.yaml`, `01a-referencegrant.yaml`, `08-httproute-cross-ns-refgrant.yaml`):

```yaml
# 1. Gateway in apollo-airlines-apps lets routes from any namespace attach
spec:
  listeners:
    - name: https
      port: 443
      protocol: HTTPS
      tls: {mode: Terminate, certificateRefs: [{name: apollo-tls-secret}]}
      allowedRoutes: {namespaces: {from: All}}
---
# 2. ReferenceGrant in apollo-airlines-ui allows apps-ns HTTPRoutes -> frontend
kind: ReferenceGrant
metadata: {name: apollo-gateway-grant, namespace: apollo-airlines-ui}
spec:
  from: [{group: gateway.networking.k8s.io, kind: HTTPRoute, namespace: apollo-airlines-apps}]
  to:   [{group: "", kind: Service, name: frontend}]
```

Keep the two failure states straight:
- **`Accepted=False` (`NotAllowedByListeners`):** The Gateway's `allowedRoutes` blocked this `HTTPRoute` from attaching.
- **`ResolvedRefs=False` (`RefNotPermitted`):** The `HTTPRoute` attached, **but** it points to a Service in another namespace without a `ReferenceGrant`. Envoy answers HTTP `500` for that host.
- **`ResolvedRefs=False` (wrong Service name or port):** The same condition with a different reason (commonly `BackendNotFound`; the exact string varies by Envoy Gateway version). Also HTTP `500`.
- **All conditions `True` but HTTP `503`:** the reference resolves, yet the Service has no ready endpoints. Route status checks references, not Pods; look at the EndpointSlice.

### Listener status

The Gateway reports per listener, not just overall:

```bash
kubectl get gateway apollo-gateway -n apollo-airlines-apps \
  -o jsonpath='{range .status.listeners[*]}{.name}: attachedRoutes={.attachedRoutes} {range .conditions[*]}{.type}={.status} {end}{"\n"}{end}'
```

| Field | Healthy for `apollo-gateway` | When it changes |
|---|---|---|
| `attachedRoutes` | `http` one higher than `https` (`https-redirect` binds only to `sectionName: http`; routes without `sectionName` attach to both) | A route is rejected by `allowedRoutes`, `sectionName` or hostname |
| `Accepted` | `True` | Invalid listener (port/protocol conflict) |
| `Programmed` | `True` | Envoy has not loaded the listener yet |
| `ResolvedRefs` | `True` | `https` goes `False` (`InvalidCertificateRef`) when `apollo-tls-secret` is missing; `http` keeps serving |

- **No status at all:** if `kubectl get httproute <name> -o jsonpath='{.status}'` is empty, no controller claimed the route. The usual cause is a `parentRefs` typo, or a missing `namespace` on a parent in another namespace.
- **`Accepted=False` (`NoMatchingListenerHostname`):** the listener has a `hostname` that the route's `hostnames` do not overlap.

### What each Envoy status code means

| Client sees | Envoy access-log `response_flags` | Meaning | Fix in |
|---|---|---|---|
| `404` | `NR` | No route matches host and path | `HTTPRoute` hostnames/paths, or attachment (conditions above) |
| `500` | none | Route attached, backend ref unresolved: wrong port, missing Service, `RefNotPermitted` | Route `ResolvedRefs` |
| `503` | `UH` | Route OK, backend has no ready endpoints | Service selector, Pod readiness |
| TLS handshake error | n/a | HTTPS listener `ResolvedRefs=False` (`InvalidCertificateRef`) | Gateway listener certificate |

*(To practice breaking and diagnosing `wrong-selector`, `bad-route-port`, `missing-tls-secret`, and `missing-refgrant` blind, run `scripts/fault-drill.sh` in the [Stage 2 walkthrough](../../stage-2). To write a new route, reproduce each attachment failure, and read Envoy's access log and `config_dump`, see [Operate the edge](../../operate/ingress-and-gateway).)*

### Common `HTTPRoute` authoring patterns

Beyond single-hostname matching, `HTTPRoute` expresses path matching, header routing, and weighted traffic splits without controller-specific annotations. These are `spec.rules` fragments; `flight-v2` is a placeholder, not an Apollo Service. A complete route you can apply to the Stage 2 Gateway is in [Operate the edge, Task 4](../../operate/ingress-and-gateway.md#task-4-add-a-new-host-with-path-routing-through-envoy-gateway), and a canary exercise with a real second Service is in [Break and fix](../../operate/ingress-and-gateway.md#break-and-fix):

```yaml
# 1. PathPrefix + Exact path routing
rules:
  - matches:
      - path: {type: Exact, value: /healthz}
      - path: {type: PathPrefix, value: /api/flights}
    backendRefs: [{name: flight, port: 8081}]
---
# 2. Header matching (canary / debug routing)
rules:
  - matches:
      - headers: [{type: Exact, name: X-Canary, value: "true"}]
    backendRefs: [{name: flight-v2, port: 8081}]
---
# 3. Weighted traffic split (90% / 10%)
rules:
  - backendRefs:
      - {name: flight, port: 8081, weight: 90}
      - {name: flight-v2, port: 8081, weight: 10}
```

### Status is not traffic: see what Envoy loaded

Conditions say what the controller accepted. To see what the proxy is actually doing, read its access log (one JSON line per request with `response_code`, `response_flags` such as `NR` no route or `UH` no healthy upstream, and `upstream_host`), or dump its live routes and clusters with `egctl` or the Envoy admin API. Find the proxy by label, never by its generated name:

```bash
kubectl get deploy,svc -n envoy-gateway-system -l gateway.envoyproxy.io/owning-gateway-name=apollo-gateway
```

The commands, field meanings, safe-change workflow (`kubectl diff`, `--dry-run=server`) and upgrade/uninstall order are in [Operate the edge, Task 8](../../operate/ingress-and-gateway.md#task-8-read-envoys-own-evidence-access-log-admin-config_dump-clusters) and [Task 9](../../operate/ingress-and-gateway.md#task-9-inspect-rotate-and-add-edge-certificates).

## Under the hood (optional)

<details>
<summary>Under the hood (optional): --server-side CRD install and Envoy xDS LDS updates</summary>

1. **Why Envoy Gateway uses `kubectl apply --server-side`:** `00-envoy-gateway-install.yaml` is ~45,699 lines. Classic client-side `kubectl apply` embeds a full copy in `kubectl.kubernetes.io/last-applied-configuration`, overflowing Kubernetes' 256 KB annotation limit. Server-Side Apply tracks field ownership cleanly in `metadata.managedFields`.
2. **Why Envoy's static bootstrap shows only port `19001`:** Inspecting `--config-yaml` on the Envoy Pod shows only a static stats listener (`19001`). Envoy Gateway pushes data-plane listeners (`:80`/`:443`) and routes dynamically over **xDS** (`LDS`/`RDS`/`CDS`/`EDS`), so route updates apply in seconds without restarting Envoy Pods.

</details>

## Check your understanding

<KnowledgeCheck
  title="Check your understanding: Gateway API"
  questions={[
    {
      question: "An HTTPRoute in apollo-airlines-apps tries to send cross-ns.apollo.local to Service/frontend in apollo-airlines-ui, but returns HTTP 500 with ResolvedRefs=False (RefNotPermitted). What is missing?",
      options: [
        "A ReferenceGrant in apollo-airlines-ui permitting HTTPRoutes from apollo-airlines-apps to target Service/frontend.",
        "An IngressClass named traefik.",
        "Another copy of apollo-tls-secret in apollo-airlines-ui."
      ],
      answer: 0,
      explanation: "Cross-namespace backendRefs require explicit opt-in consent via a ReferenceGrant living in the target Service's namespace."
    },
    {
      question: "Why does Gateway API need only ONE copy of apollo-tls-secret in apollo-airlines-apps, whereas Traefik Ingress needed copies in both namespaces?",
      options: [
        "TLS listeners and certificateRefs live on the shared Gateway object, not on each individual app HTTPRoute.",
        "Gateway API disables TLS encryption.",
        "Envoy copies Secrets across namespaces automatically."
      ],
      answer: 0,
      explanation: "Because TLS termination belongs to the platform-owned Gateway, app HTTPRoutes simply attach to it without duplicating TLS Secrets."
    },
    {
      question: "Why must 00-envoy-gateway-install.yaml be applied with --server-side?",
      options: [
        "Client-side kubectl apply hits the 256 KB annotation limit for last-applied-configuration on large CRD bundles.",
        "Gateway API forbids client-side YAML.",
        "Server-side apply skips RBAC checks."
      ],
      answer: 0,
      explanation: "Server-Side Apply tracks field ownership in managedFields on kube-apiserver instead of squeezing the entire CRD into an annotation."
    }
  ]}
/>

You've now climbed all 5 external access substages! The next two short "under the hood" chapters show how Kubernetes wires Pod IPs and `ClusterIP` packet forwarding underneath: [Pod networks and CNI](./pod-network-and-cni) and [Service control path vs. packet path](./service-control-and-data-paths).

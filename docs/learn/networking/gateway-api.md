---
title: "Gateway API: infrastructure, routes, and permission"
description: "GatewayClass, Gateway, HTTPRoute and ReferenceGrant: role-oriented ownership, Envoy Gateway v1.5.0 xDS/LDS mechanics, cross-namespace permissions, status chains, and fault drills."
---

# Gateway API: infrastructure, routes, and permission

*Stage 2 · Guidance*

:::info[Advanced chapter]
On a first pass through Stage 2, finish [Ingress and TLS](./ingress-and-tls) first. Return here for Substage 5 (`05-envoy-gateway`), which introduces the canonical Envoy Gateway edge stack carried forward into Stages 3–7.
:::

:::info[What you will learn]
- Why Gateway API splits `Ingress` into role-owned resources (`GatewayClass`, `Gateway`, `HTTPRoute`, `ReferenceGrant`) with typed fields instead of untyped controller annotations.
- How Envoy Gateway `v1.5.0` registers CRDs via `--server-side` apply, provisions a `type: LoadBalancer` proxy Deployment/Service, and pushes dynamic listeners over xDS LDS without restarting Envoy Pods.
- How cross-namespace attachment (`Gateway.spec.listeners[].allowedRoutes` + `parentRefs[].namespace`) differs from cross-namespace backend consent (`ReferenceGrant`).
- How to inspect Gateway API schemas with `kubectl api-resources` and `kubectl explain`, read status chains top-down, reproduce `ResolvedRefs=False` (`RefNotPermitted` and port `9999`), and run the `fault-drill.sh` capstone.
:::

`Ingress` bundles two different owners' concerns into one object: the cluster entry point (ports, TLS certificates, external address) and each application's HTTP routing rules. In production organizations, platform teams manage edge listeners and TLS secrets, while application teams manage hostname/path routing. Sharing one `Ingress` object forces both teams to edit the same manifest—and anything beyond basic host/path forwarding (redirects, rewrites, weighted traffic splitting, timeouts) falls back to controller-specific **annotations**.

Annotations are untyped strings: `kube-apiserver` accepts a misspelled annotation key and persists it in `etcd` while the controller silently ignores it, and switching controllers requires rewriting every annotation. Gateway API replaces that monolithic model with separate, typed Kubernetes resources aligned to each operational role.

## Role-oriented resource model: operator, platform, and application teams

| Object | API Group / Scope | Owner | Operational responsibility |
|---|---|---|---|
| `GatewayClass` | `gateway.networking.k8s.io/v1` (Cluster) | Infrastructure operator | Declares which controller implementation reconciles Gateways (`spec.controllerName`). Apollo: `eg` (Envoy Gateway). |
| `Gateway` | `gateway.networking.k8s.io/v1` (Namespaced) | Platform team | Defines network entry points (`listeners[]` port, protocol, TLS `certificateRefs`, `allowedRoutes`) and requests proxy infrastructure. Apollo: `apollo-gateway`. |
| `HTTPRoute` | `gateway.networking.k8s.io/v1` (Namespaced) | Application team | Declares `parentRefs`, `hostnames`, HTTP `matches`/`filters`, and `backendRefs` to Kubernetes Services. Apollo deploys 8 `HTTPRoute`s. |
| `ReferenceGrant` | `gateway.networking.k8s.io/v1beta1` (Namespaced) | Target Service namespace owner | Grants explicit opt-in consent for `HTTPRoute`s in another namespace to forward traffic to a `Service` in this namespace. |

Gateway API defines **API schemas**, not a built-in proxy. A controller and data-plane proxy (Envoy Gateway) must still be installed, and `Service`, `EndpointSlice`, Pod `/readyz`, CoreDNS, and TLS `Secret`s still operate underneath. Gateway API does not delete `Ingress`; `Ingress` remains available (`networking.k8s.io/v1`) and existing `Ingress` objects do not automatically convert.

## Separating reconciliation, request flow, and status

<FlowStepper
  title="Gateway API: Reconciliation, xDS Push & Request Flow"
  subtitle="See how Envoy Gateway turns role-oriented CRDs into live TLS/HTTP routing—and reports status conditions back."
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
    {id: "e3", from: "ctl", to: "proxy", label: "xDS (LDS/RDS/EDS)"},
    {id: "e4", from: "ctl", to: "status", label: "Accepted / Programmed", dashed: true},
    {id: "e5", from: "client", to: "proxy", label: "MetalLB :443"},
    {id: "e6", from: "proxy", to: "pod", label: "Pod IP direct"}
  ]}
  steps={[
    {
      badge: "Step 1 · Declare",
      title: "Platform team owns Gateway; app routes declare HTTPRoutes",
      description: "GatewayClass (eg) and Gateway (apollo-gateway) define ports and TLS Secrets, while 8 HTTPRoutes map *.apollo.local hostnames and ReferenceGrant authorizes cross-namespace backends.",
      activeNodes: ["gw", "routes", "ctl"],
      activeEdges: ["e1", "e2"]
    },
    {
      badge: "Step 2 · xDS Push",
      title: "Envoy Gateway streams config dynamically over xDS",
      description: "The controller compiles CRDs + EndpointSlices into an xDS snapshot (LDS/RDS/CDS/EDS) and pushes listeners and routes to Envoy without Pod restarts.",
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
      description: "Traffic hits Envoy Proxy directly. Envoy inspects SNI and Host headers, terminates TLS using the mounted Secret, and matches the HTTPRoute rule.",
      activeNodes: ["client", "proxy"],
      activeEdges: ["e5"]
    },
    {
      badge: "Step 5 · Backend Delivery",
      title: "Envoy forwards directly to a ready EndpointSlice Pod IP",
      description: "Using EDS endpoints synced from Kubernetes EndpointSlices, Envoy routes the HTTP request straight to a healthy backend Pod.",
      activeNodes: ["client", "proxy", "pod"],
      activeEdges: ["e5", "e6"]
    }
  ]}
/>

1. **Reconciliation path:** The Envoy Gateway controller watches `GatewayClass`, `Gateway`, `EnvoyProxy`, `HTTPRoute`, `ReferenceGrant`, `Service`, `EndpointSlice`, and `Secret` objects via Kubernetes Informers, builds an internal xDS snapshot, and streams configuration to Envoy.
2. **Request path:** Client packets arrive on MetalLB's `LoadBalancer` IP (`172.18.0.50:80` or `:443`), terminate TLS at the Envoy Pod, match an `HTTPRoute` rule, and route directly to a ready Pod IP from the target `Service`'s `EndpointSlice`.
3. **Status path:** The controller writes `status.conditions` and `observedGeneration` back to `Gateway` and `HTTPRoute`. Never assume an applied `spec` is active until its `status` confirms it.

## Installing CRDs, controller, and Envoy xDS mechanics

*Source: `stages/stage2/k8s/substages/05-envoy-gateway/`*

Unlike `Ingress` (built into core Kubernetes `networking.k8s.io/v1`), Gateway API types are **CustomResourceDefinitions (CRDs)**. Before Substage 5 installs them, `kube-apiserver` has no knowledge of `Gateway`, `HTTPRoute`, or `ReferenceGrant` and rejects `kubectl get gateway` with `the server doesn't have a resource type "gateway"`.

Apollo's Substage 5 applies four layers in order (after decommissioning Traefik so only one controller claims the MetalLB pool and `*.apollo.local` hostnames):

| Step | File(s) | What it installs |
|---|---|---|
| 1 | `00-envoy-gateway-install.yaml` | Gateway API CRDs, Envoy Gateway CRDs (`gateway.envoyproxy.io`), and the `envoy-gateway` controller Deployment in `envoy-gateway-system` (`envoyproxy/gateway:v1.5.0`, 45,699 lines). |
| 2 | `00a-gatewayclass.yaml` | Cluster-scoped `GatewayClass` named `eg` pointing to `gateway.envoyproxy.io/gatewayclass-controller`. |
| 3 | `00b-envoyproxy.yaml`, `01-gateway.yaml` | `EnvoyProxy` (`type: LoadBalancer`) and `Gateway/apollo-gateway` (`http` `:80`, `https` `:443`). |
| 4 | `01a-referencegrant.yaml`, `02`–`09-httproute-*.yaml` | Cross-namespace `ReferenceGrant` (`apollo-gateway-grant`) and all **8 `HTTPRoute`s** (`identity`, `flight`, `booking`, `search`, `notification`, `frontend`, `frontend-cross-ns`, `https-redirect`). |

Two controller mechanics explain behavior you will observe when inspecting the cluster (`stages/stage2/NOTES.md`):

- **Why `--server-side` apply is required:** Client-side `kubectl apply` embeds a full copy of the resource inside the `kubectl.kubernetes.io/last-applied-configuration` annotation, which fails Kubernetes' 256 KB annotation size limit on large CRD definitions. `apply.sh` runs `kubectl apply --server-side -f .../00-envoy-gateway-install.yaml` so field ownership is tracked in `metadata.managedFields` on the API server instead.
- **Why Envoy's static bootstrap shows only one listener (`19001`):** Inspecting `--config-yaml` on the generated Envoy Pod shows only a single static stats listener (`envoy-gateway-proxy-stats-0.0.0.0-19001`). Envoy Gateway pushes the actual data-plane listeners (`envoy-gateway-proxy-0.0.0.0-10080` and HTTPS TLS termination listeners) dynamically over a bidirectional **xDS LDS (Listener Discovery Service)** stream alongside RDS/CDS/EDS. Because configuration arrives over xDS, updating an `HTTPRoute` takes effect in seconds **without restarting Envoy Pods**.

Discover the installed API types and inspect field schemas directly from the API server:

```bash
kubectl api-resources --api-group=gateway.networking.k8s.io
kubectl explain gatewayclass.spec
kubectl explain gateway.spec.listeners
kubectl explain httproute.spec.rules.filters
kubectl explain referencegrant.spec
kubectl explain envoyproxy.spec.provider.kubernetes.envoyService
```

## Reading the Apollo Gateway API manifests

### `GatewayClass`: binding to Envoy Gateway (`00a-gatewayclass.yaml`)

`00-envoy-gateway-install.yaml` installs the CRDs and controller but does **not** create a `GatewayClass`. Apollo creates `eg` explicitly:

```yaml
# stages/stage2/k8s/substages/05-envoy-gateway/00a-gatewayclass.yaml
apiVersion: gateway.networking.k8s.io/v1
kind: GatewayClass
metadata:
  name: eg
spec:
  controllerName: gateway.envoyproxy.io/gatewayclass-controller
```

`GatewayClass` is cluster-scoped and plays the same role as `IngressClass`: the Envoy Gateway controller watches for any `GatewayClass` matching `controllerName: gateway.envoyproxy.io/gatewayclass-controller` and sets `Accepted=True` in its status.

### `EnvoyProxy`: configuring the auto-provisioned proxy Service (`00b-envoyproxy.yaml`)

```yaml
# stages/stage2/k8s/substages/05-envoy-gateway/00b-envoyproxy.yaml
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

`EnvoyProxy` is an Envoy Gateway extension CRD (`gateway.envoyproxy.io/v1alpha1`), not a core Gateway API type. Gateway API intentionally omits proxy deployment details; `EnvoyProxy` fills that gap by instructing Envoy Gateway to expose the generated Envoy proxy Deployment with `type: LoadBalancer`, which [MetalLB](./metallb-and-loadbalancer) fulfills from `172.18.0.50-172.18.0.100`. Unlike Substage 3 Traefik—where Apollo authored the `DaemonSet` and `Service` manually—the Envoy Gateway controller creates and manages both the proxy Deployment and Service automatically.

### `Gateway`: listeners, TLS termination, and route attachment (`01-gateway.yaml`)

```yaml
# stages/stage2/k8s/substages/05-envoy-gateway/01-gateway.yaml
apiVersion: gateway.networking.k8s.io/v1
kind: Gateway
metadata:
  name: apollo-gateway
  namespace: apollo-airlines-apps
spec:
  gatewayClassName: eg
  infrastructure:
    parametersRef:
      group: gateway.envoyproxy.io
      kind: EnvoyProxy
      name: envoyproxy-lb-config
  listeners:
    - name: http
      port: 80
      protocol: HTTP
      allowedRoutes:
        namespaces:
          from: All
    - name: https
      port: 443
      protocol: HTTPS
      tls:
        mode: Terminate
        certificateRefs:
          - name: apollo-tls-secret
      allowedRoutes:
        namespaces:
          from: All
```

| Field | Meaning |
|---|---|
| `gatewayClassName` | Selects `GatewayClass/eg` and therefore the Envoy Gateway controller. |
| `infrastructure.parametersRef` | Attaches `EnvoyProxy/envoyproxy-lb-config` in the same namespace. |
| `listeners[]` | Declares each listening port (`http` on `80`, `https` on `443`) and protocol. |
| `tls.mode: Terminate` | Terminates TLS at Envoy (the alternative, `Passthrough`, forwards encrypted bytes untouched). |
| `certificateRefs` | References `Secret/apollo-tls-secret` (`tls.crt` + `tls.key`) in `apollo-airlines-apps`. |
| `allowedRoutes.namespaces.from` | Controls which namespaces' `HTTPRoute`s may attach (`All`, `Same`, or `Selector`). |

:::note[TLS Secret ownership across Stages 2–7]
From Stage 2 Substage 5 through Stage 4, `Gateway/apollo-gateway` references `apollo-tls-secret` in `apollo-airlines-apps` (only the Gateway namespace needs the Secret—unlike Traefik Ingress, which required `apollo-tls-secret` in both `apps` and `ui`; see [Ingress and TLS](./ingress-and-tls)). In Stages 5–7 (Helm and Kustomize), the runtime-generated TLS Secret is renamed to `apollo-edge-tls` (`Apollo11/docs/local-https.md`) so certificate material stays outside Helm/Kustomize release ownership.
:::

### `HTTPRoute`: all 8 routes in Apollo Substage 5 (`02`–`09`)

```yaml
# stages/stage2/k8s/substages/05-envoy-gateway/04-httproute-booking.yaml
apiVersion: gateway.networking.k8s.io/v1
kind: HTTPRoute
metadata:
  name: booking
  namespace: apollo-airlines-apps
spec:
  parentRefs:
    - name: apollo-gateway
  hostnames: ["booking.apollo.local"]
  rules:
    - backendRefs:
        - name: booking
          port: 8082
```

Apollo deploys **8 `HTTPRoute`s** in `stages/stage2/k8s/substages/05-envoy-gateway/`:

| File | Route Name & Namespace | Hostname | Target / Behavior |
|---|---|---|---|
| `02-httproute-identity.yaml` | `identity` (`apollo-airlines-apps`) | `identity.apollo.local` | `Service/identity:8080` |
| `03-httproute-flight.yaml` | `flight` (`apollo-airlines-apps`) | `flight.apollo.local` | `Service/flight:8081` |
| `04-httproute-booking.yaml` | `booking` (`apollo-airlines-apps`) | `booking.apollo.local` | `Service/booking:8082` |
| `05-httproute-search.yaml` | `search` (`apollo-airlines-apps`) | `search.apollo.local` | `Service/search:8083` |
| `06-httproute-notification.yaml` | `notification` (`apollo-airlines-apps`) | `notification.apollo.local` | `Service/notification:8084` |
| `07-httproute-frontend.yaml` | `frontend` (`apollo-airlines-ui`) | `frontend.apollo.local` | Cross-namespace `parentRef` → same-ns `Service/frontend:3000` |
| `08-httproute-cross-ns-refgrant.yaml` | `frontend-cross-ns` (`apollo-airlines-apps`) | `cross-ns.apollo.local` | Same-ns `parentRef` → cross-ns `Service/frontend:3000` (requires `ReferenceGrant`) |
| `09-httproute-https-redirect.yaml` | `https-redirect` (`apollo-airlines-apps`) | `redirect.apollo.local` | Pins `sectionName: http`; returns `301` → `https://redirect.apollo.local/` |

Notice `09-httproute-https-redirect.yaml` is a real Apollo manifest implementing HTTP-to-HTTPS redirection with standard typed fields (no controller annotations), scoped strictly to the `http` listener via `sectionName: http`:

```yaml
# stages/stage2/k8s/substages/05-envoy-gateway/09-httproute-https-redirect.yaml
apiVersion: gateway.networking.k8s.io/v1
kind: HTTPRoute
metadata:
  name: https-redirect
  namespace: apollo-airlines-apps
spec:
  parentRefs:
    - name: apollo-gateway
      sectionName: http
  hostnames: ["redirect.apollo.local"]
  rules:
    - filters:
        - type: RequestRedirect
          requestRedirect:
            scheme: https
            statusCode: 301
```

Because `https-redirect` specifies `sectionName: http`—whereas routes `02`–`08` omit `sectionName` and attach to **both** listeners—`apollo-gateway`'s `http` listener reports **`attachedRoutes: 8`** and its `https` listener reports **`attachedRoutes: 7`**.

### Beyond Apollo's rules: weighted traffic splitting

Beyond `RequestRedirect` (used in `09-httproute-https-redirect.yaml`), Gateway API also standardizes path/method matching, header manipulation, and weighted canary backends without vendor annotations. The weighted canary example below is **illustrative only (not an Apollo manifest)**:

```yaml
# Illustrative only: weighted canary split (not in Apollo11)
rules:
  - matches:
      - path:
          type: PathPrefix
          value: /api/bookings
        method: GET
    backendRefs:
      - name: booking
        port: 8082
        weight: 90
      - name: booking-canary
        port: 8082
        weight: 10
```

## Two separate permissions: attachment (`allowedRoutes`) vs. backend access (`ReferenceGrant`)

Cross-namespace Gateway API configurations enforce two distinct trust boundaries—keep them separate:

| Boundary | Controlled by | Lives in | Failure status |
|---|---|---|---|
| **May this `HTTPRoute` attach to the `Gateway` listener?** | `Gateway.spec.listeners[].allowedRoutes` (`All`, `Same`, `Selector`) | The `Gateway`'s namespace (`apollo-airlines-apps`) | `Accepted=False` (`NotAllowedByListeners`) |
| **May this `HTTPRoute` forward to a `Service` in another namespace?** | `ReferenceGrant` (`spec.from` / `spec.to`) | The target `Service`'s namespace (`apollo-airlines-ui`) | `ResolvedRefs=False` (`RefNotPermitted`) |

A Route cannot grant itself permission to bind to a Gateway listener simply by naming it in `parentRefs`, nor can a Route in namespace A silently pull traffic from a Service in namespace B without the target namespace's consent.

### Cross-namespace attachment (`07-httproute-frontend.yaml`)

`Gateway/apollo-gateway` lives in `apollo-airlines-apps`, while `HTTPRoute/frontend` lives in `apollo-airlines-ui`. Because `parentRefs` defaults to the Route's own namespace if `namespace` is omitted, `07-httproute-frontend.yaml` must specify `namespace: apollo-airlines-apps`:

```yaml
# stages/stage2/k8s/substages/05-envoy-gateway/07-httproute-frontend.yaml
apiVersion: gateway.networking.k8s.io/v1
kind: HTTPRoute
metadata:
  name: frontend
  namespace: apollo-airlines-ui
spec:
  parentRefs:
    - name: apollo-gateway
      namespace: apollo-airlines-apps
  hostnames: ["frontend.apollo.local"]
  rules:
    - backendRefs:
        - name: frontend
          port: 3000
```

Attachment succeeds because both listeners on `apollo-gateway` declare `allowedRoutes.namespaces.from: All`. Changing `from` to `Same` rejects `HTTPRoute/frontend` with `Accepted=False` (`NotAllowedByListeners`). No `ReferenceGrant` is needed for `07-httproute-frontend.yaml` because its `backendRefs` targets `Service/frontend` in its **own** namespace (`apollo-airlines-ui`).

### Cross-namespace backends (`01a-referencegrant.yaml` + `08-httproute-cross-ns-refgrant.yaml`)

`08-httproute-cross-ns-refgrant.yaml` places `HTTPRoute/frontend-cross-ns` in `apollo-airlines-apps` and points `backendRefs` across the namespace boundary to `Service/frontend` in `apollo-airlines-ui`:

```yaml
# stages/stage2/k8s/substages/05-envoy-gateway/08-httproute-cross-ns-refgrant.yaml
apiVersion: gateway.networking.k8s.io/v1
kind: HTTPRoute
metadata:
  name: frontend-cross-ns
  namespace: apollo-airlines-apps
spec:
  parentRefs:
    - name: apollo-gateway
  hostnames: ["cross-ns.apollo.local"]
  rules:
    - backendRefs:
        - name: frontend
          namespace: apollo-airlines-ui
          port: 3000
```

For Envoy Gateway to resolve that cross-namespace `backendRef`, the owner of `apollo-airlines-ui` must grant explicit permission via `ReferenceGrant`:

```yaml
# stages/stage2/k8s/substages/05-envoy-gateway/01a-referencegrant.yaml
apiVersion: gateway.networking.k8s.io/v1beta1
kind: ReferenceGrant
metadata:
  name: apollo-gateway-grant
  namespace: apollo-airlines-ui
spec:
  from:
    - group: gateway.networking.k8s.io
      kind: HTTPRoute
      namespace: apollo-airlines-apps
  to:
    - group: ""
      kind: Service
      name: frontend
```

Three design rules govern `ReferenceGrant`:
1. **Lives in the target namespace (`apollo-airlines-ui`):** Only the owner of the referenced `Service` can grant access to it.
2. **Scoped by `to.name`:** Naming `frontend` follows least privilege; omitting `name` would expose every `Service` in `apollo-airlines-ui`.
3. **One-directional and non-transitive:** It permits cross-namespace `backendRefs` only—it does not authorize Gateway attachment or network-level Pod reachability.

## Reading Gateway API status top-down

| Level | Key status fields | Question it answers |
|---|---|---|
| `GatewayClass` | `Accepted` | Did the Envoy Gateway controller claim `eg`? |
| `Gateway` | `Accepted`, `Programmed`, `status.addresses` | Is the Gateway valid, translated to Envoy xDS, and assigned a MetalLB IP? |
| `Gateway.status.listeners[]` | `ResolvedRefs`, `Programmed`, `attachedRoutes` | Is `apollo-tls-secret` valid, and did all expected routes attach (`http=8`, `https=7`)? |
| `HTTPRoute.status.parents[]` | `Accepted`, `ResolvedRefs`, `observedGeneration` | Did the route attach, and do all `backendRefs` exist and pass `ReferenceGrant` checks? |

Always compare `metadata.generation` against `status.observedGeneration` (or `parents[].conditions[].observedGeneration`) so you do not read stale status from a previous edit.

## Lab: inspect Envoy Gateway, trigger `ResolvedRefs=False`, and run `fault-drill.sh`

Deploy Stage 2 Substage 5 (note: Substage 5 rebuilds `frontend` with `https://` URLs unless images are already built for HTTPS):

```bash
./stages/stage2/scripts/apply.sh --substage 5
```

### 1. Inspect GatewayClass, Gateway, auto-provisioned Envoy, and all 8 HTTPRoutes

```bash
kubectl get gatewayclass eg
kubectl get gateway apollo-gateway -n apollo-airlines-apps \
  -o jsonpath='{range .status.conditions[*]}{.type}={.status} ({.reason}){"\n"}{end}'
kubectl get gateway apollo-gateway -n apollo-airlines-apps \
  -o jsonpath='{range .status.listeners[*]}{.name} attached={.attachedRoutes}{"\n"}{end}'
kubectl get httproute -A
kubectl get deploy,svc,pods -n envoy-gateway-system
```

Expected output (generated Envoy resource hash, MetalLB IP, and ages vary per run):

```text
NAME   CONTROLLER                                   ACCEPTED   AGE
eg     gateway.envoyproxy.io/gatewayclass-controller True       5m

Accepted=True (Accepted)
Programmed=True (Programmed)

http attached=8
https attached=7

NAMESPACE              NAME                HOSTNAMES                       AGE
apollo-airlines-apps   booking             ["booking.apollo.local"]        5m
apollo-airlines-apps   flight              ["flight.apollo.local"]         5m
apollo-airlines-apps   frontend-cross-ns   ["cross-ns.apollo.local"]       5m
apollo-airlines-apps   https-redirect      ["redirect.apollo.local"]       5m
apollo-airlines-apps   identity            ["identity.apollo.local"]       5m
apollo-airlines-apps   notification        ["notification.apollo.local"]   5m
apollo-airlines-apps   search              ["search.apollo.local"]         5m
apollo-airlines-ui     frontend            ["frontend.apollo.local"]       5m

NAME                                         READY   UP-TO-DATE   AVAILABLE   AGE
deployment.apps/envoy-apollo-airlines-apps   1/1     1            1           5m
deployment.apps/envoy-gateway                1/1     1            1           5m

NAME                                        TYPE           CLUSTER-IP      EXTERNAL-IP   PORT(S)                                            AGE
service/envoy-apollo-airlines-apps-...      LoadBalancer   10.96.174.112   172.18.0.50   80:31204/TCP,443:32041/TCP                         5m
service/envoy-gateway                       ClusterIP      10.96.51.19     <none>        18000/TCP,18001/TCP,18002/TCP,19001/TCP,9443/TCP   5m
```

Verify HTTP routing, unmatched-host `404`, `301` `RequestRedirect`, and trusted HTTPS (`--cacert` against `apollo-tls-secret`):

```bash
EG_IP=$(kubectl get svc -n envoy-gateway-system \
  -l gateway.envoyproxy.io/owning-gateway-name=apollo-gateway \
  -o jsonpath='{.items[0].status.loadBalancer.ingress[0].ip}')

curl -s -H "Host: booking.apollo.local" "http://${EG_IP}/healthz"
curl -sI -H "Host: nothing.apollo.local" "http://${EG_IP}/" | head -n 1
curl -sI -H "Host: redirect.apollo.local" "http://${EG_IP}/" | grep -iE '^(HTTP/|location:)'

CA_FILE=$(mktemp)
kubectl get secret apollo-tls-secret -n apollo-airlines-apps \
  -o jsonpath='{.data.tls\.crt}' | base64 -d > "$CA_FILE"
curl -sS --cacert "$CA_FILE" --resolve "booking.apollo.local:443:${EG_IP}" \
  https://booking.apollo.local/healthz
rm -f "$CA_FILE"
```

Expected output:

```text
{"status":"ok"}
HTTP/1.1 404 Not Found
HTTP/1.1 301 Moved Permanently
location: https://redirect.apollo.local/
{"status":"ok"}
```

### 2. Break A: invalid backend port (`9999`) triggers `ResolvedRefs=False`

*Source: `stages/stage2/k8s/substages/05-envoy-gateway/README.md`*

Patch `HTTPRoute/frontend` so its `backendRefs` port points to `9999` instead of `3000`:

```bash
kubectl patch httproute frontend -n apollo-airlines-ui --type='json' \
  -p='[{"op": "replace", "path": "/spec/rules/0/backendRefs/0/port", "value": 9999}]'

kubectl get httproute frontend -n apollo-airlines-ui \
  -o jsonpath='{range .status.parents[*].conditions[*]}{.type}={.status} ({.reason}: {.message}){"\n"}{end}'
curl -sI -H "Host: frontend.apollo.local" "http://${EG_IP}/" | head -n 1
```

Expected output:

```text
Accepted=True (Accepted: Route is accepted)
ResolvedRefs=False (BackendNotFound: Service "frontend" port 9999 not found)
HTTP/1.1 500 Internal Server Error
```

Because `parentRef` (`apollo-gateway`) and `allowedRoutes` (`from: All`) are unchanged, `Accepted` remains `True`, while `ResolvedRefs` flips to `False` and Envoy returns `HTTP/1.1 500 Internal Server Error`. Restore port `3000`:

```bash
kubectl patch httproute frontend -n apollo-airlines-ui --type='json' \
  -p='[{"op": "replace", "path": "/spec/rules/0/backendRefs/0/port", "value": 3000}]'
curl -sI -H "Host: frontend.apollo.local" "http://${EG_IP}/" | head -n 1
```

### 3. Break B: missing `ReferenceGrant` triggers `RefNotPermitted`

Delete `01a-referencegrant.yaml` and observe that `cross-ns.apollo.local` breaks while `frontend.apollo.local` (same-namespace backend) stays `200 OK`:

```bash
kubectl delete -f stages/stage2/k8s/substages/05-envoy-gateway/01a-referencegrant.yaml

kubectl get httproute frontend-cross-ns -n apollo-airlines-apps \
  -o jsonpath='{range .status.parents[*].conditions[*]}{.type}={.status} ({.reason}: {.message}){"\n"}{end}'
curl -sI -H "Host: cross-ns.apollo.local" "http://${EG_IP}/" | head -n 1
curl -sI -H "Host: frontend.apollo.local" "http://${EG_IP}/" | head -n 1
```

Expected output:

```text
Accepted=True (Accepted: Route is accepted)
ResolvedRefs=False (RefNotPermitted: Reference to Service apollo-airlines-ui/frontend is not permitted by any ReferenceGrant)
HTTP/1.1 500 Internal Server Error
HTTP/1.1 200 OK
```

Restore `ReferenceGrant` and verify recovery:

```bash
kubectl apply -f stages/stage2/k8s/substages/05-envoy-gateway/01a-referencegrant.yaml
kubectl get httproute frontend-cross-ns -n apollo-airlines-apps \
  -o jsonpath='{range .status.parents[*].conditions[*]}{.type}={.status} ({.reason}){"\n"}{end}'
curl -sI -H "Host: cross-ns.apollo.local" "http://${EG_IP}/" | head -n 1
```

### 4. Blind troubleshooting drill (`fault-drill.sh`)

To test your diagnostic workflow across all Stage 2 layers without knowing which component broke, run `stages/stage2/scripts/fault-drill.sh`:

```bash
bash stages/stage2/scripts/fault-drill.sh --list
bash stages/stage2/scripts/fault-drill.sh --inject --context kind-apollo11
```

`fault-drill.sh` injects one of four realistic failures (`wrong-selector`, `bad-route-port`, `missing-tls-secret`, or `missing-refgrant`) and prints only the observable symptom and the 5-rung investigation ladder (`Status` → `Events` → `Detail` → `Logs` → `Behavior`). Diagnose and fix the fault manually with `kubectl`, then verify recovery (or cleanly reset):

```bash
bash stages/stage2/scripts/fault-drill.sh --verify --context kind-apollo11
# Or abort and restore manifests at any time:
bash stages/stage2/scripts/fault-drill.sh --restore --context kind-apollo11
```

## Migrating from Ingress without an outage

| Ingress (`03-traefik-ingress-tls`) | Gateway API (`05-envoy-gateway`) |
|---|---|
| `IngressClass` | `GatewayClass` (`eg`) |
| `Ingress.spec.tls` (duplicated per namespace) | `Gateway.spec.listeners[].tls.certificateRefs` (centralized in `apollo-airlines-apps`) |
| `Ingress.spec.rules[].host` | `HTTPRoute.spec.hostnames` |
| `rules[].http.paths[].backend.service` | `HTTPRoute.spec.rules[].matches` + `backendRefs` |
| `ingressClassName` | `HTTPRoute.spec.parentRefs` |
| Controller-specific annotations | Standard `filters` (`RequestRedirect`) / policy CRDs |

In Stage 2, `apply.sh` deletes Traefik first and installs Envoy Gateway second because it is a single-user lab. In production, install Gateway API CRDs and the new controller alongside your existing Ingress controller on a separate `LoadBalancer` IP, verify `Gateway` and `HTTPRoute` status plus end-to-end responses (`HTTP`, `HTTPS`, `301` redirects), shift DNS, and delete `Ingress` resources only after traffic drains. Never copy Ingress annotations blindly onto an `HTTPRoute`.

## What Gateway API does NOT provide

| Boundary | What Gateway API does NOT do | Layer that handles it |
|---|---|---|
| **Built-in proxy or data plane** | Installing Gateway API CRDs without a controller creates empty schema definitions with no traffic handling. | Envoy Gateway (`00-envoy-gateway-install.yaml`) |
| **External IP allocation** | Gateway API does not assign `172.18.0.50` or create cloud load balancers on its own. | MetalLB (`04-metallb`) or AWS LBC NLB ([Stage EKS](../../eks)) |
| **TLS certificate trust or auto-renewal** | `certificateRefs` reads an existing Secret; it does not sign trusted CA certs or rotate expiring certs. | `generate-certs.sh` locally; `cert-manager` in production |
| **Backend Pod readiness or DB health** | `HTTPRoute` `Accepted=True` and `ResolvedRefs=True` only validate Service/ReferenceGrant resolution, not Pod `/readyz` or DB health. | `EndpointSlice` + `kubelet` readiness probes |
| **L3/L4 Pod isolation** | `ReferenceGrant` governs Gateway API object references, not direct Pod-to-Pod IP traffic. | `NetworkPolicy` + enforcing CNI (Stage 8 Calico) |

## Diagnosing Gateway API failures

| Symptom | Status / Layer | First command to run | Fix |
|---|---|---|---|
| `the server doesn't have a resource type "gateway"` | CRDs missing | `kubectl get crd \| grep gateway.networking` | Apply `00-envoy-gateway-install.yaml` with `kubectl apply --server-side`. |
| `Gateway` has no `ADDRESS` | `LoadBalancer` IPAM | `kubectl get svc -n envoy-gateway-system` | Check MetalLB `controller` and `IPAddressPool` (`apollo-pool`). |
| Listener `ResolvedRefs=False` (`InvalidCertificateRef`) | Missing/bad TLS Secret | `kubectl describe gateway apollo-gateway -n apollo-airlines-apps` | Recreate `apollo-tls-secret` in `apollo-airlines-apps` via `generate-certs.sh`. |
| Route `Accepted=False` (`NotAllowedByListeners`) | Attachment policy | `kubectl describe httproute <name> -n <ns>` | Match `parentRefs.namespace` and check `Gateway` `allowedRoutes`. |
| Route `ResolvedRefs=False` (`RefNotPermitted`) | Cross-ns backend grant | `kubectl get referencegrant -A` | Apply `01a-referencegrant.yaml` in the target Service's namespace. |
| Route `ResolvedRefs=False` (`BackendNotFound`) | Wrong Service name or port | `kubectl describe httproute <name> -n <ns>` | Align `backendRefs[].name` and `port` with the target `Service`. |
| `HTTP/1.1 404 Not Found` from Envoy | Host/path mismatch | `kubectl get httproute -A` | Verify `HTTPRoute.spec.hostnames` and `matches` rules. |
| `HTTP/1.1 500` / `503` while conditions are `True` | Empty `EndpointSlice` | `kubectl get endpointslice -n <ns> -l kubernetes.io/service-name=<svc>` | Debug Service selector and backend Pod `/readyz` probes. |

## Common misconceptions

- **"`Accepted=True` means requests will succeed."** False. `Accepted` confirms listener attachment; a wrong backend port or missing `ReferenceGrant` reports `ResolvedRefs=False` even while `Accepted=True`.
- **"`ReferenceGrant` controls whether an `HTTPRoute` can attach to a `Gateway`."** False. Attachment is controlled by `Gateway.spec.listeners[].allowedRoutes`; `ReferenceGrant` only authorizes cross-namespace `backendRefs`.
- **"Adding a Route restarts the Envoy proxy Pods."** False. Envoy Gateway translates Route changes into Envoy xDS (LDS/RDS/CDS/EDS) and streams them to running Envoy Pods with zero Pod restarts.
- **"`EnvoyProxy` is a standard Gateway API object."** False. `EnvoyProxy` (`gateway.envoyproxy.io/v1alpha1`) is an Envoy Gateway implementation extension; other Gateway API controllers define their own infrastructure parameter CRDs.
- **"A Gateway is a running proxy."** False. A `Gateway` is API state in `etcd`; the running proxy is the controller-managed Deployment in `envoy-gateway-system`.

## Check your understanding

<details>
<summary>1. Why does <code>apollo-gateway</code> report <code>http attached=8</code> and <code>https attached=7</code> when all 8 <code>HTTPRoute</code>s are healthy?</summary>

Routes `02`–`08` omit `sectionName` in `parentRefs`, so they attach to both the `http` (`:80`) and `https` (`:443`) listeners. `09-httproute-https-redirect.yaml` (`https-redirect`) sets `sectionName: http` so it binds exclusively to `:80` to issue `301` redirects to `https://`.
</details>

<details>
<summary>2. A route in <code>apollo-airlines-ui</code> attaches to <code>apollo-gateway</code> in <code>apollo-airlines-apps</code>, while a separate route in <code>apollo-airlines-apps</code> forwards to <code>Service/frontend</code> in <code>apollo-airlines-ui</code>. Which one requires a <code>ReferenceGrant</code>?</summary>

Only the second (`08-httproute-cross-ns-refgrant.yaml`), because its `backendRefs` crosses from `apollo-airlines-apps` into `apollo-airlines-ui`. `07-httproute-frontend.yaml` lives in `apollo-airlines-ui` and targets `Service/frontend` in its own namespace, so its cross-namespace `parentRef` needs `allowedRoutes` permission on the Gateway, not a `ReferenceGrant`.
</details>

<details>
<summary>3. You delete <code>apollo-tls-secret</code> in <code>apollo-airlines-apps</code> while Envoy Gateway is running. How does Envoy Gateway's failure signal differ from Traefik Ingress?</summary>

Traefik Ingress falls back silently to `TRAEFIK DEFAULT CERT` with no error condition on the `Ingress` status. Envoy Gateway reports `ResolvedRefs=False` (`InvalidCertificateRef`) directly on the `Gateway`'s `https` listener status, while the `:80` `http` listener continues serving HTTP 200.
</details>

<details>
<summary>4. You inspect the running Envoy proxy Pod's static <code>--config-yaml</code> and see only listener <code>19001</code>, yet <code>curl</code> succeeds on port <code>80</code>. Why?</summary>

`19001` is the static admin/stats listener in the Envoy bootstrap config. Data-plane listeners (`:80` / `:443`) are pushed dynamically over the bidirectional xDS **LDS (Listener Discovery Service)** stream after Envoy connects to the `envoy-gateway` controller.
</details>

You now have the full Stage 2 networking progression from Pod CNI and `ClusterIP` to MetalLB and Envoy Gateway (`05-envoy-gateway`), which remains the canonical edge stack from Stage 3 onward. Continue to [Stage 2 walkthrough](../../stage-2) or move into [Stage 3: Mission Data](../../stage-3) to add persistent storage for Apollo's databases and Redis.

## References

- [Kubernetes Documentation: Gateway API](https://kubernetes.io/docs/concepts/services-networking/gateway/)
- [Gateway API Specification: API Overview & Resource Model](https://gateway-api.sigs.k8s.io/concepts/api-overview/)
- [Gateway API Specification: ReferenceGrant](https://gateway-api.sigs.k8s.io/api-types/referencegrant/)
- [Gateway API Specification: Migrating from Ingress](https://gateway-api.sigs.k8s.io/guides/getting-started/migrating-from-ingress/)
- [Envoy Gateway Documentation](https://gateway.envoyproxy.io/docs/)

---
title: "DNS and namespaces"
description: "Search domains make short names work only within a namespace; qualify names across namespaces."
---

# DNS and namespaces

*Stage 2 · Guidance*

:::info[What you will learn]
- How CoreDNS and `kubelet`-generated `/etc/resolv.conf` search lists turn short Service names into FQDNs inside a cluster.
- Exactly how `options ndots:5` controls resolver search-path expansion—and why it causes extra `NXDOMAIN` lookups for cross-namespace and external domains.
- Why splitting Apollo Airlines into `apollo-airlines-apps` and `apollo-airlines-ui` changes DNS behavior, ConfigMap/Secret boundaries, and Service selector scope.
- How to inspect `/etc/resolv.conf`, reproduce a cross-namespace `NXDOMAIN` failure from `curl-client`, and resolve it with qualified names.
:::

## Why splitting namespaces breaks bare Service names

In Stage 1 (`apollo-airlines`), all 10 workloads shared a single namespace. Every application called `http://identity:8080` or `http://flight:8081` using a bare Service name, and resolution succeeded everywhere.

In Stage 2, Apollo Airlines splits into two namespaces (`stages/stage2/k8s/config/00-namespaces.yaml`):

- `apollo-airlines-apps`: `identity`, `flight`, `booking`, `search`, `notification`, three PostgreSQL databases, and `redis`.
- `apollo-airlines-ui`: `frontend` (and the `curl-client` diagnostic Pod in substage 1).

Immediately, a call to `http://identity:8080` works from `booking` (`apollo-airlines-apps`) but fails with `Could not resolve host: identity` (`NXDOMAIN`) from `curl-client` (`apollo-airlines-ui`). Nothing about the `identity` Service changed; what changed is the caller's namespace and the DNS search list injected into the caller's container.

## Under the hood: CoreDNS, `/etc/resolv.conf`, and `ndots:5`

### 1. How CoreDNS publishes Service records

Kubernetes runs **CoreDNS** as a `Deployment` in `kube-system`, fronted by the `kube-dns` ClusterIP Service (typically `10.96.0.10` in Apollo's `10.96.0.0/16` service subnet). CoreDNS runs the `kubernetes` plugin, which watches `Service` and `EndpointSlice` objects in the API server and synthesizes DNS records dynamically:

- **ClusterIP Service:** `<service>.<namespace>.svc.cluster.local` → `A` record containing the Service's `ClusterIP`.
- **Headless Service (`clusterIP: None`, introduced in Stage 3):** `<service>.<namespace>.svc.cluster.local` → multiple `A` records, one per ready Pod IP, plus `<pod-hostname>.<service>.<namespace>.svc.cluster.local` for StatefulSet members.

### 2. What `kubelet` writes to `/etc/resolv.conf`

Unless a Pod overrides `spec.dnsPolicy`, Kubernetes defaults to `ClusterFirst`. When `kubelet` starts a container in `apollo-airlines-ui`, it mounts a generated `/etc/resolv.conf`:

```text
search apollo-airlines-ui.svc.cluster.local svc.cluster.local cluster.local
nameserver 10.96.0.10
options ndots:5
```

For a Pod in `apollo-airlines-apps`, the first search domain changes to `apollo-airlines-apps.svc.cluster.local`.

### 3. How `ndots:5` drives search-path expansion

The `options ndots:5` directive instructs the container's stub resolver (glibc or musl) as follows:

> If the requested hostname contains **fewer than 5 dots** (and does not end with a trailing dot `.`), treat it as a relative name and try appending every domain in `search` in order **before** querying the name as an absolute FQDN.

Trace what happens from `curl-client` in `apollo-airlines-ui`:

| Queried name | Dot count | Resolution sequence sent to CoreDNS (`10.96.0.10`) | Result |
|---|---:|---|---|
| `identity` | 0 (`< 5`) | 1. `identity.apollo-airlines-ui.svc.cluster.local` (`NXDOMAIN`)<br/>2. `identity.svc.cluster.local` (`NXDOMAIN`)<br/>3. `identity.cluster.local` (`NXDOMAIN`)<br/>4. `identity` (`NXDOMAIN`) | **Fails (`NXDOMAIN`)** after 4 lookups |
| `identity.apollo-airlines-apps` | 1 (`< 5`) | 1. `identity.apollo-airlines-apps.apollo-airlines-ui.svc.cluster.local` (`NXDOMAIN`)<br/>2. `identity.apollo-airlines-apps.svc.cluster.local` (**HIT**) | **Resolves** on lookup #2 |
| `identity.apollo-airlines-apps.svc.cluster.local` | 4 (`< 5`) | 1–3. Search-domain suffixes (`NXDOMAIN`)<br/>4. `identity.apollo-airlines-apps.svc.cluster.local` (**HIT**) | **Resolves** on lookup #4 |
| `identity.apollo-airlines-apps.svc.cluster.local.` | trailing `.` | 1. `identity.apollo-airlines-apps.svc.cluster.local.` (**HIT**) | **Resolves** on lookup #1 (no search expansion) |

<FlowStepper
  title="Cross-Namespace CoreDNS Search Order (ndots:5)"
  subtitle="Why querying bare 'identity' from apollo-airlines-ui fails with NXDOMAIN, while 'identity.apollo-airlines-apps' resolves on the second search suffix."
  viewBox="0 0 760 230"
  nodes={[
    {id: "client", label: "curl-client Pod", sublabel: "ns: apollo-airlines-ui", x: 105, y: 115, width: 155, height: 68, tone: "edge"},
    {id: "ns-local", label: "Search #1 (.ui.svc)", sublabel: "*.apollo-airlines-ui.svc.cluster.local", x: 350, y: 50, width: 230, height: 58, tone: "warn"},
    {id: "svc-local", label: "Search #2 (.svc.cluster)", sublabel: "*.svc.cluster.local -> CoreDNS 10.96.0.10", x: 350, y: 180, width: 230, height: 58, tone: "control"},
    {id: "result", label: "ClusterIP Hit", sublabel: "10.96.x.y (identity.apollo-airlines-apps)", x: 635, y: 115, width: 190, height: 68, tone: "workload"},
  ]}
  edges={[
    {id: "e-case1-a", from: "client", to: "ns-local", label: "Case 1: 'identity'", tone: "danger"},
    {id: "e-case1-b", from: "ns-local", to: "svc-local", label: "NXDOMAIN -> keep walking", dashed: true, tone: "danger"},
    {id: "e-case2-a", from: "client", to: "svc-local", label: "Case 2: 'identity.apollo-airlines-apps'", tone: "control"},
    {id: "e-case2-hit", from: "svc-local", to: "result", label: "A? 10.96.x.y", tone: "workload"},
  ]}
  steps={[
    {
      title: "1. Bare 'identity' triggers Case 1 (< 5 dots -> search list)",
      badge: "Case 1 · Fails",
      description: "From apollo-airlines-ui, 'identity' has 0 dots (< ndots:5), so CoreDNS first queries identity.apollo-airlines-ui.svc.cluster.local and returns NXDOMAIN.",
      activeNodes: ["client", "ns-local"],
      activeEdges: ["e-case1-a"],
    },
    {
      title: "2. Remaining search suffixes all return NXDOMAIN",
      badge: "4 lookups · NXDOMAIN",
      description: "The resolver appends identity.svc.cluster.local, identity.cluster.local, and bare identity — all return NXDOMAIN because identity lives in apollo-airlines-apps, so the client fails.",
      activeNodes: ["ns-local", "svc-local", "client"],
      activeEdges: ["e-case1-b"],
    },
    {
      title: "3. 'identity.apollo-airlines-apps' (1 dot < 5) enters search #2",
      badge: "Case 2 · Cross-ns",
      description: "First lookup under .apollo-airlines-ui.svc.cluster.local misses (NXDOMAIN), then search suffix #2 queries identity.apollo-airlines-apps.svc.cluster.local.",
      activeNodes: ["client", "svc-local"],
      activeEdges: ["e-case2-a"],
    },
    {
      title: "4. CoreDNS returns the target ClusterIP 10.96.x.y",
      badge: "Resolved",
      description: "CoreDNS matches Service identity in namespace apollo-airlines-apps and returns its ClusterIP immediately.",
      activeNodes: ["svc-local", "result"],
      activeEdges: ["e-case2-hit"],
    },
  ]}
/>

:::tip[External domains and `ndots:5` overhead]
Notice a subtle consequence of `ndots:5`: an external hostname like `api.example.com` has only 2 dots (`< 5`). Every uncached lookup for `api.example.com` first sends 3 doomed internal queries (`api.example.com.apollo-airlines-apps.svc.cluster.local`, etc.) to CoreDNS before forwarding `api.example.com` upstream. High-throughput services calling external APIs mitigate this by appending a trailing dot (`api.example.com.`), tuning `dnsConfig.options` (`ndots: "2"`), or running `NodeLocal DNSCache`.
:::

To inspect the Pod DNS fields directly against the cluster schema:

```bash
kubectl explain pod.spec.dnsPolicy
kubectl explain pod.spec.dnsConfig
```

- `ClusterFirst` (default): injects `10.96.0.10` (`kube-dns`) and the three search domains above.
- `ClusterFirstWithHostNet`: required for `hostNetwork: true` Pods that still need CoreDNS resolution instead of inheriting the node's `/etc/resolv.conf`.
- `Default`: inherits the node's host `/etc/resolv.conf` (bypassing CoreDNS).
- `None`: lets you specify custom `pod.spec.dnsConfig` (`nameservers`, `searches`, and `options` such as `[{name: "ndots", value: "2"}]`).

:::warning[What CoreDNS and Namespaces do NOT do]
- **CoreDNS does not check Pod health for `ClusterIP` Services:** CoreDNS publishes the `ClusterIP` `A` record as soon as the `Service` exists—even when `EndpointSlice` has `0` ready endpoints.
- **Namespaces do not block cross-namespace network packets:** A Pod in `apollo-airlines-ui` can still reach `identity.apollo-airlines-apps` (or any Pod IP in `10.244.0.0/16`) once it resolves the address.
- **`ClusterFirst` does not suppress `ndots:5` on FQDNs without a trailing dot:** `identity.apollo-airlines-apps.svc.cluster.local` has 4 dots (`< 5`), so stub resolvers still walk the search list unless a trailing `.` or `dnsConfig` is used.
:::

## What else a namespace scopes in Apollo

Namespaces do far more than prefix DNS search lists. They are hard API-level boundaries for configuration, secrets, selectors, and policies:

| Boundary | Behavior across namespaces | Apollo Stage 2 consequence |
|---|---|---|
| **ConfigMaps & Secrets** | Pods can only mount or reference ConfigMaps/Secrets in their **own** namespace. | `apollo-airlines-config` and `apollo-airlines-secrets` are created separately in `apollo-airlines-apps` and `apollo-airlines-ui`. |
| **Secret blast radius** | Separating namespaces prevents leaking unrelated credentials. | `apollo-airlines-ui` holds **only** `JWT_SECRET`; `POSTGRES_PASSWORD` exists only in `apollo-airlines-apps`. |
| **Service selectors** | A `Service` selector matches Pods only inside the same namespace. | A Service in `apollo-airlines-ui` cannot select `flight` Pods in `apollo-airlines-apps`. |
| **Cross-namespace routing** | Gateway API blocks cross-namespace backend references by default. | Routing from the Gateway in `apollo-airlines-apps` to `frontend` in `apollo-airlines-ui` requires an explicit `ReferenceGrant` ([Gateway API](./gateway-api)). |
| **RBAC, Quotas, NetworkPolicy** | `Role`, `ResourceQuota`, `LimitRange`, and `NetworkPolicy` are all namespaced. | `LimitRange`/`ResourceQuota` arrive in Stage 4; `stages/stage2/` contains **no** `k8s/networkpolicies/` directory (`NetworkPolicy` labs and Calico enforcement are deferred to Stage 8). |

## Annotated manifest walkthrough

*Sources: `stages/stage2/k8s/config/configmap.yaml` and `stages/stage2/k8s/config/secrets.yaml`*

```yaml
# stages/stage2/k8s/config/configmap.yaml (trimmed — omits NS_*, PORT_*, and *_DB keys)
apiVersion: v1
kind: ConfigMap
metadata:
  name: apollo-airlines-config
  namespace: apollo-airlines-apps
data:
  # Same-namespace backend-to-backend calls can use short names
  FLIGHT_SERVICE_URL: "http://flight:8081"
  IDENTITY_SERVICE_URL: "http://identity:8080"
  NOTIFICATION_SERVICE_URL: "http://notification:8084"
  REDIS_URL: "redis://redis:6379"
---
apiVersion: v1
kind: ConfigMap
metadata:
  name: apollo-airlines-config
  namespace: apollo-airlines-ui
data:
  # Cross-namespace references must qualify at least <service>.<namespace>
  VITE_IDENTITY_URL: "http://identity.apollo-airlines-apps.svc.cluster.local:8080"
  VITE_FLIGHT_URL: "http://flight.apollo-airlines-apps.svc.cluster.local:8081"
  VITE_BOOKING_URL: "http://booking.apollo-airlines-apps.svc.cluster.local:8082"
  VITE_SEARCH_URL: "http://search.apollo-airlines-apps.svc.cluster.local:8083"
```

Note that Vite bakes `VITE_*` variables into the static `frontend` NGINX bundle during `docker build` (`stages/stage2/scripts/build-images.sh` sets `${SCHEME}://<svc>.apollo.local` for browser access), whereas `configmap.yaml` documents the internal cross-namespace DNS contract (`<svc>.apollo-airlines-apps.svc.cluster.local`).

And observe the Secret isolation in `stages/stage2/k8s/config/secrets.yaml`:

```yaml
# stages/stage2/k8s/config/secrets.yaml
apiVersion: v1
kind: Secret
metadata:
  name: apollo-airlines-secrets
  namespace: apollo-airlines-apps
type: Opaque
stringData:
  POSTGRES_PASSWORD: "postgres"                                # Present ONLY in apps namespace
  JWT_SECRET: "apollo11-super-secret-jwt-key-for-development"
---
apiVersion: v1
kind: Secret
metadata:
  name: apollo-airlines-secrets
  namespace: apollo-airlines-ui
type: Opaque
stringData:
  JWT_SECRET: "apollo11-super-secret-jwt-key-for-development"  # UI namespace has no DB password
```

## Hands-on lab: inspect, break, recover

Ensure Stage 2 substage 1 (or higher) is deployed, including `curl-client` (`stages/stage2/k8s/substages/01-internal-dns/curl-client.yaml`).

### 1. Inspect: compare `/etc/resolv.conf` across namespaces

Check CoreDNS and compare the resolver configuration injected into Pods in both namespaces:

```bash
kubectl get svc,pods -n kube-system -l k8s-app=kube-dns
kubectl exec -n apollo-airlines-apps deploy/booking -- cat /etc/resolv.conf
kubectl exec -n apollo-airlines-ui curl-client -- cat /etc/resolv.conf
```

Expected output:

```text
NAME               TYPE        CLUSTER-IP   EXTERNAL-IP   PORT(S)                  AGE
service/kube-dns   ClusterIP   10.96.0.10   <none>        53/UDP,53/TCP,9153/TCP   25m

NAME                           READY   STATUS    RESTARTS   AGE
pod/coredns-5dd5756b68-4j9kp   1/1     Running   0          25m
pod/coredns-5dd5756b68-9m2vx   1/1     Running   0          25m

# Inside booking (apollo-airlines-apps):
search apollo-airlines-apps.svc.cluster.local svc.cluster.local cluster.local
nameserver 10.96.0.10
options ndots:5

# Inside curl-client (apollo-airlines-ui):
search apollo-airlines-ui.svc.cluster.local svc.cluster.local cluster.local
nameserver 10.96.0.10
options ndots:5
```

### 2. Break: trigger a cross-namespace short-name `NXDOMAIN`

Call `identity` using its unqualified short name from `curl-client` in `apollo-airlines-ui`:

```bash
kubectl exec -n apollo-airlines-ui curl-client -- curl -sS http://identity:8080/healthz
```

Expected output:

```text
curl: (6) Could not resolve host: identity
```

Exit code `6` is a pure DNS resolution failure—no TCP SYN packet was ever sent.

### 3. Recover: qualify the name across namespaces

Call the same Service using `<service>.<namespace>` and the full FQDN:

```bash
kubectl exec -n apollo-airlines-ui curl-client -- curl -sS http://identity.apollo-airlines-apps:8080/healthz
kubectl exec -n apollo-airlines-ui curl-client -- curl -sS http://identity.apollo-airlines-apps.svc.cluster.local.:8080/healthz
```

Expected output (both commands):

```text
{"status":"ok"}
```

## Troubleshooting and failure modes

| Symptom | Root cause | Diagnostic command | Fix |
|---|---|---|---|
| `curl: (6) Could not resolve host: <svc>` from another namespace | Caller used a short name without `<namespace>`, so search list looked in caller's own namespace | `kubectl exec <pod> -n <ns> -- cat /etc/resolv.conf` | Qualify the target as `<svc>.<target-ns>` or `<svc>.<target-ns>.svc.cluster.local.`. |
| DNS resolves to a `ClusterIP`, but HTTP request times out or returns `Connection refused` | DNS is working; failure is on the Service/Pod data path (empty `EndpointSlice` or wrong `targetPort`) | `kubectl get endpointslice -n <ns> -l kubernetes.io/service-name=<svc>` | Debug Pod readiness and Service selector ([Service control and data paths](./service-control-and-data-paths)). |
| All DNS queries (internal and external) time out after 5 seconds | CoreDNS Pods are not running, or `kube-dns` Service has no ready endpoints | `kubectl get pods,endpointslice -n kube-system -l k8s-app=kube-dns` | Inspect CoreDNS logs (`kubectl logs -n kube-system -l k8s-app=kube-dns`) and repair CoreDNS. |
| High DNS latency or intermittent timeouts on external API calls | `ndots:5` multiplying external lookups by 4x–5x, or `conntrack` UDP table pressure on CoreDNS | `kubectl logs -n kube-system -l k8s-app=kube-dns` | Append trailing `.` to external FQDNs, lower `ndots` via `pod.spec.dnsConfig`, or enable NodeLocal DNSCache. |

## Common misconceptions

- **"If DNS resolves, the Service is healthy."** False. CoreDNS returns a ClusterIP Service's `A` record as soon as the `Service` object exists—even when the Deployment has `0` replicas and the `EndpointSlice` is completely empty.
- **"Namespaces create network firewalls between Pods."** False. As you just proved with `curl-client`, `apollo-airlines-ui` reached `identity.apollo-airlines-apps` immediately once it knew the qualified name. Namespaces scope DNS search domains and API objects, not L3 packet filtering.
- **"Writing `identity.apollo-airlines-apps.svc.cluster.local` (without a trailing dot) skips search-domain expansion."** False. Count the dots: `identity.apollo-airlines-apps.svc.cluster.local` has **4** dots, which is still strictly less than `ndots:5`. Without the trailing dot (`.`), the resolver still tries all three search suffixes first before succeeding on the 4th query.

## Check your understanding

<details>
<summary>1. A Pod in <code>apollo-airlines-ui</code> queries <code>flight.apollo-airlines-apps</code>. How many DNS queries does its stub resolver send to CoreDNS before receiving the <code>ClusterIP</code>?</summary>

Two queries. Because `flight.apollo-airlines-apps` contains 1 dot (`< 5`), the resolver first tries `flight.apollo-airlines-apps.apollo-airlines-ui.svc.cluster.local` (gets `NXDOMAIN`), then tries the second search entry `flight.apollo-airlines-apps.svc.cluster.local` (gets the `ClusterIP`).
</details>

<details>
<summary>2. You move <code>booking</code>'s ConfigMap from <code>apollo-airlines-apps</code> into a new namespace <code>apollo-airlines-shared</code> and point <code>booking</code>'s <code>configMapKeyRef</code> to it. Why does <code>booking</code> fail to start?</summary>

`ConfigMap` and `Secret` references in a Pod spec cannot cross namespace boundaries. `kubelet` looks for the named `ConfigMap` only inside `booking`'s own namespace (`apollo-airlines-apps`) and fails with `CreateContainerConfigError`.
</details>

<details>
<summary>3. Why does <code>stages/stage2/k8s/config/secrets.yaml</code> define <code>apollo-airlines-secrets</code> twice—once in <code>apollo-airlines-apps</code> and once in <code>apollo-airlines-ui</code>—instead of sharing one Secret?</summary>

Two reasons: first, Kubernetes does not allow Pods in `apollo-airlines-ui` to mount a Secret from `apollo-airlines-apps`; second, splitting the Secret lets Apollo follow least privilege so `POSTGRES_PASSWORD` is never present in `apollo-airlines-ui`, where the frontend has no legitimate need for database credentials.
</details>

<details>
<summary>4. A Go microservice in <code>apollo-airlines-apps</code> calls <code>https://payments.example.com</code> thousands of times per second and CoreDNS CPU spikes. Why is CoreDNS seeing 4x the expected query rate, and what is the simplest fix?</summary>

`payments.example.com` has only 2 dots (`< ndots:5`), so every uncached lookup triggers 3 internal search-domain queries (`payments.example.com.apollo-airlines-apps.svc.cluster.local`, `payments.example.com.svc.cluster.local`, `payments.example.com.cluster.local`) before querying `payments.example.com` upstream. Setting `spec.dnsConfig.options: [{name: ndots, value: "2"}]` on the Pod (or using a trailing dot where supported) eliminates the wasted internal queries.
</details>

CoreDNS and `ClusterIP` Services solve internal discovery across namespaces, but both `10.96.0.0/16` (Services) and `10.244.0.0/16` (Pods) remain unreachable from your laptop or an external browser. Continue to [NodePort and host port mapping](./nodeport) (Substage 2) and [LoadBalancer Services and MetalLB](./metallb-and-loadbalancer) (Substage 4) to trace how external packets cross into the cluster.

## References

- [Kubernetes Documentation: DNS for Services and Pods](https://kubernetes.io/docs/concepts/services-networking/dns-pod-service/)
- [Kubernetes Documentation: Namespaces](https://kubernetes.io/docs/concepts/overview/working-with-objects/namespaces/)
- [CoreDNS Kubernetes Plugin Documentation](https://coredns.io/plugins/kubernetes/)

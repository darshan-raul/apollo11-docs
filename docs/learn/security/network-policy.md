---
title: "NetworkPolicy"
description: "Default-deny, allow lists, and why the CNI must enforce policy."
---

# NetworkPolicy

*Command Module · Planned*

:::note[Conceptual chapter · Stage 8 planned]
Apollo11's Stage 1–7 kind clusters run **kindnet**, which does **not** enforce `NetworkPolicy`. Stage 8 is planned to replace `kindnet` with **Calico** so isolation is genuinely enforced and testable. Commands below distinguish read-only checks on Stage 7 from planned Stage 8 verification.
:::

:::info[What you will learn]
- Why Kubernetes defaults to a flat, unrestricted Pod network—and what a compromised `frontend` Pod can reach in Stage 7.
- Why `NetworkPolicy` is strictly a control-plane intent object that does nothing without an enforcing CNI data plane (Calico / Cilium).
- Exact `NetworkPolicy` evaluation semantics: per-direction isolation (`Ingress` vs `Egress`), additive union across policies, and the critical YAML `AND` vs `OR` selector trap.
- How to implement the zero-trust pattern for Apollo Airlines (default-deny → DNS allow → explicit service flows) and prove **both** allowed and blocked paths.
:::

## Why namespace separation leaves booking-db exposed on kindnet

The Kubernetes network model guarantees that every Pod can reach every other Pod across every node without NAT (see [Pod network and CNI](../networking/pod-network-and-cni)). That flat topology makes Stages 1–7 simple to wire up, but it leaves zero east-west segmentation:

- `frontend` lives in `apollo-airlines-ui` and should only serve static SPA assets to Envoy Gateway. Yet in Stage 7, a compromised `frontend` container can open a direct TCP connection to `booking-db.apollo-airlines-apps.svc.cluster.local:5432`, `identity-db:5432`, or `redis:6379`.
- `notification` only needs `redis:6379`, yet it can freely connect to `booking-db:5432` or exfiltrate data to arbitrary internet IPs.
- Putting `frontend` in a separate namespace (`apollo-airlines-ui`) provides **API and RBAC grouping**, not network isolation—namespaces do not block network packets by themselves.

Stage 8 closes this gap by introducing **Calico** as the enforcing CNI and applying **default-deny + explicit allowlist** `NetworkPolicy` resources across `apollo-airlines-apps` and `apollo-airlines-ui`.

## How NetworkPolicy intent becomes node packet rules (kindnet vs. Calico)

A `NetworkPolicy` (`networking.k8s.io/v1`) separates **control-plane configuration** from **data-plane packet filtering**:

- **Control path:** `kube-apiserver` validates the `NetworkPolicy` schema and persists it in etcd regardless of which CNI plugin is installed.
- **Data path:** **Enforcement happens entirely inside the CNI daemon running on each node.** If the CNI ignores `NetworkPolicy` objects, packets cross virtual ethernet (`veth`) pairs unhindered.

<DefenseMatrix
  title="Planned Stage 8 Calico NetworkPolicy Enforcement Matrix"
  subtitle="Once Stage 8 replaces kindnet with Calico, default-deny policies isolate East-West Pod traffic—but still leave control-plane and legitimate app paths in scope."
  source={{
    label: "Pod-to-Pod / Egress Traffic Flow",
    detail: "Evaluated on node cali* veth interfaces by Calico Felix (iptables/eBPF)"
  }}
  rows={[
    {
      id: "ui-to-db",
      attempt: "frontend Pod -> booking-db:5432",
      attemptDetail: "Lateral DB access from compromised UI Pod",
      control: "Calico Default-Deny Ingress",
      mechanism: "DROP (no allow rule)",
      status: "blocked",
      explanation: "Only Pods matching app=booking in apollo-airlines-apps are permitted on port 5432. Calico drops packets from frontend at the veth interface."
    },
    {
      id: "egress-c2",
      attempt: "Compromised Pod -> external internet C2 IP",
      attemptDetail: "Outbound reverse shell or exfiltration",
      control: "Default-Deny Egress Policy",
      mechanism: "DROP egress (unless allowed)",
      status: "blocked",
      explanation: "Once a Pod is selected by an Egress policy, outbound connections not matching explicit allow rules (such as CoreDNS :53 or approved peers) are dropped."
    },
    {
      id: "egress-dns",
      attempt: "booking -> flight:8081 (when DNS egress omitted)",
      attemptDetail: "Policy allows :8081 but forgets UDP/TCP :53",
      control: "Default-Deny blocks CoreDNS",
      mechanism: "Allow kube-system :53 required",
      status: "blocked",
      explanation: "A classic outage trap: default-deny egress blocks DNS resolution to kube-dns unless UDP/TCP port 53 to kube-system is explicitly permitted."
    },
    {
      id: "kindnet-gap",
      attempt: "Any lateral traffic under Stages 1–7 kindnet",
      attemptDetail: "NetworkPolicy applied without policy-capable CNI",
      control: "NOT enforced by kindnet",
      mechanism: "Requires Calico / Cilium (Stage 8)",
      status: "exposed",
      explanation: "kube-apiserver stores NetworkPolicy YAML in etcd regardless of CNI, but kindnet ignores it completely—packets cross unhindered until Stage 8."
    },
    {
      id: "booking-sql",
      attempt: "Exploited booking -> booking-db:5432 (or leaked kubeconfig)",
      attemptDetail: "Uses an allowed network path or API credentials",
      control: "NOT blocked by NetworkPolicy",
      mechanism: "Needs app auth, RBAC & DB roles",
      status: "exposed",
      explanation: "NetworkPolicy operates at L3/L4 (IPs and ports). It cannot stop SQL injection over an allowed port or unauthorized kube-apiserver calls via a leaked kubeconfig."
    }
  ]}
/>

- **On `kindnet` (Stages 1–7):** No controller watches `NetworkPolicy` objects. `kubectl apply -f netpol.yaml` succeeds and `kubectl get netpol` lists it, giving a false sense of security while zero packets are dropped.
- **On Calico (Stage 8 target):** Kind is created with `networking.disableDefaultCNI: true`, and Calico's per-node agent (`calico-node` / Felix) watches Pods, Endpoints, Namespaces, and `NetworkPolicy` objects, compiling them into `iptables`/`nftables` or eBPF rules on every node's `cali*` veth interfaces.

### Core Evaluation Rules

Understanding four rules prevents 90% of `NetworkPolicy` outages:

1. **Non-isolated by default.** A Pod is unrestricted for `Ingress` until *at least one* `NetworkPolicy` in its namespace selects it with `policyTypes` containing `Ingress`. The same applies independently to `Egress`.
2. **Additive (union) only.** Once a Pod is selected by one or more policies for a direction, traffic is allowed if **any** matching policy allows it. Like RBAC, `NetworkPolicy` has **no deny rules**; you achieve denial by selecting all Pods with an empty allow list (default-deny), then adding separate allow policies.
3. **Stateful connections.** Allowing TCP ingress from `booking` to `booking-db:5432` automatically allows the return packets of that established TCP connection (via Linux `conntrack`). You do **not** need a separate egress rule on `booking-db` for reply traffic.
4. **Both ends must permit the flow.** If `apollo-airlines-apps` enforces default-deny on **both** `Ingress` and `Egress`, then for `booking` to reach `booking-db:5432`, `booking` needs an **egress** rule permitting `booking-db:5432` **and** `booking-db` needs an **ingress** rule permitting `booking` on port `5432`.

:::danger[The #1 YAML trap: `AND` vs `OR` in `from` / `to` peers]
Inside a `from:` or `to:` block, putting `namespaceSelector` and `podSelector` in the **same list item** means **AND** (must match both). Putting a leading hyphen `-` before `podSelector` makes it a **separate list item**, which means **OR** (any Pod in that namespace **OR** that Pod in the local namespace)—permitting unintended peer traffic!

```yaml
# CORRECT (AND): only Pods with app=envoy in namespace envoy-gateway-system
from:
  - namespaceSelector:
      matchLabels:
        kubernetes.io/metadata.name: envoy-gateway-system
    podSelector:
      matchLabels:
        gateway.envoyproxy.io/owning-gateway-name: apollo-gateway

# BUG (OR): ALL Pods in envoy-gateway-system OR matching Pods in local namespace!
from:
  - namespaceSelector:
      matchLabels:
        kubernetes.io/metadata.name: envoy-gateway-system
  - podSelector:           # <-- extra dash creates a second OR rule!
      matchLabels:
        gateway.envoyproxy.io/owning-gateway-name: apollo-gateway
```
:::

### Apollo Airlines Zero-Trust Traffic Matrix

Before writing policies, map every legitimate flow in Apollo Airlines so default-deny does not break the platform:

| Source | Destination | Port / Proto | Why Needed |
|---|---|---|---|
| All Pods in `apollo-airlines-apps` & `apollo-airlines-ui` | CoreDNS (`kube-system`, `k8s-app: kube-dns`) | `53/UDP`, `53/TCP` | Service name resolution (`flight`, `booking-db`, `otel-collector`) |
| Envoy Gateway data plane (`envoy-gateway-system`) | `frontend` (`apollo-airlines-ui`), `identity`, `flight`, `booking`, `search` | `3000`, `8080–8083/TCP` | External ingress via HTTPRoutes |
| `booking` | `flight:8081`, `identity:8080`, `notification:8084`, `booking-db:5432` | TCP | Flagship booking workflow + JWT/seat verification + DB |
| `identity` / `flight` | `identity-db:5432` / `flight-db:5432` | `5432/TCP` | Dedicated per-service PostgreSQL StatefulSets |
| `search` / `notification` | `flight:8081` (`search`), `redis:6379` (both) | TCP | Cache-aside search (Stage 7) and event fan-out |
| `identity`, `flight`, `booking`, `search`, `notification` | `otel-collector` (`apollo-observability`) | `4317/TCP` | OpenTelemetry gRPC trace export (`frontend` NGINX emits no OTLP traces) |
| `prometheus` (`apollo-observability`) | `identity`, `flight`, `booking`, `search`, `notification` | `8080–8084/TCP` | `/metrics` scraping (`ServiceMonitor` targets the 5 backends) |
| `blackbox-exporter` (`apollo-observability`) | `frontend:3000` (and backend/edge health endpoints) | `3000/TCP` | Synthetic HTTP readiness probes for `frontend` (`nginx`) |

### What `NetworkPolicy` and Namespaces do NOT do

| Mechanism | What it enforces | What it does **NOT** do |
|---|---|---|
| **`kubectl apply -f netpol.yaml`** | Persists a valid `NetworkPolicy` object into etcd | Does **not** drop a single packet on `kindnet` or any non-enforcing CNI |
| **`Namespace`** | Scopes API object names, RBAC, ResourceQuotas, and PSA labels | Does **not** isolate L3/L4 Pod-to-Pod TCP/UDP traffic |
| **`NetworkPolicy`** | Additive L3/L4 allowlists by Pod/Namespace selector, CIDR, and port | Has **no explicit `Deny` rule** and does **not** inspect L7 HTTP paths or JWT claims |
| **`Ingress`-only policies** | Restrict inbound connections reaching selected Pods | Do **not** prevent outbound lateral movement, metadata queries, or data exfiltration (`Egress` is required) |
| **Calico `NetworkPolicy`** | Compiles packet-header allow/drop rules in node `iptables`/`nftables`/eBPF | Does **not** encrypt Pod-to-Pod traffic in transit (encryption requires WireGuard or mTLS) |

## Building Apollo11's default-deny, DNS, and booking-db policies

### 1. Default-Deny All Ingress and Egress

```yaml
# Illustrative Stage 8 target — not yet in Apollo11
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: default-deny-all
  namespace: apollo-airlines-apps
spec:
  podSelector: {}                    # Selects EVERY Pod in apollo-airlines-apps
  policyTypes:
    - Ingress                        # Empty ingress list => deny all inbound traffic
    - Egress                         # Empty egress list => deny all outbound traffic
```

### 2. Allow DNS Egress (Mandatory Companion to Default-Deny Egress)

```yaml
# Illustrative Stage 8 target — not yet in Apollo11
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: allow-dns-egress
  namespace: apollo-airlines-apps
spec:
  podSelector: {}                    # Applies to all Pods in apollo-airlines-apps
  policyTypes:
    - Egress
  egress:
    - to:
        - namespaceSelector:
            matchLabels:
              kubernetes.io/metadata.name: kube-system  # Auto-set label since K8s 1.22
          podSelector:
            matchLabels:
              k8s-app: kube-dns      # CoreDNS Pods
      ports:
        - protocol: UDP
          port: 53                   # Standard DNS queries
        - protocol: TCP
          port: 53                   # Large DNS responses / fallback
```

### 3. Least-Privilege Database Access (`booking` → `booking-db`)

```yaml
# Illustrative Stage 8 target — not yet in Apollo11
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: allow-booking-to-booking-db
  namespace: apollo-airlines-apps
spec:
  podSelector:
    matchLabels:
      app: booking-db                # Isolates ingress to booking-db StatefulSet Pod
  policyTypes:
    - Ingress
  ingress:
    - from:
        - podSelector:
            matchLabels:
              app: booking           # Only booking Pods in the same namespace
        - podSelector:
            matchLabels:
              job-name: seed-booking-db  # Stage 3-7 Job name (SA is init-booking-db)
      ports:
        - protocol: TCP
          port: 5432                 # PostgreSQL port only
```

## Proving CNI status today and both allowed and blocked flows in Stage 8

### Inspecting the `NetworkPolicy` schema before applying policies

Use `kubectl api-resources`, `kubectl explain`, and `--dry-run=server` to inspect the `networking.k8s.io/v1` contract. Notice that `--dry-run=server` proves `kube-apiserver` accepts the schema—it does **not** prove the node CNI enforces it:

```bash
kubectl api-resources --api-group=networking.k8s.io
kubectl explain networkpolicy.spec
kubectl explain networkpolicy.spec.ingress.from
kubectl explain networkpolicy.spec.policyTypes

# Server-side schema check succeeds on BOTH kindnet and Calico
kubectl apply --dry-run=server -f - <<'EOF'
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: default-deny-all
  namespace: apollo-airlines-apps
spec:
  podSelector: {}
  policyTypes: ["Ingress", "Egress"]
EOF
```

### Read-only checks you can run on Stage 7 today

Confirm which CNI is running in your Stage 7 kind cluster (you will see `kindnet`, proving NetworkPolicies would not be enforced yet):

```bash
kubectl get pods -n kube-system -o wide | grep -E "kindnet|calico"
kubectl get networkpolicies -A
```

Expected output on Stage 7:

```text
kindnet-8x2kp   1/1   Running   0   42m   172.18.0.2   apollo11-control-plane   <none>
kindnet-m9q4t   1/1   Running   0   42m   172.18.0.3   apollo11-worker          <none>
No resources found
```

### Target verification for Stage 8 (planned)

A valid NetworkPolicy proof **always tests both sides**: a legitimate path must succeed, and a forbidden path must time out or be refused.

```bash
# Illustrative Stage 8 verification — target behavior on Calico cluster
# 1. Confirm Calico data plane is running
kubectl get pods -n calico-system

# 2. Allowed flow: booking -> flight Stage 4+ readiness endpoint (must return HTTP 200)
kubectl exec -n apollo-airlines-apps deploy/booking -- \
  wget -qO- --timeout=3 http://flight:8081/healthz/ready

# 3. Denied flow: frontend (ui ns) -> booking-db (apps ns) on TCP 5432 (must time out!)
kubectl exec -n apollo-airlines-ui deploy/frontend -- \
  nc -zv -w 3 booking-db.apollo-airlines-apps.svc.cluster.local 5432 2>&1 || true
```

Expected Stage 8 output:

```text
NAME                                       READY   STATUS    RESTARTS   AGE
calico-kube-controllers-6f8b7c9d4b-xk2pl   1/1     Running   0          15m
calico-node-7j4mw                          1/1     Running   0          15m
calico-node-p9r2n                          1/1     Running   0          15m
{"status":"ready"}
nc: booking-db.apollo-airlines-apps.svc.cluster.local (10.96.142.19:5432): Operation timed out
```

## Diagnosing silent policy ignores, DNS blackholes, and one-way rules

| Symptom / Error Message | Root Cause | Diagnostic Command | Fix |
|---|---|---|---|
| Applied `default-deny-all`, but `frontend` can still connect to `booking-db:5432` | Cluster uses `kindnet` (no policy engine) or `podSelector` label does not match the target Pod | `kubectl get pods -n kube-system` and `kubectl get pods -n apollo-airlines-apps --show-labels` | Recreate cluster with Calico CNI (`disableDefaultCNI: true`); verify `podSelector` matches exact Pod labels |
| After applying default-deny egress, all apps fail with `no such host` or `i/o timeout` on DNS | Missing `allow-dns-egress` policy for CoreDNS (`kube-system` UDP/TCP 53) | `kubectl exec -n apollo-airlines-apps deploy/booking -- nslookup flight` | Add an egress rule allowing UDP+TCP port `53` to `kube-system` / `k8s-app: kube-dns` |
| `booking` → `booking-db:5432` times out even though `allow-booking-to-booking-db` exists | `apollo-airlines-apps` also denies egress, and `booking` has no matching **egress** policy to `booking-db:5432` | `kubectl describe netpol -n apollo-airlines-apps` | Add the corresponding `Egress` rule for `app: booking` targeting `app: booking-db` port `5432` |
| Probes (`livenessProbe`/`readinessProbe`) fail after default-deny ingress? | Usually **no** (kubelet originates probes from the node IP, which Calico allows by default), unless a host-level policy blocks node traffic | `kubectl describe pod <pod> -n apollo-airlines-apps` | Check if the failure is actually the app's `/healthz/ready` (or `/readyz` alias) failing to reach Postgres/Redis due to missing **egress** rules |
| Envoy Gateway returns `503 Service Unavailable` after applying policies | `apollo-airlines-apps` / `apollo-airlines-ui` ingress policies did not allow traffic from `envoy-gateway-system` Pods | `kubectl get pods -n envoy-gateway-system --show-labels` | Add an `Ingress` rule matching `namespaceSelector: kubernetes.io/metadata.name: envoy-gateway-system` |

## NetworkPolicy misconceptions

- **"If `kubectl apply -f networkpolicy.yaml` succeeds, the cluster is enforcing it."** `kube-apiserver` always accepts valid `NetworkPolicy` objects even when the CNI (`kindnet`, `flannel`) ignores them completely. Always verify with a live negative test (`nc` / `curl` timeout).
- **"Namespaces isolate Pod network traffic automatically."** Namespaces scope Kubernetes API objects and RBAC, not L3/L4 packets. Without `NetworkPolicy`, `apollo-airlines-ui` Pods can reach every Pod IP in `apollo-airlines-apps`.
- **"Default-deny ingress is enough; I don't need egress rules."** Ingress rules stop lateral movement *into* a protected Pod, but without egress rules a compromised Pod can still scan internal services, hit cloud metadata endpoints (`169.254.169.254`), or exfiltrate data to external C2 servers.
- **"NetworkPolicy replaces JWT authentication or mTLS."** `NetworkPolicy` operates at L3/L4 (IPs and TCP/UDP ports). It cannot inspect HTTP paths, verify passenger JWTs, or encrypt traffic in transit. Defense-in-depth pairs NetworkPolicy with app-level auth (and optionally mTLS via Linkerd in Stage 10).

## Check Your Understanding

<details>
<summary>1. After applying <code>default-deny-all</code> (Ingress + Egress) and <code>allow-dns-egress</code> in <code>apollo-airlines-apps</code>, <code>booking</code>'s <code>/healthz/ready</code> probe starts returning <code>503</code>. Why did kubelet reach <code>/healthz/ready</code>, and why did <code>/healthz/ready</code> fail?</summary>

Kubelet probes originate from the host node, so Calico allows kubelet to reach `booking:8082/healthz/ready`. Inside `booking`, however, the `/healthz/ready` handler actively pings `booking-db:5432` (and downstream dependencies). Because `default-deny-all` blocked **Egress** from `booking` and no allow rule permitted `booking → booking-db:5432`, the DB health check timed out and `/healthz/ready` returned `503`.
</details>

<details>
<summary>2. You write an ingress rule on <code>booking-db</code> allowing <code>podSelector.matchLabels</code> for <code>app: booking</code>. Do you also need to write an egress rule on <code>booking-db</code> so PostgreSQL query results can return to <code>booking</code>?</summary>

No. Kubernetes `NetworkPolicy` is stateful (backed by Linux `conntrack`). Once the inbound TCP connection from `booking` to `booking-db:5432` is permitted, return packets on that established connection are automatically allowed without an explicit egress rule on `booking-db`.
</details>

<details>
<summary>3. Spot the security bug in this snippet intended to allow only Envoy Gateway Pods from <code>envoy-gateway-system</code> to reach <code>frontend</code>:</summary>

```yaml
ingress:
  - from:
      - namespaceSelector:
          matchLabels:
            kubernetes.io/metadata.name: envoy-gateway-system
      - podSelector:
          matchLabels:
            gateway.envoyproxy.io/owning-gateway-name: apollo-gateway
```

Because `podSelector` has its own leading `-`, the two selectors are evaluated as **OR**, not **AND**. This permits **every** Pod in `envoy-gateway-system` *and* any Pod labeled `gateway.envoyproxy.io/owning-gateway-name: apollo-gateway` in `apollo-airlines-ui`. Removing the `-` before `podSelector` merges them into a single **AND** peer selector.
</details>

<details>
<summary>4. Why does <code>ROADMAP.md</code> defer NetworkPolicies from Stage 2 to Stage 8?</summary>

Apollo11's Learner-First Lab Contract forbids claiming a concept is taught when it cannot be observed or broken/recovered live. Stages 1–7 use kind's default `kindnet` CNI, which ignores `NetworkPolicy` objects. Stage 8 switches to Calico specifically so learners can verify real packet drops and recovery.
</details>

## Where This Leads

With API identity (RBAC), Pod sandboxing (PSA + `securityContext`), and L3/L4 isolation (Calico `NetworkPolicy`) in place, two structural risks remain: plaintext credentials stored in Git/Helm values, and unverified container images pulled by mutable tags. The final security chapter, [Secrets and supply chain](./secrets-and-supply-chain), covers Vault, External Secrets Operator, Stakater Reloader, Trivy, and Cosign.

## References

- [Kubernetes Documentation: Network Policies](https://kubernetes.io/docs/concepts/services-networking/network-policies/)
- [Kubernetes Documentation: Declare Network Policy](https://kubernetes.io/docs/tasks/administer-cluster/declare-network-policy/)
- [Calico Documentation: Kubernetes Network Policy](https://docs.tigera.io/calico/latest/network-policy/get-started/kubernetes-policy/kubernetes-network-policy)
- [Stage 8 — Security Enforcement Roadmap](../../stage-8)

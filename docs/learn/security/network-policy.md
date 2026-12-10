---
title: "NetworkPolicy"
description: "Why Stages 1-7 are wide open, which CNIs enforce NetworkPolicy, Calico, default-deny patterns, and the DNS egress trap."
---

# NetworkPolicy

*Command Module · Planned*

:::warning[Planned module — design reference (standalone lab available)]
`Apollo11` Stages 1–7 ship **no `NetworkPolicy` objects**, so every Pod can reach every other Pod. Whether a policy you add is *enforced* depends on the CNI: kind v0.24.0+ ships `kindnet` with basic NetworkPolicy support, older kind releases ignore policies (check `kind version`). Planned Stage 8 switches the CNI to **Calico** for consistent enforcement, policy logging and cluster-wide policies, independent of the kind release.
:::

By default, Kubernetes gives every Pod a flat network: any Pod in any namespace can open a TCP connection to any other Pod. Putting `frontend` in `apollo-airlines-ui` and `booking-db` in `apollo-airlines-apps` organizes API objects and RBAC—it **does not block network traffic**. In Stage 7, a compromised `frontend` Pod can reach `booking-db:5432` directly.

## Control-plane spec vs. CNI enforcement

A `NetworkPolicy` manifest is just a declaration in `etcd`. Enforcement only happens when a policy-capable CNI agent on each node (such as **Calico Felix** or Cilium) programs kernel iptables/eBPF rules.

## The zero-trust rollout pattern

Never write ad-hoc allow rules first. Stage 8 follows three disciplined steps:

1. **Default-deny per namespace (`Ingress` and `Egress`):** Select `{}` (`podSelector: {}`) with both `Ingress` and `Egress` listed and empty rules—nothing enters or leaves a Pod unless explicitly permitted.
2. **Allow CoreDNS egress (`UDP/TCP 53`) everywhere:** Without an egress rule targeting `kube-system` CoreDNS on port `53`, every service name lookup (`flight`, `booking-db`, `redis`) silently times out—even if you allowed port `8081` to `flight`.
3. **Add narrow per-service allowlists:**
   - Only `Envoy Gateway` → `frontend:3000` and API backends (`identity:8080`, `flight:8081`, `booking:8082`, `search:8083`, `notification:8084`).
   - Only `booking` → `booking-db:5432` (`frontend` and `notification` are blocked from touching any database).
   - Only Prometheus → `/metrics` ports on scraped workloads.

### Inspecting CNI enforcement, illustrative policies, and TCP reachability

First check which CNI runs on your Stage 7 cluster today:

```bash
kubectl --context kind-apollo11 get pods -n kube-system
# Stage 7 kind runs kindnet-* (enforces NetworkPolicy only on kind v0.24.0+); Stage 8 plans calico-node-* instead
```

Planned Stage 8 baseline policies (default-deny ingress + egress, followed by CoreDNS port `53` egress):

```yaml
# Planned / Illustrative — not yet in Apollo11
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: default-deny-all
  namespace: apollo-airlines-apps
spec:
  podSelector: {}
  policyTypes: ["Ingress", "Egress"]
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: allow-dns-egress
  namespace: apollo-airlines-apps
spec:
  podSelector: {}
  policyTypes: ["Egress"]
  egress:
    - to:
        - namespaceSelector:
            matchLabels:
              kubernetes.io/metadata.name: kube-system
          podSelector:
            matchLabels:
              k8s-app: kube-dns
      ports:
        - protocol: UDP
          port: 53
        - protocol: TCP
          port: 53
```

To verify TCP isolation empirically from a container (or via `kubectl debug` when production images strip shells): today both succeed because no policy selects these Pods; under Stage 8 Calico, `frontend → booking-db:5432` times out while `booking → flight:8081` succeeds:

```bash
# Test TCP reachability to booking-db:5432 (nc from BusyBox/Alpine or a debug container)
kubectl --context kind-apollo11 exec -n apollo-airlines-ui deploy/frontend -- \
  nc -zv -w 3 booking-db.apollo-airlines-apps.svc.cluster.local 5432
kubectl --context kind-apollo11 exec -n apollo-airlines-apps deploy/booking -- \
  wget -qO- http://flight:8081/healthz/ready
# Or from a curl debug/ephemeral Pod: curl -fsS http://flight:8081/healthz/ready
```

Expected output on Stage 7 (no NetworkPolicy objects), excerpt:

```text
booking-db.apollo-airlines-apps.svc.cluster.local (10.96.x.x:5432) open
{"status":"ready"}
```

Both paths are open. The `frontend → booking-db` line is the lateral-movement path that Stage 8 must close.

:::tip[Operate it: standalone lab]
To see enforcement, build a Calico cluster and run default-deny, the DNS trap, a single allowed path and the AND/OR mistake: [Operate: NetworkPolicy with Calico](../../operate/network-policy-calico) (throwaway `apollo11-netpol` cluster).
:::

Watch the classic YAML trap inside `ingress:` / `egress:` rules:
- Two fields inside **one** array item (`- podSelector: ...` **AND** `namespaceSelector: ...` under the same `-`) means **AND** (must match both).
- Two separate `-` items mean **OR** (matches either).

### How selection and isolation combine

| Rule | Consequence in Apollo |
|---|---|
| A Pod is **isolated for a direction** (ingress or egress) as soon as *any* policy selecting it lists that direction in `policyTypes` | One egress policy on `booking` blocks all of booking's other egress, including DNS, until something allows it |
| Policies are **additive (union)**; there is no deny rule and no ordering | Adding a policy can only open traffic, never close it (on top of default-deny) |
| A flow needs **both ends** to allow it when both are isolated | `booking → booking-db` needs booking's egress *and* booking-db's ingress |
| `ports` are the **Pod's** container ports, not the Service's `port` | Allow `5432` on `booking-db`, `8081` on `flight`, the ports the containers listen on |
| Replies on an allowed connection are allowed automatically | No rule is needed for return traffic |

### Cloud metadata SSRF (`ipBlock`) & `kube-apiserver` egress gotcha

- **Block cloud instance metadata with `ipBlock`:** When a Pod needs outbound internet HTTPS egress (such as calling an external payment API), use `ipBlock.except` so a compromised workload cannot hit cloud metadata endpoints (`169.254.169.254/32`) to steal node IAM credentials:

```yaml
# Allow external TCP/443 while blocking cloud instance metadata SSRF
egress:
  - to:
      - ipBlock:
          cidr: 0.0.0.0/0
          except: ["169.254.169.254/32"]
    ports: [{protocol: TCP, port: 443}]
```

- **`kube-apiserver` egress gotcha:** Controllers running inside pods (ESO, Reloader, Alloy, Cert-Manager) talk to the Kubernetes API (`kubernetes.default.svc` on port `443`, which translates via `DNAT` to the control-plane host IP on port `6443` or `443`). Because the API server runs host-networked (not inside a regular Pod with labels), a standard `podSelector` rule cannot match it—allow the control-plane / API server CIDR via `ipBlock` (or CNI-specific `kube-apiserver` entity rules) whenever applying default-deny egress to a controller namespace.

### Apollo allow-list, written out (illustrative)

```yaml
# Planned / Illustrative — not yet in Apollo11
# 1. booking-db accepts only booking
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: { name: booking-db-from-booking, namespace: apollo-airlines-apps }
spec:
  podSelector: { matchLabels: { app: booking-db } }
  policyTypes: [Ingress]
  ingress:
    - from: [ { podSelector: { matchLabels: { app: booking } } } ]
      ports: [ { protocol: TCP, port: 5432 } ]
---
# 2. booking may reach its DB, identity, flight, notification and the OTel Collector
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: { name: booking-egress, namespace: apollo-airlines-apps }
spec:
  podSelector: { matchLabels: { app: booking } }
  policyTypes: [Egress]
  egress:
    - to: [ { podSelector: { matchLabels: { app: booking-db } } } ]
      ports: [ { protocol: TCP, port: 5432 } ]
    - to:
        - podSelector: { matchExpressions: [ { key: app, operator: In, values: [identity, flight, notification] } ] }
      ports: [ { protocol: TCP, port: 8080 }, { protocol: TCP, port: 8081 }, { protocol: TCP, port: 8084 } ]
    - to:
        - namespaceSelector: { matchLabels: { kubernetes.io/metadata.name: apollo-observability } }
          podSelector: { matchLabels: { app.kubernetes.io/name: otel-collector } }
      ports: [ { protocol: TCP, port: 4317 } ]
---
# 3. Backends accept the Gateway's Envoy proxies and Prometheus scrapes
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: { name: backends-from-edge-and-prometheus, namespace: apollo-airlines-apps }
spec:
  podSelector: { matchExpressions: [ { key: app, operator: In, values: [identity, flight, booking, search, notification] } ] }
  policyTypes: [Ingress]
  ingress:
    - from: [ { namespaceSelector: { matchLabels: { kubernetes.io/metadata.name: envoy-gateway-system } } } ]
    - from: [ { namespaceSelector: { matchLabels: { kubernetes.io/metadata.name: apollo-observability } } } ]
```

- **Flows that are easy to forget:**
  - DNS (above).
  - The OTel Collector on `4317`: traces stop silently, and bookings keep working.
  - Prometheus scrapes and Blackbox probes from `apollo-observability`: targets go `down`.
  - Service-to-service calls inside the namespace (identity ← booking, flight ← search).
  - Envoy proxies in `envoy-gateway-system`: the public site breaks.
- **What does *not* need a policy:** Alloy reads logs through the Kubernetes API (`pods/log`), not from the Pods. Probes come from the kubelet on the node, which most CNIs, Calico included, allow by default.
- Rule 3 allows *all* ports from those namespaces, a deliberate simplification. A stricter version adds `ports` per service.

### Diagnosing a blocked flow

| Symptom | Meaning | Next check |
|---|---|---|
| Connection **times out** (no `refused`) | Packets dropped: typical of NetworkPolicy | `kubectl get netpol -n <ns>`; which policies select the source and destination Pods? |
| `Name or service not known` / `bad address` | DNS egress blocked, not the target | `nslookup flight` from the source Pod |
| `Connection refused` | Policy allowed it; nothing listening, or wrong port | `kubectl get endpointslice`; container port |
| Works from one Pod, not another | Selector labels differ | `kubectl get pods --show-labels`; `kubectl describe netpol <name>` shows the parsed selectors |

With Calico, `calicoctl` and Calico's flow logs show which policy denied a packet. The Stage 8 plan includes "an allowed path works and a blocked path fails, both tested". Always test both directions, because a policy that blocks everything also "passes" the blocked-path test.

And always remember **what L3/L4 `NetworkPolicy` does not cover**: it filters IPs and ports, not HTTP paths/JWTs (L7) or packet encryption (mTLS).

<KnowledgeCheck
  title="Check your understanding"
  questions={[
    {
      question: "On an older kind release (before v0.24.0), why does a default-deny NetworkPolicy still allow frontend to reach booking-db:5432?",
      options: [
        "NetworkPolicy only works on NodePort Services.",
        "That kindnet version does not enforce NetworkPolicy rules; a policy-enforcing CNI (kind v0.24.0+ kindnet, or Calico) is required.",
        "Database traffic uses UDP."
      ],
      answer: 1,
      explanation: "Without a policy-enforcing CNI agent on the nodes, NetworkPolicy specs sit inert in the Kubernetes API."
    },
    {
      question: "You apply default-deny egress in apollo-airlines-apps and allow egress to flight on TCP 8081, yet booking fails to connect to http://flight:8081. What is missing?",
      options: [
        "Ingress TLS.",
        "Explicit egress permission on UDP/TCP port 53 to CoreDNS in kube-system.",
        "A LoadBalancer Service."
      ],
      answer: 1,
      explanation: "Default-deny egress blocks DNS resolution to CoreDNS unless port 53 is explicitly permitted."
    },
    {
      question: "In a NetworkPolicy 'from:' block, placing both namespaceSelector and podSelector under the same list dash ('-') creates which match?",
      options: [
        "Logical OR (either selector matches).",
        "Logical AND (both namespace and Pod labels must match).",
        "A syntax error."
      ],
      answer: 1,
      explanation: "Combining selectors in one list entry requires both to match; separate '-' list entries create OR logic."
    }
  ]}
/>

**Next chapter:** [Secrets and supply chain](./secrets-and-supply-chain)

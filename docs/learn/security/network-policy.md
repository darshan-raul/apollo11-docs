---
title: "NetworkPolicy"
description: "Why kindnet ignores NetworkPolicy, Calico enforcement, default-deny patterns, and the DNS egress trap."
---

# NetworkPolicy

*Command Module · Planned*

:::warning[Planned module — design reference (no runnable lab yet)]
`Apollo11` Stages 1–7 run **`kindnet`**, which **does not implement `NetworkPolicy`** (`NetworkPolicy` objects exist in the API, but no packet filtering runs on the nodes). Planned Stage 8 switches the CNI to **Calico** so isolation is genuinely enforced.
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
# Stage 7 kind runs kindnet-* (no NetworkPolicy enforcement); Stage 8 plans calico-node-* instead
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

To verify TCP isolation empirically from a container (or via `kubectl debug` when production images strip shells): today under `kindnet` both succeed; under Stage 8 Calico, `frontend → booking-db:5432` times out while `booking → flight:8081` succeeds:

```bash
# Test TCP reachability to booking-db:5432 (nc from BusyBox/Alpine or a debug container)
kubectl --context kind-apollo11 exec -n apollo-airlines-ui deploy/frontend -- \
  nc -zv -w 3 booking-db.apollo-airlines-apps.svc.cluster.local 5432
kubectl --context kind-apollo11 exec -n apollo-airlines-apps deploy/booking -- \
  wget -qO- http://flight:8081/healthz/ready
# Or from a curl debug/ephemeral Pod: curl -fsS http://flight:8081/healthz/ready
```

Watch the classic YAML trap inside `ingress:` / `egress:` rules:
- Two fields inside **one** array item (`- podSelector: ...` **AND** `namespaceSelector: ...` under the same `-`) means **AND** (must match both).
- Two separate `-` items mean **OR** (matches either).

And always remember **what L3/L4 `NetworkPolicy` does not cover**: it filters IPs and ports, not HTTP paths/JWTs (L7) or packet encryption (mTLS).

<KnowledgeCheck
  title="Check your understanding"
  questions={[
    {
      question: "Why does applying a default-deny NetworkPolicy on default kind (kindnet) still allow frontend to curl booking-db:5432?",
      options: [
        "NetworkPolicy only works on NodePort Services.",
        "kindnet does not enforce NetworkPolicy rules; a policy-enforcing CNI like Calico is required.",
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

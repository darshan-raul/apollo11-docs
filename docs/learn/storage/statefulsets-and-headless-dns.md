---
title: "StatefulSets and headless DNS"
description: "Understand stable database member names, replacement Pod identity, and why Apollo has both normal and headless Services."
---

# StatefulSets and headless DNS

*Stage 3 · Mission Data*

:::info[What you will learn]
- Explain the three architectural mismatches between a **Deployment** and a stateful database (shared volume template, random Pod identity, load-balanced virtual IP).
- Clarify when a database actually needs a **StatefulSet** versus when a single-replica Deployment or an Operator is appropriate.
- Trace how a **headless Service (`clusterIP: None`)** interacts with `spec.serviceName` and CoreDNS to publish per-Pod DNS A/AAAA records.
- Explain why each Apollo database has **two Services** (`identity-db` and `identity-db-headless`) targeting the same Pod.
- Understand why increasing `replicas: 2` on Apollo's StatefulSet does **not** create PostgreSQL replication.

**Prerequisites:** [Claims and provisioning](./claims-and-provisioning) and Stage 2 CoreDNS / Services.
:::

## Why a Deployment breaks multi-step database operations

[Claims and provisioning](./claims-and-provisioning) gives a Pod persistent storage that outlives it. Suppose you keep `identity-db` as a Kubernetes **Deployment** and swap its `emptyDir` for a single PVC named `pg-data-identity-db`. That works only for a single replica with `strategy.type: Recreate` — and breaks down as soon as you need rolling replacements, deterministic member identity, or multi-member topologies:

1. **Shared volume template:** Every Pod created by a Deployment's ReplicaSet inherits the exact same `spec.volumes` list. Under the default `RollingUpdate` strategy (`maxSurge: 1`), the new Pod tries to mount the same `ReadWriteOnce` PVC while the old Pod still holds it. If scheduled on another node, it blocks with `Multi-Attach error`; if scheduled on the same node, two PostgreSQL instances open the same `PGDATA` files concurrently.
2. **Ephemeral, random Pod names:** Deployment Pods receive ReplicaSet and random hash suffixes (e.g., `identity-db-69bc87df9b-v4q2x`). Neither humans nor replication peers can address "member 0" deterministically across replacements.
3. **Opaque load-balanced virtual IP:** A standard `ClusterIP` Service distributes TCP connections across all Ready endpoints via kube-proxy rules. A replication stream, primary election protocol, or diagnostic client cannot target a specific member through a virtual IP.

:::note[Do databases categorically require StatefulSets?]
No. A single-instance database *can* run in a Deployment with `replicas: 1`, `strategy.type: Recreate`, and a standalone PVC, and production PostgreSQL clusters frequently run via **Operators** (such as CloudNativePG) that manage Pods and PVCs directly without a StatefulSet. Apollo uses StatefulSets in Stage 3 because they provide the standard built-in Kubernetes primitives for per-member PVC generation, ordered lifecycle management, and stable per-Pod DNS.
:::

## How StatefulSet ordinals and headless Services bypass kube-proxy

A **StatefulSet** controller enforces three invariants for each zero-indexed member ordinal (`0, 1, ..., N-1`):

- **Deterministic Pod name:** `<statefulset-name>-<ordinal>` (e.g., `identity-db-0`). When deleted, the replacement reuses the exact same name — though it is still a **new Pod API object with a new `metadata.uid`**.
- **Dedicated PVC per ordinal:** Generated from `volumeClaimTemplates` as `<template-name>-<statefulset-name>-<ordinal>` (e.g., `pg-data-identity-db-0`), re-attached automatically on replacement.
- **Stable per-member DNS record:** Enabled by pairing `spec.serviceName` with a **headless Service** (`spec.clusterIP: None`).

### How headless Services bypass kube-proxy

A normal `ClusterIP` Service allocates a virtual IP (`10.96.x.x`), and CoreDNS returns a single A record pointing to that virtual IP. Packets sent to `10.96.x.x` are DNAT'd by kube-proxy (iptables/IPVS) to a backend Pod IP.

Setting `spec.clusterIP: None` disables virtual IP allocation and kube-proxy packet rewriting entirely. Instead, CoreDNS watches the Service's `EndpointSlice` objects and returns the **actual Pod IPs** directly in DNS responses:

<ComparisonView
  title="Ordinary ClusterIP Service vs. Headless Governing Service (clusterIP: None)"
  subtitle="Application queries use the stable ClusterIP VIP; StatefulSet peer discovery uses headless DNS straight to Pod identity IPs."
  left={{
    title: "Path 1: Ordinary ClusterIP Service",
    badge: "Virtual IP load-balanced",
    tone: "control",
    summary: "App DATABASE_URL connects to identity-db and lets kube-proxy forward to any Ready Pod.",
    points: [
      {label: "CoreDNS answer", value: "identity-db -> A 10.96.x.x (virtual ClusterIP)"},
      {label: "Packet forwarding", value: "kube-proxy (iptables/IPVS) DNATs 10.96.x.x -> 10.244.1.15:5432"},
      {label: "Best for", value: "Generic client reads/writes that should not hardcode a single Pod ordinal"},
    ],
    verdict: "Indirection via ClusterIP hides individual StatefulSet member identities behind one VIP.",
  }}
  right={{
    title: "Path 2: Headless Governing Service",
    badge: "Direct Pod IP (No VIP)",
    tone: "workload",
    summary: "clusterIP: None skips virtual IP allocation and publishes A records per ordinal Pod.",
    points: [
      {label: "CoreDNS answer", value: "identity-db-0.identity-db-headless -> A 10.244.1.15 directly"},
      {label: "Packet forwarding", value: "Direct Pod-to-Pod TCP connection — zero kube-proxy DNAT"},
      {label: "Best for", value: "Primary/replica elections, cluster peers, or targeting ordinal -0 / -1 explicitly"},
    ],
    verdict: "Stable DNS per ordinal gives stateful nodes predictable identity across restarts and reschedules.",
  }}
/>

When a StatefulSet sets `spec.serviceName: identity-db-headless`, the StatefulSet controller populates each Pod's `spec.hostname` (`identity-db-0`) and `spec.subdomain` (`identity-db-headless`). CoreDNS then synthesizes the per-member FQDN:

```text
identity-db-0 . identity-db-headless . apollo-airlines-apps . svc.cluster.local
│               │                      │                      │
spec.hostname   spec.subdomain         namespace              cluster domain
(Pod ordinal)   (governing Service)
```

Within `apollo-airlines-apps`, `identity-db-0.identity-db-headless` resolves directly to `identity-db-0`'s current Pod IP. By default (`publishNotReadyAddresses: false`), CoreDNS publishes a member's A record **only while the Pod's readiness probe passes**. If `identity-db-0` is replaced, its Pod IP changes and existing TCP connections drop; clients must re-resolve DNS and reconnect.

### Deployment vs. StatefulSet in Apollo

| Property | Deployment (`booking`, `flight`) | StatefulSet (`identity-db`, `booking-db`, `flight-db`, `redis`) |
|---|---|---|
| Pod naming | Random hash (`booking-7b8f9c-xk2p9`) | Deterministic ordinal (`booking-db-0`) |
| Replacement Pod UID | New UID | New UID (same name, new object) |
| Storage | Shared `spec.volumes` across all replicas | Dedicated PVC per ordinal via `volumeClaimTemplates` |
| Network identity | Virtual `ClusterIP` load-balanced across replicas | Direct per-Pod DNS via governing headless Service |
| Default rollout | Parallel / surging (`maxSurge: 25%`) | Ordered, one-at-a-time (`OrderedReady`) |

## What StatefulSets and headless Services do NOT do

| Primitive | What it does | What it does **NOT** do |
|---|---|---|
| **StatefulSet ordinal (`identity-db-0`)** | Preserves deterministic Pod name and PVC association across replacements | Does **not** preserve the Pod's `metadata.uid`, Pod IP, or open TCP sockets across Pod deletion |
| **StatefulSet `replicas: 2`** | Launches `identity-db-1` with a blank `pg-data-identity-db-1` PVC and its own DNS name | Does **not** configure PostgreSQL streaming replication, elect a primary, or prevent split-brain writes |
| **Headless Service (`clusterIP: None`)** | Skips virtual IP allocation and makes CoreDNS return Ready backend Pod IPs directly | Does **not** allocate a kube-proxy DNAT virtual IP or hide Pod IP churn from long-lived clients |
| **`publishNotReadyAddresses: false` (default)** | Publishes member DNS A records only after the Pod's readiness probe passes | Does **not** publish DNS records for unready starting Pods (set `true` only if peers must discover unready members) |

## Reading Apollo's dual-Service StatefulSet contract

Inspect the StatefulSet and headless Service schema fields directly against the cluster API, and practice scaffolding a headless Service with `--dry-run=client -o yaml`:

```bash
kubectl explain statefulset.spec.serviceName
kubectl explain service.spec.clusterIP
kubectl explain service.spec.publishNotReadyAddresses
kubectl create service clusterip identity-db-headless \
  --clusterip=None --tcp=5432:5432 -n apollo-airlines-apps --dry-run=client -o yaml
```

Each of Apollo's four stateful workloads (`identity-db`, `flight-db`, `booking-db`, `redis`) pairs a StatefulSet with **two** Services:

```yaml
# Excerpt from stages/stage3/k8s/apps/identity-db/identity-db-sts.yaml
apiVersion: apps/v1
kind: StatefulSet
metadata:
  name: identity-db
  namespace: apollo-airlines-apps
spec:
  # Must match the metadata.name of the headless Service in the same namespace.
  # Controls the Pod's spec.subdomain and per-member DNS FQDN.
  serviceName: identity-db-headless
  replicas: 1
  selector:
    matchLabels:
      app: identity-db
  template:
    metadata:
      labels:
        app: identity-db
        tier: data
```

```yaml
# stages/stage3/k8s/apps/identity-db/identity-db-svc-headless.yaml
apiVersion: v1
kind: Service
metadata:
  name: identity-db-headless
  namespace: apollo-airlines-apps
spec:
  type: ClusterIP
  # Disables virtual IP allocation; CoreDNS returns Pod IPs directly.
  clusterIP: None
  selector:
    app: identity-db
  ports:
    - port: 5432
      targetPort: 5432
```

```yaml
# stages/stage3/k8s/apps/identity-db/identity-db-svc.yaml
apiVersion: v1
kind: Service
metadata:
  name: identity-db
  namespace: apollo-airlines-apps
spec:
  # Ordinary virtual ClusterIP used by application DATABASE_URLs.
  type: ClusterIP
  selector:
    app: identity-db
  ports:
    - port: 5432
      targetPort: 5432
```

### Why Apollo keeps both Services

| Service / Record | Type | Resolves to | Consumer in Apollo |
|---|---|---|---|
| `identity-db` | Ordinary `ClusterIP` | Virtual IP (`10.96.x.x`) | `identity` Deployment (`DATABASE_URL=postgresql://...@identity-db:5432/identity`) |
| `identity-db-headless` | Headless (`clusterIP: None`) | List of all Ready Pod IPs (`10.244.x.x`) | StatefulSet governing contract; endpoint discovery |
| `identity-db-0.identity-db-headless` | Per-Pod A record | Exact IP of member `0` (`10.244.x.x`) | Direct per-member targeting (diagnostics, future replication peers) |

Application Deployments stay decoupled from database ordinals by connecting to `identity-db`, `flight-db`, `booking-db`, and `redis`. Meanwhile, the headless Service satisfies the StatefulSet API contract and establishes the per-member addressing model required by multi-node stateful systems.

:::danger[Scaling `replicas: 2` does NOT create a PostgreSQL cluster]
If you scale `identity-db` to `replicas: 2`, the StatefulSet controller launches `identity-db-1` with its own **blank** PVC (`pg-data-identity-db-1`). PostgreSQL does not automatically configure streaming replication between them. Worse, the ordinary `identity-db` ClusterIP Service will load-balance reads and writes across both independent databases, causing split-brain data inconsistency. Real PostgreSQL HA requires database-aware replication and failover (e.g., CloudNativePG or Patroni).
:::

To practice writing this dual-Service StatefulSet contract yourself before running `stages/stage3/scripts/apply.sh`, complete the `learner-work/stage3/` Author-Before-Bootstrap lab (`booking-db` `Deployment` → `StatefulSet` + `booking-db-headless` Service, validated with `bash learner-work/stage3/check.sh`).

## Lab: resolve headless DNS with getent hosts across Pod replacement

<LabCard
  title="Resolve Headless DNS Across StatefulSet Pod Replacement"
  badge="STAGE 3 LAB"
  directory="Apollo11/stages/stage3"
  command="kubectl exec -n apollo-airlines-apps deploy/identity -- getent hosts identity-db-0.identity-db-headless"
  environment="kind-apollo11 (namespace: apollo-airlines-apps)"
  duration="15 min"
  verify="identity-db-0.identity-db-headless updates from old Pod IP to new Pod IP once pg_isready passes."
  walkthroughTo="/docs/stage-3"
  walkthroughLabel="Open Stage 3 walkthrough →"
/>

### 1. Inspect both DNS records and compare against the Pod IP

Notice why this lab — and `stages/stage3/scripts/verify.sh` — runs `getent hosts` instead of `nslookup` or `dig`: the `identity` container is built on `python:3.12-slim`, which omits `nslookup` and `dig`, whereas `getent hosts` uses glibc's Name Service Switch (NSS) resolver and works in any minimal glibc image to resolve headless Services directly to Pod IPs.

Run lookups from inside `deploy/identity` for the virtual `ClusterIP` Service (`identity-db`), the governing headless Service (`identity-db-headless`, matching `verify.sh`), and the ordinal-specific FQDN (`identity-db-0.identity-db-headless`):

<TerminalOutput
  title="Compare ClusterIP vs. Headless DNS resolution"
  command={`kubectl get svc identity-db identity-db-headless -n apollo-airlines-apps
kubectl get pod identity-db-0 -n apollo-airlines-apps -o wide
kubectl exec -n apollo-airlines-apps deploy/identity -- getent hosts identity-db
kubectl exec -n apollo-airlines-apps deploy/identity -- getent hosts identity-db-headless
kubectl exec -n apollo-airlines-apps deploy/identity -- getent hosts identity-db-0.identity-db-headless`}
  output={`NAME                   TYPE        CLUSTER-IP     EXTERNAL-IP   PORT(S)    AGE
identity-db            ClusterIP   10.96.142.19   <none>        5432/TCP   10m
identity-db-headless   ClusterIP   None           <none>        5432/TCP   10m

NAME            READY   STATUS    RESTARTS   AGE   IP            NODE
identity-db-0   1/1     Running   0          10m   10.244.1.15   apollo11-worker

10.96.142.19    identity-db.apollo-airlines-apps.svc.cluster.local
10.244.1.15     identity-db-headless.apollo-airlines-apps.svc.cluster.local
10.244.1.15     identity-db-0.identity-db-headless.apollo-airlines-apps.svc.cluster.local`}
/>

`identity-db` resolves to the virtual `CLUSTER-IP` (`10.96.142.19`), whereas both `identity-db-headless` and `identity-db-0.identity-db-headless` resolve directly to `identity-db-0`'s Pod IP (`10.244.1.15`).

### 2. Break: observe DNS behavior during Pod replacement

Delete `identity-db-0` and immediately query the per-Pod DNS record while the replacement is starting, then again once it is Ready:

```bash
kubectl delete pod identity-db-0 -n apollo-airlines-apps --wait=false
sleep 2
kubectl exec -n apollo-airlines-apps deploy/identity -- getent hosts identity-db-0.identity-db-headless || echo "DNS record absent while Pod is NotReady"
```

Expected output while `identity-db-0` is terminating/starting:

```text
DNS record absent while Pod is NotReady
```

### 3. Recover: verify CoreDNS updates to the new Pod IP

Wait for `identity-db-0` to pass its `pg_isready` readiness probe, then re-query:

```bash
kubectl wait --for=condition=Ready pod/identity-db-0 -n apollo-airlines-apps --timeout=60s
kubectl get pod identity-db-0 -n apollo-airlines-apps -o wide
kubectl exec -n apollo-airlines-apps deploy/identity -- getent hosts identity-db-0.identity-db-headless
```

Expected output:

```text
NAME            READY   STATUS    RESTARTS   AGE   IP            NODE
identity-db-0   1/1     Running   0          8s    10.244.1.29   apollo11-worker

10.244.1.29     identity-db-0.identity-db-headless.apollo-airlines-apps.svc.cluster.local
```

The member name stayed `identity-db-0`, but the Pod IP changed (`10.244.1.15` → `10.244.1.29`), and CoreDNS automatically published the new IP once readiness succeeded.

## Diagnosing headless DNS and scaling errors

| Symptom | Root cause | Diagnostic command | Fix |
|---|---|---|---|
| `identity-db-0.identity-db-headless` returns `NXDOMAIN` even while Pod is `Running` | `spec.serviceName` in StatefulSet does not match the headless Service's `metadata.name`, or Pod is `NotReady` | `kubectl get sts identity-db -n apollo-airlines-apps -o jsonpath='{.spec.serviceName}'` & `kubectl get endpointslice -n apollo-airlines-apps -l kubernetes.io/service-name=identity-db-headless` | Match `serviceName` to headless Service name; verify readiness probe passes (or set `publishNotReadyAddresses: true` if pre-ready peer discovery is required) |
| Headless Service returns a `10.96.x.x` IP instead of Pod IPs | `clusterIP: None` was omitted from the Service manifest | `kubectl get svc identity-db-headless -n apollo-airlines-apps` | Recreate the Service with `spec.clusterIP: None` (`clusterIP` is immutable after creation) |
| Application clients get stale connection errors after DB Pod replacement | Client held a pooled TCP socket to the old Pod IP or cached DNS beyond TTL | `kubectl logs deploy/identity -n apollo-airlines-apps` | Configure DB connection pool validation/reconnect and respect short DNS TTLs |
| Two DB replicas return different query results after scaling to `replicas: 2` | StatefulSet created an independent empty database on ordinal `1` without replication | `kubectl get pods -l app=identity-db -n apollo-airlines-apps` | Scale back to `replicas: 1` for standalone Postgres; use an operator (e.g., CloudNativePG) for replicated HA |

## Identity and replication misconceptions

- **“Every database in Kubernetes must use a StatefulSet.”** False. Single-replica databases can use a Deployment (`strategy: Recreate`) + PVC, and advanced HA databases often use Operators that manage Pods/PVCs directly. StatefulSets are a general-purpose controller for ordered, identity-bound Pods.
- **“Headless means there is no Service object.”** False. A headless Service is still a full Kubernetes `Service` that generates `EndpointSlice` objects and CoreDNS records; it simply sets `clusterIP: None` to skip virtual IP allocation and kube-proxy load balancing.
- **“Because the Pod came back as `identity-db-0`, it is the same Pod and its connections stayed open.”** False. Replacement creates a new Pod with a new UID and a new IP; open TCP sockets break and clients must reconnect.

## Check your understanding

<KnowledgeCheck
  title="Check your understanding: StatefulSets and headless DNS"
  questions={[
    {
      question: "Why do Apollo's application Services still connect to identity-db:5432 instead of identity-db-0.identity-db-headless:5432?",
      options: [
        "The ClusterIP Service provides a stable virtual IP decoupled from ordinal numbers.",
        "Headless Services cannot resolve port 5432.",
        "PostgreSQL only accepts connections via ClusterIP."
      ],
      answer: 0,
      explanation: "App clients use the stable ClusterIP Service name while StatefulSet peer/admin tools can target specific ordinals via the headless Service."
    },
    {
      question: "What happens to DNS queries for booking-db-0.booking-db-headless while booking-db-0's pg_isready readiness probe is failing?",
      options: [
        "CoreDNS returns NXDOMAIN because publishNotReadyAddresses defaults to false.",
        "CoreDNS returns 127.0.0.1.",
        "kube-proxy queues the DNS packets."
      ],
      answer: 0,
      explanation: "Only ready endpoints are published to CoreDNS unless publishNotReadyAddresses: true is explicitly set."
    },
    {
      question: "An engineer runs kubectl scale statefulset flight-db --replicas=2 expecting automatic read scaling. What actually happens?",
      options: [
        "StatefulSet automatically sets up PostgreSQL streaming replication.",
        "flight-db-1 starts with a blank empty PVC while the ClusterIP Service balances 50% of queries onto the empty database.",
        "Kubernetes rejects scaling StatefulSets above 1."
      ],
      answer: 1,
      explanation: "StatefulSet gives each ordinal an independent PVC—replication requires database-level tooling or an operator like CloudNativePG."
    }
  ]}
/>

## Next

[StatefulSet storage and operations](./statefulset-storage-and-operations) follows how `volumeClaimTemplates`, rolling updates, claim retention policies, PV reclaim policies, and Redis AOF/RDB persistence govern data across day-2 operations.

## References

- [Kubernetes StatefulSets: Pod Identity and Stable Network ID](https://kubernetes.io/docs/concepts/workloads/controllers/statefulset/#pod-identity)
- [Kubernetes Headless Services](https://kubernetes.io/docs/concepts/services-networking/service/#headless-services)
- [DNS for Services and Pods](https://kubernetes.io/docs/concepts/services-networking/dns-pod-service/)

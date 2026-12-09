---
title: "StatefulSets and headless DNS"
description: "Why databases use StatefulSets instead of Deployments, and why Stage 3 pairs a ClusterIP Service with a headless Service."
---

# StatefulSets and headless DNS

*Stage 3 · Mission Data*

:::info[What you will build and learn]
- See why a `Deployment` breaks when paired with `ReadWriteOnce` storage—and what a **`StatefulSet`** gives each Pod (`booking-db-0`).
- Understand why Apollo gives every database **two Services**: a `ClusterIP` (`identity-db`) for apps and a **headless Service** (`clusterIP: None`, `identity-db-headless`) for per-member DNS.
- Verify both DNS answers live inside the cluster using `getent hosts`.
- Know why `StatefulSet replicas: 2` does **not** create PostgreSQL replication.
:::

## Why a `Deployment` isn't built for stateful databases

If you attach a single PVC to a `Deployment`, a `RollingUpdate` tries to start a second Pod sharing the same `ReadWriteOnce` claim—resulting in two Postgres instances fighting over the same data files or getting stuck in `Multi-Attach`. Plus, every Deployment Pod gets a random hash suffix (`booking-db-7d9f...`).

A **`StatefulSet`** gives each replica three sticky guarantees:
1. **Deterministic name:** `booking-db-0`, `booking-db-1`, … (a deleted `booking-db-0` comes back with the exact same name, though a new UID and IP).
2. **Its own PVC:** `pg-data-booking-db-0` always reattaches to `booking-db-0`.
3. **Its own DNS name:** Via a **headless Service** (`clusterIP: None`).

## Why Apollo gives every database two Services

| Service | `clusterIP` | DNS returns | Used by |
|---|---|---|---|
| **`identity-db`** (`ClusterIP`) | `10.96.x.x` (virtual IP) | Single virtual IP routed by `kube-proxy` | `identity` app (`DATABASE_URL`) |
| **`identity-db-headless`** (`Headless`) | `None` (no virtual IP) | **Multi-`A` records** (one `A` record per ready Pod IP when `replicas > 1`), **`SRV` peer records**, plus per-ordinal DNS (`identity-db-0.identity-db-headless`) | Peer discovery / addressing a specific ordinal (`-0`, `-1`) |

When a headless Service has multiple ready replicas (`replicas > 1`), querying `<headless-svc>.<ns>.svc.cluster.local` returns **multiple `A` records** (every ready Pod IP directly) alongside **`SRV` records** (`_<port>._<proto>.<headless-svc>.<ns>.svc.cluster.local`) so cluster nodes and database operators can discover every peer address and port without going through `kube-proxy`.

Look at `stages/stage3/k8s/apps/identity-db/identity-db-sts.yaml` and `identity-db-svc-headless.yaml`:

```yaml
# identity-db-sts.yaml (excerpt)
kind: StatefulSet
spec:
  serviceName: identity-db-headless   # Links Pods to the headless Service
  replicas: 1
---
# identity-db-svc-headless.yaml
kind: Service
metadata:
  name: identity-db-headless
  namespace: apollo-airlines-apps
spec:
  clusterIP: None                     # Disables virtual IP; DNS returns Pod IP directly
  selector:
    app: identity-db
  ports:
    - port: 5432
      targetPort: 5432
```

## Step 1: Compare `ClusterIP` vs. headless DNS live

Query both DNS records from inside the `identity` container (`python:3.12-slim` ships `getent hosts` rather than `nslookup`):

```bash
kubectl exec -n apollo-airlines-apps deploy/identity -- getent hosts identity-db
kubectl exec -n apollo-airlines-apps deploy/identity -- getent hosts identity-db-0.identity-db-headless
kubectl get pod identity-db-0 -n apollo-airlines-apps -o jsonpath='PodIP={.status.podIP}{"\n"}'
```

Notice: `identity-db` returned the virtual `10.96.x.x` `ClusterIP`, while `identity-db-0.identity-db-headless` returned `identity-db-0`'s **actual Pod IP** (`10.244.x.y`) directly!

:::warning[StatefulSet `replicas: 2` creates two diverged databases]
Setting `replicas: 2` on `booking-db` starts `booking-db-1` with its own **blank** `pg-data-booking-db-1` PVC—it does **not** sync rows from `booking-db-0`. Both Pods boot as independent writable primaries with zero replication between them, and the `booking-db` ClusterIP Service would balance the app's connections across both. To watch this safely on `redis`, then scale back and clean up the leftover claim, see [Operate PostgreSQL, Redis and PVCs, Task 6](../../operate/postgres-and-pvcs.md#task-6-scale-a-statefulset-up-and-back-down).
:::

## StatefulSet invariants vs. true database replication

Kubernetes `StatefulSet`s solve **pod identity and storage attachment**, not **data replication**. Running replicated PostgreSQL requires a database operator (such as [CloudNativePG](../../labs/cloudnativepg)) to manage database-level coordination:

| Layer | What `StatefulSet` provides | What true DB replication requires |
|---|---|---|
| **Identity & storage** | Stable ordinals (`-0`, `-1`), dedicated PVCs, headless DNS, ordered start/stop | Uses those ordinals and headless DNS so peers can find one another |
| **Data sync** | None—each PVC is completely isolated | **Primary vs. standby roles** with continuous **WAL (Write-Ahead Log) streaming** from primary to standbys |
| **Failover & safety** | Restarts a dead Pod on its own ordinal; cannot tell which database has newer transactions | **Quorum & fencing** (consensus witness/leases) so a partitioned old primary is fenced off before a standby promotes—preventing **split-brain** dual primaries accepting conflicting writes |

## Under the hood (optional)

<details>
<summary>Under the hood (optional): publishNotReadyAddresses and Deployment vs StatefulSet rollouts</summary>

1. **Readiness in headless DNS:** By default (`publishNotReadyAddresses: false`), CoreDNS only publishes `identity-db-0.identity-db-headless` once `identity-db-0` passes its `readinessProbe`. Clusters that need peers to bootstrap before readiness set `publishNotReadyAddresses: true`.
2. **Ordered updates:** Unlike a Deployment (`maxSurge`), StatefulSets default to `OrderedReady`, updating or deleting ordinals one at a time in reverse order (`N-1` down to `0`).

</details>

## Check your understanding

<KnowledgeCheck
  title="Check your understanding: StatefulSets and headless DNS"
  questions={[
    {
      question: "What does setting clusterIP: None on identity-db-headless do?",
      options: [
        "Disables DNS completely.",
        "Skips virtual IP allocation so CoreDNS returns Pod IPs directly (e.g., identity-db-0.identity-db-headless -> Pod IP).",
        "Exposes Postgres publicly on the internet."
      ],
      answer: 1,
      explanation: "Headless Services bypass kube-proxy's virtual IP so clients or peers can resolve individual ordinal Pod IPs directly."
    },
    {
      question: "You scale StatefulSet booking-db from replicas: 1 to replicas: 2. What happens?",
      options: [
        "booking-db-1 automatically mirrors booking-db-0 via PostgreSQL streaming replication.",
        "Kubernetes creates booking-db-1 with a brand-new empty pg-data-booking-db-1 PVC—giving you two separate, unsynced databases.",
        "booking-db-1 mounts booking-db-0's PVC."
      ],
      answer: 1,
      explanation: "StatefulSets give each ordinal its own isolated storage; database replication requires Postgres configuration or an operator like CloudNativePG."
    },
    {
      question: "When booking-db-0 is deleted and recreated by its StatefulSet, what stays the same and what changes?",
      options: [
        "Pod name (booking-db-0) and bound PVC stay the same; Pod UID and Pod IP change.",
        "Pod UID and Pod IP stay identical too.",
        "The PVC is recreated empty."
      ],
      answer: 0,
      explanation: "The replacement Pod keeps the ordinal name and reattaches the same PVC, while getting a fresh Pod UID and Pod IP."
    }
  ]}
/>

Next: [StatefulSet storage and operations](./statefulset-storage-and-operations) covers `volumeClaimTemplates`, retain/reclaim policies, and how Stage 3 turns on persistent Redis AOF.

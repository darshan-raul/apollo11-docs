---
title: "Ephemeral state"
description: "Delete booking-db in Stage 1, watch Kubernetes 'self-heal' it to 1/1 Running while wiping every table, and see why emptyDir differs from Stage 3 PVCs."
---

# Ephemeral state

*Stage 1 · Liftoff*

:::info[What you will build and learn]
- Separate **process recovery** (`1/1 Running`) from **data recovery** (did your tables survive?).
- Contrast Stage 1's `booking-db` (`emptyDir: {}`) against `redis` (zero volumes, pure RAM).
- Delete `booking-db` live and watch Kubernetes bring back a healthy `1/1 Running` Postgres Pod—with **zero tables** inside it.
- Name the exact failure boundary each storage tier survives (so you know what Stage 3 fixes).
:::

## Why `1/1 Running` on a database does not mean your data survived

Every tool you learned in Stage 1 restores **processes**: Deployments replace dead Pods, `ClusterIP` Services route to new Pod IPs, and `readinessProbe` gates traffic.

On purpose, Stage 1 runs `identity-db`, `flight-db`, and `booking-db` as Deployments backed by **`emptyDir: {}`**—a temporary scratch directory tied to one Pod's lifetime—and runs `redis` with **no volume at all**:

| Stage 1 workload | Storage used | Container crashes (same Pod) | Pod deleted or replaced |
|---|---|---|---|
| **`redis`** (`redis-dep.yaml`) | Pure RAM (zero volumes) | **Lost** | **Lost** |
| **`booking-db` / `flight-db` / `identity-db`** | `emptyDir: {}` at `/var/lib/postgresql/data` | Survives (same Pod sandbox) | **Lost** |
| **Stage 3 `StatefulSet` + PVC** (next) | `PersistentVolumeClaim` | Survives | **Survives** (until node/disk loss) |

<DefenseMatrix
  title="Which storage survives which event?"
  subtitle="Step through each event and storage choice. Survives = the data is still there afterwards; Lost = Postgres or Redis starts empty."
  source={{
    label: "Something replaces the running state",
    detail: "A container crash, a Pod deletion (rollout, drain, kubectl delete), or the loss of the node itself"
  }}
  blockedLabel="SURVIVES"
  exposedLabel="LOST"
  blockedSummary="Data survives, kept by"
  exposedSummary="Data lost: nothing outlives this event"
  rows={[
    {
      id: "crash-redis",
      attempt: "Container crash · redis",
      attemptDetail: "kubelet restarts the container in the same Pod",
      control: "nothing keeps it (no volume)",
      mechanism: "Keys live only in the process memory",
      status: "exposed",
      explanation: "The new redis process starts with an empty keyspace. Stage 1 redis has no volume at all, so even an in-place restart loses every key."
    },
    {
      id: "crash-emptydir",
      attempt: "Container crash · booking-db",
      attemptDetail: "kubelet restarts the container in the same Pod",
      control: "emptyDir",
      mechanism: "The directory belongs to the Pod, not the container",
      status: "blocked",
      explanation: "The Pod and its emptyDir still exist, so the restarted Postgres finds its data directory and every table."
    },
    {
      id: "delete-emptydir",
      attempt: "Pod deleted · booking-db",
      attemptDetail: "kubectl delete pod, rollout restart, or node drain",
      control: "nothing (emptyDir dies with the Pod)",
      mechanism: "kubelet removes the emptyDir directory with the Pod",
      status: "exposed",
      explanation: "The ReplicaSet's replacement Pod gets a brand-new empty directory. Postgres initialises a blank database and pg_isready passes: 1/1 Running with zero tables. You prove this below."
    },
    {
      id: "delete-pvc",
      attempt: "Pod deleted · Stage 3 StatefulSet",
      attemptDetail: "Same event, storage from a PersistentVolumeClaim",
      control: "PersistentVolumeClaim",
      mechanism: "The claim outlives the Pod and is re-attached to its replacement",
      status: "blocked",
      explanation: "The new Pod mounts the same volume, so the rows are still there. This is what Stage 3 adds."
    },
    {
      id: "node-local",
      attempt: "Node lost · Stage 3 local-path PVC",
      attemptDetail: "The disk lived on that node",
      control: "nothing (data was on the lost disk)",
      mechanism: "kind's local-path volumes are a directory on one node",
      status: "exposed",
      explanation: "A PVC protects against Pod loss, not disk loss. Surviving a node or disk failure needs replicated storage or backups, covered in Stage 3's recovery chapter."
    }
  ]}
/>

```yaml
# How booking-db-dep.yaml wires ephemeral scratch storage (trimmed)
containers:
  - name: postgres
    image: postgres:15-alpine
    volumeMounts: [{name: pg-data, mountPath: /var/lib/postgresql/data}]
volumes:
  - {name: pg-data, emptyDir: {}}
```

## Hands-on proof: "self-heal" `booking-db` and watch all tables vanish

<TimelineViz
  title="The Stage 1 Ephemeral State Trap: Why 1/1 Running ≠ Data Survived"
  subtitle="Step through what happens when a Deployment replaces a deleted booking-db Pod backed by emptyDir."
  stages={[
    {
      id: "t1",
      time: "1. Baseline",
      title: "booking-db is 1/1 Running with seeded bookings table",
      badge: "Healthy",
      tone: "data",
      description: "init-booking-db populated /var/lib/postgresql/data inside the current Pod's emptyDir directory. App queries work normally.",
      metrics: [
        {label: "Pod Status", value: "1/1 Running", percent: 100, tone: "data"},
        {label: "Bookings Table", value: "Present", percent: 100, tone: "data"}
      ]
    },
    {
      id: "t2",
      time: "2. Pod Deleted",
      title: "kubectl delete pod deletes the Pod sandbox and its emptyDir",
      badge: "Pod wiped",
      tone: "danger",
      description: "emptyDir is tied to the Pod's lifetime. As soon as the Pod terminates, Kubernetes deletes the temporary directory on the node.",
      metrics: [
        {label: "Pod Status", value: "Terminating", percent: 0, tone: "danger"},
        {label: "emptyDir Data", value: "Deleted", percent: 0, tone: "danger"}
      ]
    },
    {
      id: "t3",
      time: "3. Self-Healed",
      title: "ReplicaSet creates a new Pod — Postgres boots an empty directory",
      badge: "False green!",
      tone: "warn",
      description: "Deployment replaces the Pod cleanly, Postgres initializes a blank database, and pg_isready passes (1/1 Running)—yet every table and row is gone!",
      metrics: [
        {label: "Pod Status", value: "1/1 Running (pg_isready OK)", percent: 100, tone: "warn"},
        {label: "Bookings Table", value: "0 relations!", percent: 0, tone: "danger"}
      ]
    },
    {
      id: "t4",
      time: "4. Re-seed",
      title: "Re-running init-booking-db recreates the schema (not lost rows)",
      badge: "replace --force",
      tone: "control",
      description: "Because Jobs are immutable, kubectl replace --force deletes and recreates init-booking-db to restore tables—only Stage 3's StatefulSet + PVC preserves user rows.",
      metrics: [
        {label: "Schema Restored", value: "bookings table ready", percent: 100, tone: "data"},
        {label: "Stage 3 Fix", value: "PVC survives Pod delete", percent: 100, tone: "control"}
      ]
    }
  ]}
/>

1. **Check that `booking-db` currently has its `bookings` table:**

```bash
kubectl exec -n apollo-airlines deploy/booking-db -- \
  psql -U postgres -d booking -c '\dt'
```

You should see the `bookings` table.

2. **Delete the `booking-db` Pod and wait for the Deployment to "heal" it:**

```bash
kubectl delete pod -n apollo-airlines -l app=booking-db
kubectl rollout status deployment/booking-db -n apollo-airlines
kubectl get pods -n apollo-airlines -l app=booking-db
```

Kubernetes reports `booking-db` is **`1/1 Running`** and `pg_isready` passes!

3. **Check the database tables now:**

```bash
kubectl exec -n apollo-airlines deploy/booking-db -- \
  psql -U postgres -d booking -c '\dt'
```

```text
Did not find any relations.
```

**Every table and booking is gone.** When the old Pod died, its `emptyDir` vanished. Postgres started on a brand-new empty directory, `pg_isready` returned `0`, and Kubernetes happily marked an empty database as Ready!

4. **Recover the schema so `booking` works again:**

Re-run the `init-booking-db` Job (remember Jobs are immutable; `kubectl replace --force` deletes and recreates the object—safe for a one-shot Job, never run `--force` on a serving Deployment):

```bash
kubectl replace --force -f stages/stage1/k8s/jobs/init-booking-db.yaml
kubectl wait --for=condition=Complete job/init-booking-db -n apollo-airlines --timeout=60s
kubectl exec -n apollo-airlines deploy/booking-db -- psql -U postgres -d booking -c '\dt'
```

## When `emptyDir` is right—and when it is wrong

- **Right use:** Scratch files, sort buffers, sharing generated files between a main container and sidecar in the same Pod, or a writable `/tmp` when `readOnlyRootFilesystem: true` is set.
- **Wrong use:** Databases (`booking-db`), queues, or anything that must survive a Pod delete, rollout, or node drain.

## Under the hood (optional)

<details>
<summary>Under the hood (optional): cascade deletion and ownerReferences</summary>

Deleting a Deployment (`kubectl delete deploy booking-db`) cascades via `metadata.ownerReferences` to delete its ReplicaSet, its Pods, and any `emptyDir` directories—while leaving separate objects like `Service`, `ConfigMap`, `Secret`, and Stage 3 `PersistentVolumeClaim`s intact. Deleting an entire `Namespace` (`kubectl delete ns apollo-airlines`), by contrast, deletes **everything** inside it, including PVCs.

</details>

## Check your understanding

<KnowledgeCheck
  title="Check your understanding: ephemeral state"
  questions={[
    {
      question: "You delete the Stage 1 booking-db Pod. It comes back 1/1 Running and passes pg_isready. What happened to the bookings table?",
      options: [
        "Kubernetes migrated the table to the new Pod automatically.",
        "All tables and rows were wiped because Stage 1 stores Postgres data in emptyDir, which dies when the Pod is deleted.",
        "The ClusterIP Service kept a backup of the rows."
      ],
      answer: 1,
      explanation: "Process recovery is not data recovery: emptyDir is wiped on Pod deletion, so Postgres initializes a brand-new empty database."
    },
    {
      question: "How do Stage 1 redis and booking-db behave differently if their container crashes in place (same Pod, RESTARTS=1)?",
      options: [
        "redis (zero volumes, pure RAM) loses its keys on a container crash; booking-db (emptyDir) keeps its files across an in-Pod container restart.",
        "Both lose all data on an in-Pod restart.",
        "Both keep all data on Pod deletion."
      ],
      answer: 0,
      explanation: "emptyDir belongs to the Pod sandbox, so it survives an in-place container restart (though not Pod deletion), whereas pure RAM Redis loses keys on either."
    },
    {
      question: "When is emptyDir the right choice in production?",
      options: [
        "For PostgreSQL primary storage.",
        "For temporary scratch space, writable /tmp under a read-only rootfs, or sharing files between containers in the same Pod.",
        "For storing off-cluster backups."
      ],
      answer: 1,
      explanation: "Use emptyDir only for disposable Pod-scoped scratch data—never for durable database state."
    }
  ]}
/>

## Where this leads

Now walk through Stage 1 end-to-end—including authoring `booking`'s manifests yourself in `learner-work/stage1/` and verifying a live booking over `kubectl port-forward`—in the [Stage 1 walkthrough](../../stage-1). From there, practice the cluster tools in the [Flight deck](../../flight-deck/kubectl-zero-to-hero) and [Operate runbooks](../../operate/kubectl-from-blank.md) before moving on to [Stage 2 · Guidance](../../missions/guidance) (which replaces `port-forward` with real Kubernetes networking) and fixing `emptyDir` storage in Stage 3.

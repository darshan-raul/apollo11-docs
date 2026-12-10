---
title: "StatefulSet storage and operations"
description: "How volumeClaimTemplates, PVC retention vs PV reclaim policies work, and how Stage 3 enables Redis AOF persistence."
---

# StatefulSet storage and operations

*Stage 3 · Mission Data*

:::info[What you will build and learn]
- Understand how `volumeClaimTemplates` creates one dedicated PVC per StatefulSet ordinal.
- Distinguish **PVC retention** (does deleting a StatefulSet delete its PVCs?) from **PV reclaim policy** (`Delete` vs. `Retain`).
- Inspect how Stage 3 configures **Redis AOF + RDB persistence** (`--appendonly yes`) on `redis-0`, and how to tell whether it is working.
- Change a StatefulSet safely: which edits roll Pods, which are forbidden, and which (a major Postgres version) need a dump and restore.
:::

## How `volumeClaimTemplates` works

If a StatefulSet used a regular `volumes:` block, every replica would share the same single PVC. Instead, `volumeClaimTemplates` acts like a cookie cutter—stamping out one claim per ordinal named `<template>-<statefulset>-<ordinal>` (`pg-data-booking-db-0`, `redis-data-redis-0`):

```yaml
# stages/stage3/k8s/apps/identity-db/identity-db-sts.yaml (excerpt)
          volumeMounts:
            - name: pg-data                         # Matches template metadata.name
              mountPath: /var/lib/postgresql/data
  volumeClaimTemplates:
    - metadata:
        name: pg-data
      spec:
        accessModes: ["ReadWriteOnce"]
        resources:
          requests:
            storage: 1Gi
```

*(Note: `volumeClaimTemplates` fields like `storageClassName`, `accessModes`, and most template fields are **immutable** on an existing StatefulSet. If you edit them directly, `kubectl apply` fails with `Forbidden: updates to statefulset spec for fields other than 'replicas', 'ordinals', 'template', 'updateStrategy', 'persistentVolumeClaimRetentionPolicy' and 'minReadySeconds' are forbidden`.)*

## `OrderedReady` blocking & immutable `volumeClaimTemplates` edits

- **`OrderedReady` ordinal blocking:** By default (`podManagementPolicy: OrderedReady`), a StatefulSet starts, scales, and rolls updates in strict ordinal order (`0`, then `1`, ...). If `<sts>-0` stalls in `Pending`, `Init:0/1`, or `CrashLoopBackOff`, **every higher ordinal and rolling update pauses behind `-0`** until `-0` becomes `Ready`. Inspect `-0` first (`kubectl describe pod <sts>-0 -n apollo-airlines-apps`) before touching `-1`.
- **Safe recovery for immutable `volumeClaimTemplates` changes:** Recreate the StatefulSet metadata without killing running Pods or deleting PVCs by using `--cascade=orphan`:

```bash
kubectl delete sts <name> -n apollo-airlines-apps --cascade=orphan
kubectl apply -f <updated-sts.yaml>
```

Because default `persistentVolumeClaimRetentionPolicy` is `Retain` and `--cascade=orphan` leaves existing Pods running, the recreated StatefulSet adopts the existing Pods and PVCs intact. New template settings apply only to newly created PVCs: changing `storage: 1Gi` to `2Gi` in the template does **not** grow `pg-data-booking-db-0`.

## Resizing and scaling claims

- **Growing an existing claim** means editing the PVC itself, and only works when its StorageClass sets `allowVolumeExpansion: true`. kind's `standard` (local-path) does not, so `kubectl patch pvc` is rejected with `only dynamically provisioned pvc can be resized and the storageclass that provisions the pvc must support resize`. On local-path, resizing means backup, new claim, restore.
- **Shrinking** a claim is never supported.
- **Scaling down** (`replicas: 2 → 1`) removes the highest ordinal's Pod but keeps its claim (`whenScaled: Retain`). A later scale-up reattaches that stale data unless you delete the claim.

All three are worked through on Apollo's objects in [Operate PostgreSQL, Redis and PVCs, Tasks 6–7](../../operate/postgres-and-pvcs.md#task-6-scale-a-statefulset-up-and-back-down).

## Updating a StatefulSet safely

A StatefulSet rollout replaces Pods one ordinal at a time, highest first, and waits for each to be Ready. With `replicas: 1`, every template change is a short outage of that database, because `-0` must stop before its replacement can mount the same claim.

| Change | What happens | How to do it safely |
|---|---|---|
| Pod template (env, probes, resources, image *minor* tag such as `15.6` → `15.8`) | Rolling restart, same PVC | `kubectl diff -f <file>`, `kubectl apply -f <file>`, `kubectl rollout status sts/<db> -n apollo-airlines-apps` |
| Roll back a template change | Previous `ControllerRevision` is re-applied | Re-apply the old file from git. `kubectl rollout undo sts/<db>` also works but leaves `last-applied-configuration` stale |
| Canary one ordinal of many | Only ordinals `>= partition` update | `spec.updateStrategy.rollingUpdate.partition: <N>`, then lower it |
| `volumeClaimTemplates` | Forbidden on update | Orphan-delete and re-apply (above); existing PVCs keep their old spec |
| Image *major* version (`postgres:15` → `16`) | New server refuses the old data directory: `FATAL: database files are incompatible with server` | Not a rollout. Dump, start the new version on a fresh volume, restore. Never delete the PVC to "fix" the crash loop |

```bash
kubectl rollout history sts/booking-db -n apollo-airlines-apps
kubectl get controllerrevisions -n apollo-airlines-apps -l app=booking-db
```

StatefulSets keep their revision history as `ControllerRevision` objects, the counterpart of a Deployment's old ReplicaSets. [Operate PostgreSQL, Redis and PVCs](../../operate/postgres-and-pvcs.md#safe-statefulset-updates-and-major-version-upgrades) has the full workflow.

### Update strategies & Pod management policies

- **`updateStrategy.type: RollingUpdate`** *(default)* replaces Pods from highest ordinal to `0` (honoring optional `rollingUpdate.partition` for staged canaries).
- **`updateStrategy.type: OnDelete`** never restarts Pods automatically after a manifest edit—Pods only recreate when explicitly deleted, which database operators use to switchover replicas safely before restarting the primary.
- **`podManagementPolicy: OrderedReady`** *(default)* starts and scales ordinals sequentially (`0`, then `1`, then `2`), blocking on readiness at each step.
- **`podManagementPolicy: Parallel`** starts or terminates all ordinals simultaneously once peer discovery or quorum coordination is handled by the app itself.

## Two separate deletion rules: PVC retention vs. PV reclaim

| Policy | Where it lives | What it decides | Default in Stage 3 |
|---|---|---|---|
| **PVC retention** (`persistentVolumeClaimRetentionPolicy`) | `StatefulSet.spec` | Does deleting or scaling down the StatefulSet delete the **PVC**? | `Retain` (PVCs survive `kubectl delete sts`) |
| **PV reclaim policy** (`persistentVolumeReclaimPolicy`) | `StorageClass` / `PV.spec` | Once a **PVC is deleted**, does the underlying **PV + disk** get wiped or kept? | `Delete` (`local-path` wipes files when PVC is deleted) |

Both policies are fields you author. The retention policy sits in the StatefulSet spec (the values shown are the defaults):

```yaml
spec:
  persistentVolumeClaimRetentionPolicy:
    whenDeleted: Retain   # Delete = remove PVCs when the StatefulSet is deleted
    whenScaled: Retain    # Delete = remove the PVC of each ordinal removed by a scale-down
```

The reclaim policy is set on the StorageClass (`reclaimPolicy: Retain`) and copied onto each PV it provisions. To keep one existing PV, patch it: `kubectl patch pv <pv> -p '{"spec":{"persistentVolumeReclaimPolicy":"Retain"}}'`.

So in Stage 3:
- `kubectl delete pod booking-db-0` → PVC stays `Bound`, files survive.
- `kubectl delete sts booking-db` → PVC stays `Bound`, re-applying reattaches the exact same data.
- `kubectl delete pvc pg-data-booking-db-0` (or deleting the namespace) → PV `reclaimPolicy: Delete` wipes the directory! (Production databases often set `reclaimPolicy: Retain` so an accidental `delete pvc` leaves the PV in `Released` state for recovery.)

## Making Redis persistent (`redis-sts.yaml`)

Mounting a PVC at `/data` does **nothing** if `redis-server` keeps everything in RAM. Look at `stages/stage3/k8s/apps/redis/redis-sts.yaml`:

```yaml
          command:
            - redis-server
            - --appendonly
            - "yes"              # Log every write to /data/appendonlydir/
            - --appendfsync
            - everysec           # Sync once per second (up to ~1s loss window on crash)
            - --save
            - "60"
            - "100"              # Also write RDB snapshot if >=100 keys change in 60s
          volumeMounts:
            - name: redis-data
              mountPath: /data
```

Notice each CLI flag and value is its own list item under `command:`.

What is at stake: in Stage 3, Redis holds `notifications:queue`, the list the `notification` service `LPUSH`es booking events onto. The `search:*` cache arrives in later stages. `--appendfsync everysec` means a crash can lose up to about one second of queued notifications. `FLUSHALL` would lose all of them.

Verify Redis persistence is active and healthy on the live cluster:

```bash
kubectl exec -n apollo-airlines-apps redis-0 -- ls -la /data/appendonlydir
kubectl exec -n apollo-airlines-apps redis-0 -- redis-cli INFO persistence | grep -E 'aof_enabled|aof_last_write_status|rdb_last_bgsave_status'
kubectl exec -n apollo-airlines-apps redis-0 -- redis-cli LLEN notifications:queue
```

```text
appendonly.aof.1.base.rdb   appendonly.aof.1.incr.aof   appendonly.aof.manifest
aof_enabled:1
aof_last_write_status:ok
rdb_last_bgsave_status:ok
```

- **Multi-part AOF (Redis 7):** the `.base.rdb` is a snapshot, the `.incr.aof` logs writes since that snapshot, and the manifest lists which files make up the current state. `BGREWRITEAOF` (or Redis on its own as the log grows) writes a new base and starts an empty incremental file.
- **`aof_last_write_status:err`** usually means the disk is full. Redis then rejects writes with `MISCONF`.
- **A corrupt AOF stops Redis from starting** (`Bad file format reading the append only file`). The repair with `redis-check-aof --fix` truncates from the first bad record, so it costs data. [Operate PostgreSQL, Redis and PVCs](../../operate/postgres-and-pvcs.md#repair-a-corrupt-redis-aof) walks through it.

*(You will prove Redis key survival across `kubectl delete pod redis-0` in Step 5 of the [Stage 3 walkthrough](../../stage-3#step-5-see-the-data-survive-a-pod-replacement). Checking `INFO persistence`, taking a `BGSAVE` copy and repairing a damaged AOF are in [Operate PostgreSQL, Redis and PVCs, Task 8](../../operate/postgres-and-pvcs.md#task-8-check-and-copy-redis-persistence).)*

## Check your understanding

<KnowledgeCheck
  title="Check your understanding: StatefulSet storage and operations"
  questions={[
    {
      question: "You mount a 1Gi PVC at /data on redis-0, but omit --appendonly yes and --save. What happens when redis-0 is deleted and recreated?",
      options: [
        "All keys survive automatically because /data is a PVC.",
        "Keys are lost because redis-server was never told to flush RAM state to /data.",
        "Kubernetes snapshots Redis RAM automatically."
      ],
      answer: 1,
      explanation: "A PVC only provides a durable directory; the application must actually write its state there."
    },
    {
      question: "You run kubectl delete sts booking-db in Stage 3, then re-apply booking-db-sts.yaml. Do your bookings survive?",
      options: [
        "No—deleting the StatefulSet wipes all PVCs immediately.",
        "Yes—default PVC retention keeps pg-data-booking-db-0 Bound, so re-applying reattaches the existing volume.",
        "Only if you also delete the Namespace."
      ],
      answer: 1,
      explanation: "StatefulSet deletion leaves PVCs intact by default; only deleting the PVC (or Namespace) triggers PV reclamation."
    },
    {
      question: "Why does Redis --appendfsync everysec carry a ~1 second RPO (potential data loss window)?",
      options: [
        "Redis flushes the AOF buffer to disk once per second in the background rather than blocking every write.",
        "PVCs delete files every second.",
        "Redis drops keys older than 1 second."
      ],
      answer: 0,
      explanation: "everysec trades up to 1 second of un-flushed writes on a sudden crash for high write throughput."
    }
  ]}
/>

Next: [Initialization and seeding](./initialization-and-seeding) separates one-time schema setup from re-runnable seed Jobs and `initContainer` waits.

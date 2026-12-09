---
title: "StatefulSet storage and operations"
description: "How volumeClaimTemplates, PVC retention vs PV reclaim policies work, and how Stage 3 enables Redis AOF persistence."
---

# StatefulSet storage and operations

*Stage 3 · Mission Data*

:::info[What you will build and learn]
- Understand how `volumeClaimTemplates` creates one dedicated PVC per StatefulSet ordinal.
- Distinguish **PVC retention** (does deleting a StatefulSet delete its PVCs?) from **PV reclaim policy** (`Delete` vs. `Retain`).
- Inspect how Stage 3 configures **Redis AOF + RDB persistence** (`--appendonly yes`) on `redis-0`.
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

## Two separate deletion rules: PVC retention vs. PV reclaim

| Policy | Where it lives | What it decides | Default in Stage 3 |
|---|---|---|---|
| **PVC retention** (`persistentVolumeClaimRetentionPolicy`) | `StatefulSet.spec` | Does deleting or scaling down the StatefulSet delete the **PVC**? | `Retain` (PVCs survive `kubectl delete sts`) |
| **PV reclaim policy** (`persistentVolumeReclaimPolicy`) | `StorageClass` / `PV.spec` | Once a **PVC is deleted**, does the underlying **PV + disk** get wiped or kept? | `Delete` (`local-path` wipes files when PVC is deleted) |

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

Notice each CLI flag and value is its own list item under `command:`. Verify Redis AOF is active on the live cluster:

```bash
kubectl exec -n apollo-airlines-apps redis-0 -- ls -la /data/appendonlydir
```

*(You will prove Redis key survival across `kubectl delete pod redis-0` in Step 5 of the [Stage 3 walkthrough](../../stage-3). Checking `INFO persistence`, taking a `BGSAVE` copy and repairing a damaged AOF are in [Operate PostgreSQL, Redis and PVCs, Task 8](../../operate/postgres-and-pvcs.md#task-8-check-and-copy-redis-persistence).)*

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

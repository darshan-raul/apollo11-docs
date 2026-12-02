---
title: "StatefulSet storage and operations"
description: "Connect each StatefulSet member to its claim and understand updates, claim retention, and Redis persistence."
---

# StatefulSet storage and operations

*Stage 3 · Mission Data*

:::info[What you will learn]
- Trace how a StatefulSet binds `volumeClaimTemplates` to `volumeMounts` by name and preserves that binding across Pod replacement.
- Explain `OrderedReady` Pod management and reverse-ordinal `RollingUpdate` behavior — including the unavoidable downtime window for `replicas: 1` databases.
- Separate **StatefulSet claim retention (`persistentVolumeClaimRetentionPolicy`)** from **PV reclamation (`persistentVolumeReclaimPolicy`)** and predict the exact storage outcome of every operational action.
- Explain why mounting a PVC on Redis is insufficient on its own, and how Apollo configures **AOF (`--appendonly yes`, `--appendfsync everysec`)** and **RDB (`--save 60 100`)**.
- Execute a live Redis Pod-replacement test proving AOF key survival across a new Pod UID.

**Prerequisites:** [StatefulSets and headless DNS](./statefulsets-and-headless-dns).
:::

## Why Pod persistence and application durability are separate problems

[StatefulSets and headless DNS](./statefulsets-and-headless-dns) gave each Apollo database a deterministic name (`identity-db-0`, `booking-db-0`, `flight-db-0`, `redis-0`). But operational reality immediately introduces two new hazards:

1. **Lifecycle divergence between Pods and storage:** Once storage outlives a Pod, scaling a StatefulSet down, rolling an image update, or deleting a StatefulSet object is no longer the same operation as destroying the database files. Operators who confuse StatefulSet deletion with PVC deletion either accidentally orphan expensive cloud disks or catastrophically wipe production data.
2. **Application-layer durability:** Mounting a PVC at `/data` only provides a persistent filesystem; Kubernetes does not force an application to write to it. PostgreSQL flushes committed transactions to its Write-Ahead Log (WAL) on disk before returning `COMMIT`, whereas Redis is an in-memory store by default. Without explicit persistence flags, replacing `redis-0` re-mounts the PVC cleanly and still starts with empty RAM.

## How volumeClaimTemplates, OrderedReady, and deletion policies interact

### Deterministic PVC generation

When a StatefulSet defines `spec.volumeClaimTemplates`, the StatefulSet controller synthesizes a PVC name for each ordinal using a fixed formula:

```text
<volumeClaimTemplate.metadata.name>-<statefulset.metadata.name>-<ordinal>
   pg-data                          + booking-db                + 0        -> pg-data-booking-db-0
   redis-data                       + redis                     + 0        -> redis-data-redis-0
```

Inside the Pod template, `containers[].volumeMounts[].name` references the template name (`pg-data` or `redis-data`). There is no matching entry under `spec.template.spec.volumes` — the StatefulSet controller automatically injects the `persistentVolumeClaim` volume source pointing to `<template>-<sts>-<ordinal>` when it renders each Pod. If a PVC with that name already exists in the namespace, the controller reuses it rather than creating a new one.

### Ordered rollouts and single-member downtime

Apollo uses the default StatefulSet policies: `podManagementPolicy: OrderedReady` and `updateStrategy.type: RollingUpdate`.

- **Multi-member StatefulSets:** Scale-up creates ordinals sequentially (`0` → `1` → `2`), waiting for each member to become `Ready` before creating the next. Rolling updates proceed in **reverse ordinal order** (`N-1` down to `0`), terminating one member, recreating it, and waiting for `Ready` before moving to the next.
- **Apollo's single-member databases (`replicas: 1`):** Because only ordinal `0` exists, any image or configuration update terminates `booking-db-0` first, waits for it to exit cleanly, and then starts the replacement `booking-db-0` attached to `pg-data-booking-db-0`. Data survives on disk, but the database is **unavailable during the restart window**. Clients (`booking`, `flight`, `identity`) must handle transient connection failures and retry.

### Two distinct deletion policies: Claim Retention vs. PV Reclamation

Engineers frequently conflate what happens when a **StatefulSet** changes with what happens when a **PVC** is deleted. They are governed by two separate controllers at two different layers:

<FlowStepper
  title="Claim Retention vs. PV Reclamation Across Two Layers"
  subtitle="Deleting a StatefulSet or scaling down is governed separately from what happens when a PVC itself is deleted."
  viewBox="0 0 900 330"
  zones={[
    {id: "sts", label: "Layer 1 · StatefulSet Controller", x: 18, y: 18, width: 424, height: 294, tone: "control"},
    {id: "pv", label: "Layer 2 · PersistentVolume Controller", x: 468, y: 18, width: 414, height: 294, tone: "data"}
  ]}
  nodes={[
    {id: "op", label: "Scale down / Delete STS", sublabel: "or delete booking-db-0", x: 38, y: 132, width: 174, height: 56, tone: "workload"},
    {id: "keep", label: "PVC Retained (Bound)", sublabel: "Default: Retain · data safe", x: 244, y: 66, width: 176, height: 56, tone: "data"},
    {id: "delpvc", label: "PVC Deleted", sublabel: "whenScaled/Deleted: Delete", x: 244, y: 204, width: 176, height: 56, tone: "warn"},
    {id: "delpv", label: "PV & Disk Deleted", sublabel: "Reclaim: Delete (kind default)", x: 676, y: 66, width: 186, height: 56, tone: "danger"},
    {id: "retpv", label: "PV Released (Kept)", sublabel: "Reclaim: Retain (admin recovery)", x: 676, y: 204, width: 186, height: 56, tone: "data"},
    {id: "rec", label: "PV Reclaim Policy", sublabel: "Delete vs. Retain", x: 484, y: 132, width: 156, height: 56, tone: "control"}
  ]}
  edges={[
    {id: "e1", from: "op", to: "keep", label: "Retain (Apollo)"},
    {id: "e2", from: "op", to: "delpvc", label: "Policy=Delete", dashed: true},
    {id: "e3", from: "delpvc", to: "rec", label: "Pod unmounted"},
    {id: "e4", from: "rec", to: "delpv", label: "Delete"},
    {id: "e5", from: "rec", to: "retpv", label: "Retain", dashed: true}
  ]}
  steps={[
    {
      badge: "Default · Safe",
      title: "Apollo retains PVCs across Pod deletion and scale-down",
      description: "StatefulSet persistentVolumeClaimRetentionPolicy defaults to Retain for both whenScaled and whenDeleted. Deleting booking-db-0 leaves pg-data-booking-db-0 Bound and untouched.",
      activeNodes: ["op", "keep"],
      activeEdges: ["e1"]
    },
    {
      badge: "Opt-In · Layer 1",
      title: "Setting retention policy to Delete triggers PVC deletion",
      description: "Only if you explicitly configure whenScaled/whenDeleted: Delete (or manually run kubectl delete pvc) does the PVC enter Terminating after the Pod unmounts.",
      activeNodes: ["op", "delpvc"],
      activeEdges: ["e2"]
    },
    {
      badge: "Layer 2 · Handoff",
      title: "PV controller reads persistentVolumeReclaimPolicy",
      description: "Once the pvc-protection finalizer clears and the PVC is gone, the PersistentVolume controller decides what to do with the underlying storage.",
      activeNodes: ["delpvc", "rec"],
      activeEdges: ["e3"]
    },
    {
      badge: "Data Loss · kind Default",
      title: "Reclaim Policy Delete wipes the directory/volume",
      description: "kind's standard StorageClass sets Delete: the provisioner removes the worker host directory and deletes the PV object permanently.",
      activeNodes: ["rec", "delpv"],
      activeEdges: ["e4"]
    },
    {
      badge: "Recoverable",
      title: "Reclaim Policy Retain keeps bytes in Released state",
      description: "With Retain, the disk directory remains intact and the PV enters Released until an operator inspects data and manually clears spec.claimRef.",
      activeNodes: ["rec", "retpv"],
      activeEdges: ["e5"]
    }
  ]}
/>

1. **StatefulSet `spec.persistentVolumeClaimRetentionPolicy`** (controls whether the StatefulSet controller deletes PVCs):
   - `whenScaled`: `Retain` (default) or `Delete` — applies when `spec.replicas` is reduced.
   - `whenDeleted`: `Retain` (default) or `Delete` — applies when the StatefulSet object itself is deleted.
   - Apollo omits this field, inheriting **`Retain` for both**, so scaling down or deleting a StatefulSet never deletes database PVCs.
2. **PV `spec.persistentVolumeReclaimPolicy`** (controls what happens to the backing disk *after* a PVC is deleted):
   - `Delete` (default on kind's `standard` StorageClass): the provisioner deletes both the PV object and the underlying directory/cloud disk.
   - `Retain`: the PV transitions to `Released`; the bytes remain on disk, but the PV cannot bind to a new PVC until an administrator manually inspects/recovers the data and clears `spec.claimRef`.

### Operational consequence matrix in Apollo (Stage 3)

| Action in `apollo-airlines-apps` | PVC state | PV & backing disk state |
|---|---|---|
| `kubectl delete pod booking-db-0` | Retained (`Bound`) | Re-mounted by replacement `booking-db-0` on the same node |
| `kubectl scale sts booking-db --replicas=0` | Retained (`Bound`) | Data rests on node disk; zero running database Pods |
| `kubectl delete sts booking-db` | Retained (`Bound`) | Re-applying `booking-db-sts.yaml` automatically rebinds `pg-data-booking-db-0` |
| `kubectl delete pvc pg-data-booking-db-0` | `Terminating` while Pod uses it (`pvc-protection`), then deleted | `reclaimPolicy: Delete` triggers `local-path` helper Pod to remove the directory |
| `kubectl delete namespace apollo-airlines-apps` | All PVCs deleted | All backing directories wiped by `reclaimPolicy: Delete` |

## What StatefulSet storage and Redis persistence do NOT do

| Mechanism | What it does | What it does **NOT** do |
|---|---|---|
| **`volumeClaimTemplates`** | Generates a dedicated `<template>-<sts>-<ordinal>` PVC per member | Does **not** allow in-place updates to `storageClassName` or `accessModes` on an existing StatefulSet |
| **`OrderedReady` rolling updates** | Replaces members sequentially (`N-1` down to `0`) and waits for `Ready` | Does **not** prevent database downtime on `replicas: 1` during an image or config rollout |
| **`persistentVolumeClaimRetentionPolicy`** | Decides whether the StatefulSet controller deletes PVCs on scale-down or deletion | Does **not** override `PV.spec.persistentVolumeReclaimPolicy` (`Delete` vs `Retain`) once a PVC is deleted |
| **PVC mount at `/data` on Redis** | Provides a persistent filesystem path inside the container | Does **not** make `redis-server` write keys to disk unless `--appendonly yes` or `--save` is enabled |
| **Redis `--appendfsync everysec`** | Flushes the AOF buffer once per second in a background thread | Does **not** guarantee zero data loss on an abrupt crash within the ~1-second flush window |

## Inspecting retention fields, Postgres probes, and Redis AOF args

Inspect the StatefulSet retention, update strategy, and PV reclaim fields directly from the cluster OpenAPI schema, and preview `redis-sts.yaml` client-side with `--dry-run=client`:

```bash
kubectl explain statefulset.spec.volumeClaimTemplates
kubectl explain statefulset.spec.persistentVolumeClaimRetentionPolicy
kubectl explain statefulset.spec.updateStrategy
kubectl explain persistentvolume.spec.persistentVolumeReclaimPolicy
kubectl apply --dry-run=client -f stages/stage3/k8s/apps/redis/redis-sts.yaml -o yaml | head -n 20
```

You can also practice converting `emptyDir` to `volumeClaimTemplates` yourself in `learner-work/stage3/` (`booking-db-sts.yaml`, validated by `bash learner-work/stage3/check.sh`).

### PostgreSQL claim template (`identity-db-sts.yaml`)

```yaml
# Excerpt from stages/stage3/k8s/apps/identity-db/identity-db-sts.yaml
          volumeMounts:
            # Must match volumeClaimTemplates[].metadata.name exactly
            - name: pg-data
              mountPath: /var/lib/postgresql/data
          readinessProbe:
            exec:
              # Verifies PostgreSQL accepts connections, NOT that tables/rows exist
              command: ["pg_isready", "-U", "postgres", "-d", "identity"]
            initialDelaySeconds: 5
            periodSeconds: 5
  volumeClaimTemplates:
    - metadata:
        name: pg-data
      spec:
        accessModes: ["ReadWriteOnce"]
        resources:
          requests:
            storage: 1Gi
```

### Redis persistence configuration (`redis-sts.yaml`)

Mounting `/data` on `redis-0` is useless unless `redis-server` is instructed to flush state to `/data`. In `stages/stage3/k8s/apps/redis/redis-sts.yaml`, Apollo enables both AOF and RDB persistence:

```yaml
# Excerpt from stages/stage3/k8s/apps/redis/redis-sts.yaml
apiVersion: apps/v1
kind: StatefulSet
metadata:
  name: redis
  namespace: apollo-airlines-apps
spec:
  serviceName: redis-headless
  replicas: 1
  template:
    spec:
      containers:
        - name: redis
          image: redis:7-alpine
          ports:
            - containerPort: 6379
          command:
            - redis-server
            # Append-Only File: logs every write command to /data/appendonlydir/
            - --appendonly
            - "yes"
            # fsync the AOF buffer once per second in a background thread:
            # high throughput with up to ~1s crash-loss window (RPO ~1s)
            - --appendfsync
            - everysec
            # Periodic RDB binary snapshot: save dump.rdb if >=100 keys change in 60s
            - --save
            - "60"
            - "100"
          volumeMounts:
            - name: redis-data
              mountPath: /data
  volumeClaimTemplates:
    - metadata:
        name: redis-data
      spec:
        accessModes: ["ReadWriteOnce"]
        resources:
          requests:
            storage: 1Gi
```

When both AOF and RDB files exist on `/data` at startup, Redis replays the **AOF** because its durability window (`everysec`) is far tighter than the 60-second RDB snapshot.

Notice why `--appendonly` and `"yes"` (as well as `--appendfsync` / `everysec` and `--save` / `"60"` / `"100"`) are split into separate YAML array items under `command:`: Kubernetes passes `command:` directly to `execve()` as an `argv` array without invoking a shell. Writing `--appendonly yes` as one list item would pass a single argument containing a literal space, causing `redis-server` to fail startup. If you need zero-loss writes per command at the cost of much lower throughput, Redis offers `--appendfsync always`; Apollo chooses `everysec` as the standard production trade-off for its notification queue and Stage 7 search cache.

## Lab: verify Redis AOF replay across a Pod UID change

### 1. Inspect PVC association and live Redis persistence settings

```bash
kubectl get pod redis-0 -n apollo-airlines-apps \
  -o jsonpath='POD={.metadata.name} UID={.metadata.uid} CLAIM={.spec.volumes[?(@.name=="redis-data")].persistentVolumeClaim.claimName}{"\n"}'
kubectl exec -n apollo-airlines-apps redis-0 -- redis-cli CONFIG GET appendonly
kubectl exec -n apollo-airlines-apps redis-0 -- redis-cli CONFIG GET appendfsync
kubectl exec -n apollo-airlines-apps redis-0 -- ls -la /data
```

Expected output:

```text
POD=redis-0 UID=2b9e4a10-6f31-4c22-8d14-7e5c3a9b1f01 CLAIM=redis-data-redis-0
1) "appendonly"
2) "yes"
1) "appendfsync"
2) "everysec"
total 16
drwxrwxrwx    3 root     root          4096 Oct 24 12:00 .
drwxr-xr-x    1 root     root          4096 Oct 24 12:00 ..
drwxr-xr-x    2 redis    redis         4096 Oct 24 12:00 appendonlydir
```

### 2. Break: write a key to Redis and delete `redis-0`

Write a sentinel key, trigger `redis-cli BGREWRITEAOF` (just as `stages/stage3/scripts/verify.sh` does) and wait 2 seconds so `--appendfsync everysec` flushes the AOF to `/data/appendonlydir/`, then delete `redis-0` to force a Pod replacement:

```bash
kubectl exec -n apollo-airlines-apps redis-0 -- redis-cli SET lab:flight:AA101 "ON_TIME"
kubectl exec -n apollo-airlines-apps redis-0 -- redis-cli BGREWRITEAOF
sleep 2
kubectl delete pod redis-0 -n apollo-airlines-apps
kubectl wait --for=condition=Ready pod/redis-0 -n apollo-airlines-apps --timeout=60s
```

### 3. Recover: prove AOF replay restored the key across a new Pod UID

```bash
kubectl get pod redis-0 -n apollo-airlines-apps -o jsonpath='NEW_UID={.metadata.uid}{"\n"}'
kubectl exec -n apollo-airlines-apps redis-0 -- redis-cli GET lab:flight:AA101
kubectl exec -n apollo-airlines-apps redis-0 -- redis-cli DEL lab:flight:AA101
```

Expected output:

```text
NEW_UID=9f4c1d88-3a02-4e71-b520-1c8a6d4e2b99
ON_TIME
(integer) 1
```

`redis-0` restarted with a new UID and replayed `/data/appendonlydir/` into memory, recovering `ON_TIME`.

## Diagnosing immutable templates, stuck Terminating PVCs, and empty Redis restarts

| Symptom | Root cause | Diagnostic command | Fix |
|---|---|---|---|
| `StatefulSet` update rejected with `Forbidden: updates to statefulset spec for fields other than ...` | Attempted to edit immutable `volumeClaimTemplates` fields (e.g., `storageClassName` or `accessModes`) in place | `kubectl apply -f ...` error output | For storage expansion, edit the PVC directly (if SC has `allowVolumeExpansion: true`); otherwise orphan-delete (`--cascade=orphan`) and recreate the StatefulSet |
| Deleted PVC stuck in `Terminating` indefinitely | `kubernetes.io/pvc-protection` finalizer blocks deletion while a Pod still mounts the PVC | `kubectl describe pvc <pvc> -n apollo-airlines-apps` | Scale down or delete the consuming Pod first so the finalizer clears cleanly |
| `redis-0` comes back empty after Pod deletion despite having a `Bound` PVC | `--appendonly yes` / `--save` not configured, or Redis wrote to default working dir instead of `/data` | `kubectl exec -n apollo-airlines-apps redis-0 -- redis-cli CONFIG GET dir appendonly` | Confirm `dir` is `/data` and `appendonly` is `yes` in `redis-sts.yaml` |
| Rolling update stalls on ordinal `0` | Replacement Pod fails its `readinessProbe` (`pg_isready` / `redis-cli ping`); `OrderedReady` halts rollout | `kubectl rollout status sts/<name> -n apollo-airlines-apps` & `kubectl logs <name>-0 -n apollo-airlines-apps` | Fix the broken image/env/config; StatefulSet will not proceed until current ordinal is Ready |

## Day-2 StatefulSet myths

- **“Deleting a StatefulSet deletes its PVCs and data.”** False under Kubernetes defaults. `persistentVolumeClaimRetentionPolicy` defaults to `whenDeleted: Retain` and `whenScaled: Retain`. Only changing that policy to `Delete` (or explicitly deleting the PVC/namespace) removes claims.
- **“Attaching a PVC to Redis guarantees zero data loss on crash.”** False. First, Redis must be configured to persist (`--appendonly yes` or `--save`). Second, `--appendfsync everysec` leaves an intentional ~1-second crash-loss window in exchange for throughput.
- **“You can resize a StatefulSet's disk just by editing `volumeClaimTemplates.spec.resources.requests.storage` and re-applying.”** False on most clusters. `volumeClaimTemplates` is largely immutable in `apps/v1` (unless the `StatefulSetAutoDeletePVC` / volume expansion workflow is handled on the underlying PVCs directly, and the `StorageClass` supports `allowVolumeExpansion: true`).

## Check your understanding

<details>
<summary>1. You run `kubectl scale statefulset identity-db --replicas=0 -n apollo-airlines-apps`, wait 10 minutes, and scale back to `--replicas=1`. What happens to `pg-data-identity-db-0` and the `users` table?</summary>

Under Apollo's default retention policy (`whenScaled: Retain`), `pg-data-identity-db-0` stays `Bound` with all database files intact on the worker node while scaled to zero (though `identity` cannot serve logins during the outage). Scaling back to `1` creates a new `identity-db-0` Pod that automatically re-mounts `pg-data-identity-db-0` and serves all existing users.

</details>

<details>
<summary>2. An operator runs `kubectl delete pvc pg-data-booking-db-0 -n apollo-airlines-apps` while `booking-db-0` is running. Why does the command appear to hang, and what happens the moment `booking-db-0` is later deleted?</summary>

Kubernetes attaches the `kubernetes.io/pvc-protection` finalizer to any PVC mounted by an active Pod, placing the PVC in `Terminating` state to prevent pulling storage out from under a running database. The moment `booking-db-0` exits, the finalizer is removed, the PVC is deleted, and because kind's `standard` StorageClass sets `reclaimPolicy: Delete`, the `local-path` provisioner immediately wipes the backing directory and deletes the PV.

</details>

<details>
<summary>3. If `redis-0` crashes 300 milliseconds after acknowledging a `SET` command with `--appendfsync everysec`, is that key guaranteed to be on `/data` when `redis-0` restarts?</summary>

No. With `--appendfsync everysec`, Redis writes the command to the OS page cache and calls `fsync()` once per second on a background thread. An abrupt node power loss (or container crash before the buffer flushes) can lose up to roughly 1 second of acknowledged writes.

</details>

## Next

[Initialization and seeding](./initialization-and-seeding) examines what happens the very first time PostgreSQL boots on a blank PVC versus subsequent boots on a populated PVC, why init containers deadlock for database bootstrap, and how Apollo separates schema bootstrap from idempotent seed Jobs.

## References

- [Kubernetes StatefulSet Storage and PVC Retention](https://kubernetes.io/docs/concepts/workloads/controllers/statefulset/#persistentvolumeclaim-retention)
- [Kubernetes Storage Object in Use Protection (`pvc-protection`)](https://kubernetes.io/docs/concepts/storage/persistent-volumes/#storage-object-in-use-protection)
- [Redis Persistence (AOF and RDB)](https://redis.io/docs/latest/operate/oss_and_stack/management/persistence/)

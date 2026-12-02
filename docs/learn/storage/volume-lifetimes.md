---
title: "Volume lifetimes"
description: "Distinguish container restarts from Pod replacement and understand which storage survives each event in Apollo."
---

# Volume lifetimes

*Stage 3 · Mission Data*

:::info[What you will learn]
- Distinguish the three storage failure boundaries in Kubernetes: **process restart**, **container restart**, and **Pod replacement** (new UID).
- Trace how kubelet mounts container writable layers, `emptyDir`, `hostPath`, and PersistentVolume-backed directories inside a Linux mount namespace.
- Explain why `emptyDir` silently hides data-loss bugs during container crashes but wipes Apollo Airlines databases on Pod replacement.
- Inspect why Apollo mounts PostgreSQL PVCs at `/var/lib/postgresql/data` while setting `PGDATA=/var/lib/postgresql/data/pgdata`.
- Verify what kind's `local-path` persistent volume survives — and what it does **not** survive.

**Prerequisites:** [Stage 2](../../stage-2) networking and the [Pod lifecycle](../cluster/pods).
:::

## Why does Service stability hide database data loss?

In [Stage 2](../../stage-2), `booking-db`, `flight-db`, `identity-db`, and `redis` run as Deployments backed by `emptyDir` volumes. When a passenger books seat `12A` on flight `AA101`, `booking` inserts a row into `booking-db`, which flushes the transaction to `/var/lib/postgresql/data`. If the `booking-db` Pod is later evicted, rolled during an update, or deleted by `kubectl delete pod`, the Deployment's ReplicaSet creates a replacement Pod and the `booking-db` Service immediately routes traffic to the new Pod IP.

Service discovery succeeds, `/readyz` returns `200`, and the `booking` API keeps answering requests — yet every passenger reservation written since deployment is gone. Service stability restores a **network path** to the database; it says nothing about the **filesystem** mounted behind that socket.

Worse, `emptyDir` creates a dangerous false confidence during testing. If the `postgres` process inside the container crashes (for example, OOMKilled or killed by a failing liveness probe), kubelet restarts the container *inside the same Pod sandbox*. The `emptyDir` directory on the node survives, so the database reopens its files and the engineer concludes storage is durable. The data loss only triggers when the **Pod object itself** is replaced.

## Which object owns the directory on the node?

A Kubernetes **Volume** is a directory — optionally pre-populated with data — bind-mounted into a container's mount namespace at a declared `mountPath`. From PostgreSQL's perspective, `/var/lib/postgresql/data/pgdata` is an ordinary POSIX directory; PostgreSQL issues `open()`, `write()`, and `fsync()` syscalls without knowing whether the backing device is tmpfs, an overlayfs upperdir, a node-local ext4 directory, or a remote iSCSI/NVMe block volume.

Whether bytes survive an operational event depends on **which object owns the directory lifecycle** on the worker node:

<LayerStack
  title="Kubernetes Storage Lifetimes: Container -> Pod -> Cluster PV"
  subtitle="Match data durability to the layer that owns its lifecycle inside the worker node filesystem."
  direction="top-down"
  layers={[
    {
      id: "vl-container",
      name: "Container Writable Layer (overlayfs upperdir)",
      badge: "Destroyed on container restart",
      sublabel: "Mounts /tmp, /var/log inside container",
      tone: "danger",
      detail: "Scoped to one container instance. A process crash + restart allocates a fresh upperdir and loses uncommitted local scratch files.",
      items: ["Ephemeral scratch", "Crash/restart wipes it"],
    },
    {
      id: "vl-pod",
      name: "Pod Sandbox emptyDir (/var/lib/kubelet/pods/<UID>/volumes/...)",
      badge: "Destroyed on Pod deletion",
      sublabel: "Stage 1-2 bind-mount (pg-data)",
      tone: "warn",
      detail: "Survives container restarts inside the same Pod UID, so process crashes recover locally — but deleting or evicting the Pod wipes emptyDir completely.",
      items: ["Pod UID lifetime", "ReplicaSet replacement creates empty dir"],
    },
    {
      id: "vl-pv",
      name: "PersistentVolume (/var/local-path-provisioner/pvc-<id>...)",
      badge: "Outlives Pod UID",
      sublabel: "Stage 3 bind-mount (owned by PV/PVC)",
      tone: "workload",
      detail: "Owned by the PV/PVC lifecycle independently of the Pod UID. Replacing booking-db-0 re-mounts the exact same directory with all Postgres tables intact.",
      items: ["Independent of Pod UID", "Survives upgrades & rescheduling on PVC"],
    },
  ]}
/>

Keep the three lifecycle boundaries strictly separate:

1. **Process restart (inside the same container):** A supervisor restarts a child process without exiting PID 1. The container's overlayfs writable layer, `/tmp`, and all volume mounts remain untouched.
2. **Container restart (same Pod UID):** PID 1 exits or fails `livenessProbe`. Kubelet keeps the Pod sandbox (network namespace, Pod IP, cgroup parent, and `/var/lib/kubelet/pods/<pod-uid>/volumes/`), discards the old container's overlayfs writable layer, creates a fresh container, and re-bind-mounts the existing Pod volumes. Anything written to the container's root filesystem is lost; anything written to `emptyDir` survives.
3. **Pod replacement (new Pod UID):** A controller (`ReplicaSet` or `StatefulSet`) deletes the Pod object and creates a replacement. Even if a StatefulSet gives the new Pod the exact same name (`booking-db-0`), the API server assigns a **brand-new `metadata.uid`**. On the old node, kubelet tears down the sandbox and recursively removes `/var/lib/kubelet/pods/<old-uid>/`, wiping every `emptyDir`. On the target node, kubelet creates `/var/lib/kubelet/pods/<new-uid>/` with a brand-new empty directory — unless the volume is backed by an external lifecycle such as a `PersistentVolumeClaim`.

### Lifetime comparison across volume types

| Backing storage | Kubelet restarts container (same UID) | Pod replaced (new UID, same node) | Pod rescheduled to another node | Node filesystem / disk destroyed |
|---|---|---|---|---|
| Container writable layer (overlayfs) | Lost | Lost | Lost | Lost |
| `emptyDir` (disk or `medium: Memory`) | Survives | Lost | Lost | Lost |
| `hostPath` (fixed node directory) | Survives | Survives (if scheduled on same node) | Unavailable (different host path) | Lost |
| kind `local-path` PV (`standard` StorageClass) | Survives | Survives (PV `nodeAffinity` pins to same node) | Blocked (`Pending` until original node returns) | Lost |
| Network block PV (e.g., AWS EBS / GCE PD) | Survives | Survives | Survives (detached & reattached within same AZ) | Survives host loss (volume is remote) |

## What persistent volumes do NOT guarantee

| Mechanism | What it does | What it does **NOT** do |
|---|---|---|
| **Volume bind-mount (`volumeMounts`)** | Exposes a node directory or block filesystem inside the container's mount namespace | Does **not** verify that the application flushes writes to disk or converts `emptyDir` into durable storage |
| **`PersistentVolume` (PV)** | Decouples a storage unit's lifetime from any single Pod UID | Does **not** replicate data across nodes, take snapshots, or survive permanent loss of a `local-path` node |
| **`local-path` PV (`standard` StorageClass)** | Provisions a node-local directory under `/var/local-path-provisioner/` | Does **not** enforce hard `1Gi` disk quotas or protect against accidental `DELETE`/`DROP TABLE` SQL statements |
| **Database `Service` (`ClusterIP`)** | Routes TCP traffic to Ready backend Pods by label selector | Does **not** bind storage, preserve files, or verify that a restarted Pod holds prior rows |

## How Stage 3 swaps emptyDir for a PGDATA subdirectory

Before reading or writing storage manifests, inspect the cluster's API schema directly with `kubectl api-resources` and `kubectl explain` so you know which fields belong on `Pod.spec.volumes` versus `StatefulSet.spec.volumeClaimTemplates`:

```bash
kubectl api-resources | grep -E 'persistentvolume|statefulset'
kubectl explain pod.spec.volumes.persistentVolumeClaim
kubectl explain statefulset.spec.volumeClaimTemplates.spec
kubectl apply --dry-run=client -f stages/stage3/k8s/apps/booking-db/booking-db-sts.yaml -o yaml | head -n 20
```

In Stages 1 and 2, Apollo's databases declared ephemeral Pod-scoped storage:

```yaml
# Stages 1 & 2 (ephemeral — loses all rows on Pod replacement)
volumes:
  - name: pg-data
    emptyDir: {}
```

In Stage 3 (`stages/stage3/k8s/apps/booking-db/booking-db-sts.yaml`), the database container mounts a PVC-backed volume and explicitly places `PGDATA` inside a subdirectory:

```yaml
# Excerpt from stages/stage3/k8s/apps/booking-db/booking-db-sts.yaml
apiVersion: apps/v1
kind: StatefulSet
metadata:
  name: booking-db
  namespace: apollo-airlines-apps
spec:
  serviceName: booking-db-headless
  replicas: 1
  template:
    spec:
      containers:
        - name: postgres
          image: postgres:15-alpine
          env:
            - name: POSTGRES_DB
              value: "booking"
            # Subdirectory inside the mount prevents initdb failure when a
            # filesystem root contains lost+found or provisioner metadata.
            - name: PGDATA
              value: /var/lib/postgresql/data/pgdata
          volumeMounts:
            # Mounts the PVC generated from volumeClaimTemplates[name=pg-data]
            - name: pg-data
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

### Why `PGDATA` uses a subdirectory

Block-storage filesystems (ext4/xfs on AWS EBS, GCE PD, or local loopback mounts) automatically create a `lost+found/` directory at the mount root. When PostgreSQL runs `initdb` on first start, it refuses to initialize a non-empty `PGDATA` directory (`initdb: error: directory "/var/lib/postgresql/data" exists but is not empty`). Setting `PGDATA=/var/lib/postgresql/data/pgdata` keeps the mount root clean and ensures the exact same manifest works identically on kind (`local-path`) and cloud block storage.

To practice converting `booking-db` from `emptyDir` to a `StatefulSet` with `volumeClaimTemplates` before bootstrapping the full Stage 3 cluster, run the Author-Before-Bootstrap lab in `Apollo11`'s `learner-work/stage3/` (`learner-work/stage3/starter/booking-db-dep.yaml` → `StatefulSet` validated with `bash learner-work/stage3/check.sh`).

### Stage 3 stateful mounts across Apollo Airlines

| Workload | Namespace | Container `mountPath` | Data path inside volume | Claim name |
|---|---|---|---|---|
| `identity-db` | `apollo-airlines-apps` | `/var/lib/postgresql/data` | `/var/lib/postgresql/data/pgdata` | `pg-data-identity-db-0` |
| `flight-db` | `apollo-airlines-apps` | `/var/lib/postgresql/data` | `/var/lib/postgresql/data/pgdata` | `pg-data-flight-db-0` |
| `booking-db` | `apollo-airlines-apps` | `/var/lib/postgresql/data` | `/var/lib/postgresql/data/pgdata` | `pg-data-booking-db-0` |
| `redis` | `apollo-airlines-apps` | `/data` | `/data/appendonlydir/` & `/data/dump.rdb` | `redis-data-redis-0` |

## Lab: force a Pod replacement and verify row survival across UIDs

Ensure Stage 3 is running (`./stages/stage3/scripts/apply.sh`).

### 1. Inspect the Pod UID, volume mount, and `PGDATA` files

```bash
kubectl get pod booking-db-0 -n apollo-airlines-apps \
  -o custom-columns=NAME:.metadata.name,UID:.metadata.uid,NODE:.spec.nodeName,CLAIM:.spec.volumes[0].persistentVolumeClaim.claimName
```

Expected output (UID and node name will differ in your cluster):

```text
NAME           UID                                    NODE                    CLAIM
booking-db-0   7c2a9f41-8b1e-4d90-9f12-3a6e1d8c4b02   apollo11-worker         pg-data-booking-db-0
```

Verify that PostgreSQL actually stores its database files under the mounted `PGDATA` subdirectory:

```bash
kubectl exec -n apollo-airlines-apps booking-db-0 -- ls -la /var/lib/postgresql/data/pgdata | head -n 8
```

Expected output:

```text
total 64
drwx------    19 postgres postgres      4096 Oct 24 12:00 .
drwxrwxrwx     3 root     root          4096 Oct 24 12:00 ..
-rw-------     1 postgres postgres         3 Oct 24 12:00 PG_VERSION
drwx------     5 postgres postgres      4096 Oct 24 12:00 base
drwx------     2 postgres postgres      4096 Oct 24 12:00 global
-rw-------     1 postgres postgres      4796 Oct 24 12:00 pg_hba.conf
-rw-------     1 postgres postgres      1636 Oct 24 12:00 pg_ident.conf
```

### 2. Break: write a sentinel record, then replace the Pod

Insert a distinct test booking directly so you are not relying on seed data (which setup scripts could recreate):

```bash
kubectl exec -n apollo-airlines-apps booking-db-0 -- \
  psql -U postgres -d booking -c \
  "INSERT INTO bookings (booking_reference, user_id, flight_id, seat_number, status)
   VALUES ('LAB-VOL-001', gen_random_uuid(), gen_random_uuid(), '12A', 'CONFIRMED');"
```

Now delete `booking-db-0` to force a **Pod replacement** (crossing the UID boundary, not merely a container restart):

```bash
kubectl delete pod booking-db-0 -n apollo-airlines-apps
kubectl wait --for=condition=Ready pod/booking-db-0 -n apollo-airlines-apps --timeout=60s
```

### 3. Recover and prove survival across a new Pod UID

Compare the new UID against the UID recorded in Step 1, and query the sentinel row:

```bash
kubectl get pod booking-db-0 -n apollo-airlines-apps \
  -o custom-columns=NAME:.metadata.name,UID:.metadata.uid,NODE:.spec.nodeName
kubectl exec -n apollo-airlines-apps booking-db-0 -- \
  psql -U postgres -d booking -tAc \
  "SELECT booking_reference, seat_number, status FROM bookings WHERE booking_reference='LAB-VOL-001';"
```

Expected output:

```text
NAME           UID                                    NODE
booking-db-0   e41b0c98-2f7d-4a31-8c55-91d0f2a7e613   apollo11-worker
LAB-VOL-001|12A|CONFIRMED
```

The UID changed (`7c2a9f41...` → `e41b0c98...`), proving a brand-new Pod object was created, yet `LAB-VOL-001` survived because `pg-data-booking-db-0` outlived the old Pod sandbox. Clean up the sentinel row:

```bash
kubectl exec -n apollo-airlines-apps booking-db-0 -- \
  psql -U postgres -d booking -c "DELETE FROM bookings WHERE booking_reference='LAB-VOL-001';"
```

For an end-to-end API booking survival test through Envoy Gateway, see the [Stage 3 walkthrough](../../stage-3).

## Diagnosing mount and persistence failures

| Symptom | Root cause | Diagnostic command | Fix |
|---|---|---|---|
| `initdb: error: directory "/var/lib/postgresql/data" exists but is not empty` | `PGDATA` points to the volume root containing `lost+found` or leftover files | `kubectl logs booking-db-0 -n apollo-airlines-apps` | Set `PGDATA=/var/lib/postgresql/data/pgdata` (subdirectory of `mountPath`) |
| Rows vanish after `kubectl rollout restart` or node drain, but survived earlier crashes | Database mounted `emptyDir` or wrote to container writable layer instead of a PVC | `kubectl get pod <pod> -n apollo-airlines-apps -o jsonpath='{.spec.volumes}'` | Replace `emptyDir` with a `persistentVolumeClaim` (or StatefulSet `volumeClaimTemplates`) |
| `Permission denied` on `/var/lib/postgresql/data/pgdata` | Volume root owned by `root:root` while container runs as non-root UID `postgres` (70 on Alpine) | `kubectl exec <pod> -n apollo-airlines-apps -- ls -ld /var/lib/postgresql/data` | Set `securityContext.fsGroup` or initialize ownership via entrypoint/subpath |
| Pod stuck `ContainerCreating` with `FailedMount` | Node directory or block volume cannot attach/mount (e.g., busy device or missing host dir) | `kubectl describe pod <pod> -n apollo-airlines-apps` | Inspect Events for `FailedAttachVolume`/`FailedMount` and check node storage health |

## Lifetime traps to avoid

- **“The container restarted and my rows are still there, so storage is persistent.”** False. A container restart reuses the existing Pod sandbox and its `emptyDir`. Always verify persistence across a **Pod replacement** (confirming `metadata.uid` changed).
- **“The database Service name stayed `booking-db`, so the database did not lose data.”** False. A Service routes TCP packets to whatever Ready Pod matches its label selector; it neither inspects nor preserves database files.
- **“A PersistentVolume guarantees my data cannot be lost.”** False. A PV only decouples storage lifetime from a single Pod. Hardware failure on a local-path node, accidental PVC deletion under `reclaimPolicy: Delete`, or an accidental `DROP TABLE` still destroys the data.

## Check your understanding

<details>
<summary>1. During a Stage 2 incident, `booking-db`'s `postgres` process hits an OOM error and kubelet restarts the container (`RESTARTS: 1`). Are bookings created before the OOM still present? What if an operator runs `kubectl delete pod` instead?</summary>

After the OOM container restart, bookings written to `emptyDir` are **still present** because kubelet preserved the Pod sandbox (same Pod UID) and re-mounted the existing `emptyDir` directory. If the operator deletes the Pod, the Deployment creates a new Pod with a new UID and a blank `emptyDir`, permanently wiping those bookings.

</details>

<details>
<summary>2. Why does Stage 3 mount the PVC at `/var/lib/postgresql/data` and set `PGDATA=/var/lib/postgresql/data/pgdata` instead of mounting directly at `/var/lib/postgresql/data/pgdata`?</summary>

If the volume root itself is used as `PGDATA`, any filesystem metadata directory such as ext4's `lost+found` causes `initdb` to abort on first boot because the target directory is not empty. Mounting at `/var/lib/postgresql/data` and placing `PGDATA` in a subdirectory guarantees `initdb` starts in an empty directory across both kind's `local-path` and cloud block devices.

</details>

<details>
<summary>3. In Stage 3 on kind, `apollo11-worker` is temporarily stopped and restarted 5 minutes later. What happens to `booking-db-0`'s data compared to permanently deleting the `apollo11-worker` Docker container?</summary>

During a temporary node stop, the local-path directory still exists inside the node container's filesystem; `booking-db-0` is unavailable while the node is down, then re-mounts the directory when the node returns. Permanently deleting the `apollo11-worker` container destroys that filesystem — the PVC/PV metadata in etcd cannot reconstruct the lost bytes.

</details>

## Next

[Claims and provisioning](./claims-and-provisioning) traces how a Pod's `PersistentVolumeClaim` is matched to a `StorageClass`, dynamically provisioned on a specific node via `WaitForFirstConsumer`, and bound to a `PersistentVolume`.

## References

- [Kubernetes Volumes and container restarts](https://kubernetes.io/docs/concepts/storage/volumes/#why-volumes-are-important)
- [Kubernetes `emptyDir` volume lifecycle](https://kubernetes.io/docs/concepts/storage/volumes/#emptydir)
- [PostgreSQL `initdb` and `PGDATA` requirements](https://www.postgresql.org/docs/15/app-initdb.html)

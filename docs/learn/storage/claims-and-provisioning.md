---
title: "Claims and provisioning"
description: "Follow PVC -> PV -> StorageClass -> node disk on Stage 3, and understand WaitForFirstConsumer and ReadWriteOnce."
---

# Claims and provisioning

*Stage 3 · Mission Data*

:::info[What you will build and learn]
- Separate the three Kubernetes storage objects: **`PVC`** (request), **`PV`** (actual volume), and **`StorageClass`** (automated provisioner).
- Trace the full **CSI provisioning & mount lifecycle** (`StorageClass → PVC → PV → VolumeAttachment → NodeStageVolume → NodePublishVolume`) and the **PV Reclaim Policy state machine**.
- Trace `pg-data-identity-db-0` all the way down to the actual Postgres files inside `kind`.
- Understand **`WaitForFirstConsumer`** (why a PVC waits for Pod scheduling) and **`ReadWriteOnce`** (node-scoped access).
:::

When an app needs disk, it shouldn't have to know whether the cluster runs on `kind`, AWS EBS, or Ceph. Kubernetes separates **asking for storage** from **providing storage**:

<StorageClaimFlowViz />

| Object | Scope | Who creates it? | Role |
|---|---|---|---|
| **`PersistentVolumeClaim` (`PVC`)** | Namespaced | App / `StatefulSet` | *"Give me 1Gi of `ReadWriteOnce` storage."* |
| **`PersistentVolume` (`PV`)** | Cluster-wide | Provisioner (or admin) | The actual backing disk (`local-path` directory or EBS volume) bound 1:1 to a `PVC`. |
| **`StorageClass` (`SC`)** | Cluster-wide | Cluster admin | Recipe telling the provisioner (`rancher.io/local-path` in `kind`) how to create a `PV` on demand. |

## CSI dynamic provisioning and mount lifecycle

Behind a `Bound` PVC, Kubernetes runs a multi-step provisioning and node-mount sequence:

1. **Provision (`StorageClass → PVC → PV`):** When a `PVC` binds (after scheduling under `WaitForFirstConsumer`), the CSI external-provisioner (or `local-path-provisioner` in `kind`) creates the backing disk and a matching **`PV`** bound 1:1 to that `PVC`.
2. **Attach (`attachdetach-controller → VolumeAttachment`):** For attachable block storage (such as AWS EBS or GCE PD), `attachdetach-controller` creates a **`VolumeAttachment`** object so the CSI controller attaches the block device to the scheduled worker node.
3. **Stage (`kubelet → NodeStageVolume`):** Once attached, `kubelet` calls the CSI node plugin's **`NodeStageVolume`** RPC to format the device (if blank) and mount it to a single global staging directory on that worker node.
4. **Publish (`kubelet → NodePublishVolume`):** Finally, `kubelet` calls **`NodePublishVolume`** to bind-mount that staged directory into the Pod's mount namespace at the container's `mountPath`. *(In `kind`, `rancher.io/local-path` creates a host directory on the scheduled node directly, skipping remote `VolumeAttachment` and `NodeStageVolume`.)*

## PV Reclaim Policy state machine (`Available → Bound → Released → Delete/Retain`)

Every `PV` follows a one-way lifecycle governed by its `persistentVolumeReclaimPolicy`:

```text
Available ──(PVC binds)──▶ Bound ──(PVC deleted)──▶ Released ──┬──(Delete)──▶ Backing disk + PV deleted
                                                               └──(Retain)──▶ PV + disk kept (locked)
```

- **`Delete` (default on dynamic `StorageClass`es):** When the `PVC` is deleted, the `PV` transitions briefly through `Released` and the provisioner deletes both the `PV` object and the underlying disk/directory.
- **`Retain` (recommended for production databases):** Deleting the `PVC` moves the `PV` to **`Released`**, leaving both the `PV` and all data on disk intact.
- **Why a `Released` `Retain` PV never auto-transitions back to `Available`:** Its disk blocks still hold the previous workload's unscrubbed data. Automatically resetting `Released` → `Available` would allow another `PVC` (potentially in another namespace or tenant) to bind and read leftover bytes (**cross-tenant data leakage**). An operator must manually back up, wipe/scrub the disk, and delete the `PV`—or deliberately clear `pv.spec.claimRef`.

## Step 1: Trace a live Stage 3 PVC down to the bytes on disk

Run these commands against your live Stage 3 cluster to follow `identity-db-0`'s storage chain from Kubernetes API down to the worker node's filesystem:

```bash
kubectl get sc
kubectl get pvc,pv -n apollo-airlines-apps
PV=$(kubectl get pvc pg-data-identity-db-0 -n apollo-airlines-apps -o jsonpath='{.spec.volumeName}')
NODE=$(kubectl get pod identity-db-0 -n apollo-airlines-apps -o jsonpath='{.spec.nodeName}')
VOL_PATH=$(kubectl get pv "$PV" -o jsonpath='{.spec.hostPath.path}{.spec.local.path}')
echo "PV=$PV on NODE=$NODE at $VOL_PATH"
docker exec "$NODE" ls "$VOL_PATH/pgdata" | head -n 6
```

You will see `PG_VERSION`, `base`, and `pg_wal`—PostgreSQL's actual data files sitting on that specific worker node container.

Expected `kubectl get sc` and `kubectl get pvc` output on Stage 3:

```text
$ kubectl get sc
NAME                 PROVISIONER             RECLAIMPOLICY   VOLUMEBINDINGMODE      ALLOWVOLUMEEXPANSION
standard (default)   rancher.io/local-path   Delete          WaitForFirstConsumer   false

$ kubectl get pvc -n apollo-airlines-apps
NAME                   STATUS    VOLUME                                     CAPACITY   ACCESS MODES   STORAGECLASS
pg-backups             Pending                                                                        standard
pg-data-booking-db-0   Bound     pvc-9b2e...                                1Gi        RWO            standard
pg-data-identity-db-0  Bound     pvc-4a1c...                                1Gi        RWO            standard
```

*(Notice `pg-backups` starts `Pending` until a `pg-backup` Job Pod schedules—see `WaitForFirstConsumer` below.)*

Two columns of `kubectl get sc` matter later:

- **`ALLOWVOLUMEEXPANSION false`:** you cannot grow these claims. A `kubectl patch pvc … storage: 2Gi` is refused with `only dynamically provisioned pvc can be resized and the storageclass that provisions the pvc must support resize`. Classes backed by CSI block drivers usually allow it.
- **`CAPACITY 1Gi` is a request, not a quota, on local-path.** The provisioner creates a plain directory, so the database can grow until the node's filesystem is full, and `df` inside the Pod shows the node's disk. See [Capacity on `local-path`](../../operate/postgres-and-pvcs.md#capacity-on-local-path-and-disk-full-symptoms) in the operate guide for how to measure real usage.

## Authoring a standalone PVC (`pg-backups`)

StatefulSets stamp out claims via `volumeClaimTemplates`, whereas a Deployment or CronJob mounts a standalone `PersistentVolumeClaim` (like [`stages/stage3/k8s/jobs/pg-backup-cronjob.yaml`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage3/k8s/jobs/pg-backup-cronjob.yaml)):

```yaml
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: pg-backups
  namespace: apollo-airlines-apps
spec:
  accessModes: ["ReadWriteOnce"]    # one node mounts read-write
  resources:
    requests:
      storage: 1Gi
  # storageClassName omitted -> uses the cluster default ("standard")
```

## Debugging provisioning, stuck `Terminating` PVCs, and `Released` PVs

| Symptom | Cause | Safe check / recovery |
|---|---|---|
| PVC stays `Pending` even after a Pod schedules | Dynamic provisioner error or missing `StorageClass` | `kubectl describe pvc <name> -n apollo-airlines-apps`; inspect provisioner logs:<br />`kubectl -n local-path-storage logs -l app=local-path-provisioner --tail=50` |
| PVC stuck `Terminating` after `kubectl delete pvc` | `kubernetes.io/pvc-protection` finalizer prevents deleting a claim still mounted by a Pod | Find and delete or scale down the mounting Pod first (`kubectl get pods -n apollo-airlines-apps -o wide`); do **not** strip `finalizers` while a Pod still writes to it |
| Pod event `volume node affinity conflict` | The bound local-path PV lives on a cordoned, drained or missing node | `kubectl get pv <pv> -o jsonpath='{.spec.nodeAffinity}'`; `kubectl uncordon <node>` |
| `Retain`-policy PV shows `Released` after PVC deletion | `Retain` keeps the data intact, but `pv.spec.claimRef` still locks it to the deleted PVC's UID | Back up or inspect the node path, then clear `claimRef` (`kubectl patch pv <pv> --type json -p '[{"op":"remove","path":"/spec/claimRef"}]'`) only when intentionally rebinding to a new PVC |

To practise this table on throw-away claims (a claim with a missing class, and a claim stuck in `Terminating`), see [Operate PostgreSQL, Redis and PVCs, Tasks 4–5](../../operate/postgres-and-pvcs.md#task-4-debug-a-pending-pvc).

## Two critical rules: `WaitForFirstConsumer` and `ReadWriteOnce`

<StorageBindingViz />

1. **`WaitForFirstConsumer` prevents stranded volumes:** Inspect `standard` with `kubectl get sc standard -o yaml` and notice `volumeBindingMode: WaitForFirstConsumer`. Instead of creating a PV on a random node the instant a PVC appears, Kubernetes **waits until `kube-scheduler` picks a worker node for the Pod**, then creates the PV on *that* node. (A brand-new PVC showing `Pending` before its Pod schedules is completely normal!)
2. **`ReadWriteOnce` (`RWO`) is node-scoped, not Pod-scoped:** Two Pods on the **same** worker node can mount an RWO volume at once, whereas a Pod that needs a node-local PV pinned to worker 1 cannot run on a **different** worker: the scheduler refuses it up front (`FailedScheduling … volume node affinity conflict`) and leaves it `Pending`. (`Multi-Attach error` is the equivalent symptom for attachable block volumes such as EBS, when the disk is still attached to another node.)

*(You will test this live by cordoning `identity-db-0`'s pinned node and watching Kubernetes refuse to move `identity-db-0` to the other worker in Step 7 of the [Stage 3 walkthrough](../../stage-3).)*

### Non-root volume permissions (`fsGroup` & `OnRootMismatch`)

When a non-root database container (`runAsUser: 999` for Postgres) mounts a freshly provisioned block volume owned by `root`, startup fails with `Permission denied` unless you set `pod.spec.securityContext.fsGroup` so `kubelet` makes the mount group-writable. On large data volumes containing millions of files, pair it with `fsGroupChangePolicy: OnRootMismatch` so `kubelet` only changes ownership when the root directory disagrees—preventing minutes-long container startup stalls on every restart.

## Under the hood (optional)

<details>
<summary>Under the hood (optional): accessModes (RWO, RWOP, ROX, RWX) and storageClassName rules</summary>

1. **Access modes:** `ReadWriteOnce` (`RWO` — read/write by one node), `ReadWriteOncePod` (`RWOP` — strict single-Pod lock), `ReadOnlyMany` (`ROX` — many nodes read-only), `ReadWriteMany` (`RWX` — shared filesystem like NFS/EFS across many nodes).
2. **`storageClassName` subtle difference:** Omitting `storageClassName` uses the cluster's default `StorageClass` (`standard`). Setting `storageClassName: ""` (empty string) disables dynamic provisioning and expects a pre-created static PV.
3. **Binding annotation:** During `WaitForFirstConsumer`, `kube-scheduler` writes `volume.kubernetes.io/selected-node` onto the PVC so the `local-path-provisioner` helper Pod knows which worker node to create the directory on.

</details>

## Check your understanding

<KnowledgeCheck
  title="Check your understanding: claims and provisioning"
  questions={[
    {
      question: "A newly created PVC with volumeBindingMode: WaitForFirstConsumer shows STATUS: Pending before its Pod is scheduled. Is it broken?",
      options: [
        "Yes—dynamic provisioning failed.",
        "No—WaitForFirstConsumer intentionally delays binding until kube-scheduler picks a node for the first Pod that uses it.",
        "Yes—WaitForFirstConsumer only works on cloud clusters."
      ],
      answer: 1,
      explanation: "Waiting for the Pod's scheduling decision guarantees the PV is created in the same node/zone where the Pod can actually mount it."
    },
    {
      question: "Why can't identity-db-0 reschedule onto apollo11-worker2 if apollo11-worker is cordoned?",
      options: [
        "The bound PV has nodeAffinity pinning it to apollo11-worker, where its local-path directory lives.",
        "StatefulSets can only run on worker1.",
        "kube-proxy blocks cross-node Postgres mounts."
      ],
      answer: 0,
      explanation: "local-path PVs are node-local directories pinned by nodeAffinity; moving the Pod to another node would strand it away from its data."
    },
    {
      question: "Who creates the PersistentVolumeClaim and who creates the PersistentVolume in Stage 3?",
      options: [
        "You write both by hand.",
        "The StatefulSet's volumeClaimTemplates creates the PVC, and the StorageClass provisioner (local-path) dynamically creates and binds the PV.",
        "CoreDNS creates both."
      ],
      answer: 1,
      explanation: "Dynamic provisioning eliminates hand-crafting PVs for every database instance."
    }
  ]}
/>

Next: [StatefulSets and headless DNS](./statefulsets-and-headless-dns) shows why databases don't use ordinary `Deployment`s and why Apollo gives each database two Services.

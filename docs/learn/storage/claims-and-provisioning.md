---
title: "Claims and provisioning"
description: "Follow a storage request through PVC, PV and StorageClass, then diagnose Pending claims and node placement."
---

# Claims and provisioning

*Stage 3 · Mission Data*

:::info[What you will learn]
- Trace the three-object storage contract (**`PersistentVolumeClaim` → `PersistentVolume` → `StorageClass`**) and explain which object is namespaced versus cluster-scoped.
- Walk through the exact control-plane handoff during dynamic provisioning with **`volumeBindingMode: WaitForFirstConsumer`**.
- Explain why `WaitForFirstConsumer` prevents unschedulable Pods on multi-node clusters and why a `Pending` PVC is normal before a consuming Pod exists.
- Distinguish **`ReadWriteOnce` (node-scoped)** from **`ReadWriteOncePod` (Pod-scoped)** and **`ReadWriteMany`**, without mistaking access modes for database locking.
- Prove local-path PV `nodeAffinity` pinning in a live cordon/uncordon experiment.

**Prerequisites:** [Volume lifetimes](./volume-lifetimes).
:::

## Why workloads cannot hardcode node disk paths

[Volume lifetimes](./volume-lifetimes) showed why Apollo Airlines databases need storage that outlives individual Pods. If `identity-db-sts.yaml` hardcoded a `hostPath` directory like `/mnt/disks/identity-db`, the application manifest would become tightly coupled to node topology and storage administration:

- You would have to manually pre-create directories and manage permissions on specific worker nodes.
- The manifest would fail to port unchanged from a local kind cluster (`local-path`) to AWS EKS (`ebs.csi.aws.com`) or GKE (`pd.csi.storage.gke.io`).
- Nothing would prevent two different workloads from accidentally mounting the same node path.

Kubernetes solves this by decoupling **what the workload needs** (capacity, access mode, storage tier) from **how the cluster supplies it** (local directories, cloud block disks, NFS shares).

## How PVC, PV, and StorageClass hand off a storage request

Three API objects bridge a Pod's `volumeMounts` entry to physical storage on disk:

| API Object | Scope | Role | Created by |
|---|---|---|---|
| **`PersistentVolumeClaim` (PVC)** | Namespace | Workload's storage request (`storage`, `accessModes`, `storageClassName`) | Application author or StatefulSet controller |
| **`PersistentVolume` (PV)** | Cluster | Representation of a provisioned storage unit (backend path/volume ID, `nodeAffinity`, `reclaimPolicy`) | Storage provisioner (dynamic) or cluster admin (static) |
| **`StorageClass` (SC)** | Cluster | Provisioning policy: which provisioner plugin to call, `volumeBindingMode`, `reclaimPolicy`, and driver parameters | Cluster admin / platform team |

The Kubernetes API objects live in etcd; they contain **metadata only**, never your database bytes. Once bound, the PVC and PV form an exclusive 1:1 pair: `pvc.spec.volumeName` points to the PV, and `pv.spec.claimRef` points back to the PVC's namespace, name, and UID.

### Dynamic provisioning with `WaitForFirstConsumer`

When a workload creates a PVC referencing a `StorageClass` with `volumeBindingMode: WaitForFirstConsumer` (the default on kind's `standard` StorageClass and modern cloud CSI drivers), provisioning is intentionally **delayed** until the scheduler places the first consuming Pod:

<FlowStepper
  title="WaitForFirstConsumer Dynamic Provisioning Handshake"
  subtitle="local-path-provisioner delays creating the host directory and PV until kube-scheduler picks a Node for the Pod."
  viewBox="0 0 780 240"
  nodes={[
    {id: "sts", label: "StatefulSet Controller", sublabel: "Creates PVC + Pod", x: 105, y: 120, width: 165, height: 64, tone: "control"},
    {id: "api", label: "API Server", sublabel: "PVC Pending -> Bound", x: 325, y: 120, width: 155, height: 64, tone: "data"},
    {id: "sched", label: "kube-scheduler", sublabel: "Chooses feasible Node", x: 545, y: 55, width: 165, height: 60, tone: "control"},
    {id: "prov", label: "local-path-provisioner", sublabel: "Helper Pod mkdir + PV", x: 545, y: 185, width: 175, height: 60, tone: "warn"},
    {id: "kub", label: "kubelet (worker)", sublabel: "Mounts PV -> /pgdata", x: 760, y: 120, width: 155, height: 64, tone: "workload"},
  ]}
  edges={[
    {id: "e-create", from: "sts", to: "api", label: "Create PVC + Pod", tone: "control"},
    {id: "e-sel", from: "sched", to: "api", label: "Annotate selected-node", tone: "control"},
    {id: "e-prov", from: "api", to: "prov", label: "Watch selected-node", dashed: true, tone: "warn"},
    {id: "e-pv", from: "prov", to: "api", label: "Create PV (nodeAffinity)", tone: "data"},
    {id: "e-bind", from: "api", to: "kub", label: "Bind Pod + Mount PV", tone: "workload"},
  ]}
  steps={[
    {
      title: "1. StatefulSet creates Pending PVC + identity-db-0 Pod",
      badge: "WaitForFirstConsumer",
      description: "StatefulSet creates PVC pg-data-identity-db-0 (Phase: Pending) and Pod identity-db-0. WaitForFirstConsumer tells local-path-provisioner NOT to create a PV yet.",
      activeNodes: ["sts", "api"],
      activeEdges: ["e-create"],
    },
    {
      title: "2. kube-scheduler picks worker and annotates PVC",
      badge: "selected-node",
      description: "Scheduler evaluates CPU, memory, taints, and affinity, picks apollo11-worker, and stamps volume.kubernetes.io/selected-node=apollo11-worker on the PVC.",
      activeNodes: ["sched", "api"],
      activeEdges: ["e-sel"],
    },
    {
      title: "3. Provisioner runs helper Pod to mkdir on chosen worker",
      badge: "On-node mkdir",
      description: "local-path-provisioner sees the annotation and launches a helper Pod on apollo11-worker to create /var/local-path-provisioner/pvc-....",
      activeNodes: ["api", "prov"],
      activeEdges: ["e-prov"],
    },
    {
      title: "4. PV created with nodeAffinity -> PVC <-> PV Bound",
      badge: "Phase: Bound",
      description: "Provisioner creates the PV pinned to apollo11-worker via spec.nodeAffinity, and Kubernetes binds pg-data-identity-db-0 <-> PV.",
      activeNodes: ["prov", "api"],
      activeEdges: ["e-pv"],
    },
    {
      title: "5. Pod binds to apollo11-worker and kubelet starts Postgres",
      badge: "Running",
      description: "Scheduler binds identity-db-0 to apollo11-worker; kubelet bind-mounts the host PV directory into /var/lib/postgresql/data and launches postgres.",
      activeNodes: ["api", "kub"],
      activeEdges: ["e-bind"],
    },
  ]}
/>

Why does delayed binding matter? Under `volumeBindingMode: Immediate`, the provisioner creates the PV the moment the PVC is submitted — before any Pod exists. If the provisioner picks `apollo11-worker2` (or `us-east-1b` in AWS), and the scheduler later cannot place `identity-db-0` there due to taints, resource limits, or topology constraints, the Pod deadlocks in `Pending` (`volume node affinity conflict`). `WaitForFirstConsumer` lets the scheduler choose the node first, then instructs the provisioner to materialize the storage in that exact topology domain.

### Access modes are mount rules, not database locks

| Access mode | Short | Mount concurrency boundary | Typical backing storage |
|---|---|---|---|
| `ReadWriteOnce` | `RWO` | Read-write by Pods on a **single node** at a time | Local disk (`local-path`), AWS EBS, GCE PD |
| `ReadWriteOncePod` | `RWOP` | Read-write by a **single Pod** across the entire cluster (CSI driver dependent) | Modern CSI block drivers (v1.29+ GA) |
| `ReadOnlyMany` | `ROX` | Read-only by Pods on **multiple nodes** simultaneously | NFS, EFS, CephFS, pre-populated block snapshots |
| `ReadWriteMany` | `RWX` | Read-write by Pods on **multiple nodes** simultaneously | NFS, AWS EFS, Azure Files, CephFS |

:::warning[`ReadWriteOnce` does NOT block two Pods on the same node]
`RWO` restricts attachment to one **node**, not one **Pod**. If a Deployment with `replicas: 2` references a single RWO PVC and both replicas land on `apollo11-worker`, kubelet mounts the same directory into both containers simultaneously. Two PostgreSQL processes writing to the same `PGDATA` directory will corrupt the database immediately. Always give each database instance its own PVC.
:::

## What PVC, PV, and StorageClass do NOT do

| Object / Field | What it does | What it does **NOT** do |
|---|---|---|
| **`PersistentVolumeClaim` (PVC)** | Stores a namespaced storage request in etcd and binds 1:1 to a PV | Does **not** store database bytes itself or enforce database-level locking |
| **`requests.storage: 1Gi` (`local-path`)** | Records capacity for scheduler/quota accounting | Does **not** enforce a hard filesystem quota on kind's `rancher.io/local-path` (`hostPath` directory) |
| **`ReadWriteOnce` (`RWO`)** | Limits volume attachment to a single worker node at a time | Does **not** prevent two Pods on that same node from mounting the volume concurrently |
| **`StorageClass` (`standard`)** | Controls provisioner plugin, `volumeBindingMode`, and `reclaimPolicy` | Does **not** sit in the runtime read/write I/O data path after the PV is mounted |
| **`STATUS: Bound`** | Confirms a 1:1 binding exists between PVC and PV | Does **not** imply backups, replication, or `reclaimPolicy: Retain` |

## Inspecting the storage schema and Stage 3 claims

Use `kubectl api-resources`, `kubectl explain`, and `--dry-run=client -o yaml` to inspect the exact API scope and required fields for storage objects:

```bash
kubectl api-resources | grep -E 'persistentvolume|storageclass'
kubectl explain persistentvolumeclaim.spec
kubectl explain persistentvolume.spec
kubectl explain storageclass
kubectl apply --dry-run=client -f stages/stage3/k8s/jobs/pg-backup-cronjob.yaml -o yaml | head -n 15
```

In Stage 3, Apollo does not hand-write individual PVC manifests for its databases; each StatefulSet declares a `volumeClaimTemplates` entry (`stages/stage3/k8s/apps/identity-db/identity-db-sts.yaml`):

```yaml
# Excerpt from stages/stage3/k8s/apps/identity-db/identity-db-sts.yaml
  volumeClaimTemplates:
    - metadata:
        name: pg-data
      spec:
        # Node-scoped read-write; appropriate for a single PostgreSQL instance
        accessModes: ["ReadWriteOnce"]
        # storageClassName omitted -> inherits cluster default ("standard" on kind).
        # Do NOT set storageClassName: "" — empty string disables dynamic provisioning.
        resources:
          requests:
            # Used for scheduling/quota checks. Note: kind's local-path provisioner
            # creates a plain directory without hard disk quota enforcement.
            storage: 1Gi
```

Stage 3 also includes one standalone PVC (`pg-backups` in `stages/stage3/k8s/jobs/pg-backup-cronjob.yaml`) consumed by the `pg-backup` CronJob:

```yaml
# Excerpt from stages/stage3/k8s/jobs/pg-backup-cronjob.yaml
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: pg-backups
  namespace: apollo-airlines-apps
spec:
  accessModes: ["ReadWriteOnce"]
  resources:
    requests:
      storage: 1Gi
```

Because `pg-backup` is a CronJob scheduled for `0 2 * * *`, `pg-backups` naturally sits in `Pending` right after `apply.sh` runs — until the first backup Job Pod is created and scheduled! That is `WaitForFirstConsumer` in action, not an error.

To scaffold your own `volumeClaimTemplates` entry before deploying Stage 3, see `learner-work/stage3/` (which converts `booking-db` from `emptyDir` to a `1Gi` `ReadWriteOnce` claim template and validates it with `bash learner-work/stage3/check.sh`).

## Lab: trace local-path binding and prove PV nodeAffinity pinning

### 1. Inspect the PVC → PV → StorageClass chain

Trace `pg-data-identity-db-0` down to its node-pinned PV and the `standard` StorageClass (checking both `.spec.hostPath.path` and `.spec.local.path`, because kind's `rancher.io/local-path` provisions `hostPath` PVs with `spec.nodeAffinity`):

```bash
kubectl get pvc -n apollo-airlines-apps
PV=$(kubectl get pvc pg-data-identity-db-0 -n apollo-airlines-apps -o jsonpath='{.spec.volumeName}')
kubectl get pv "$PV" -o jsonpath='PV={.metadata.name} RECLAIM={.spec.persistentVolumeReclaimPolicy} PATH={.spec.hostPath.path}{.spec.local.path} NODE={.spec.nodeAffinity.required.nodeSelectorTerms[0].matchExpressions[0].values[0]}{"\n"}'
kubectl get sc standard -o custom-columns=NAME:.metadata.name,PROVISIONER:.provisioner,BINDING:.volumeBindingMode,RECLAIM:.reclaimPolicy
```

Expected output:

```text
NAME                     STATUS    VOLUME                                     CAPACITY   ACCESS MODES   STORAGECLASS   AGE
pg-backups               Pending                                                                        standard       5m
pg-data-booking-db-0     Bound     pvc-9a3f1d2e-7b41-4c88-a910-1f8e2c7b3a44   1Gi        RWO            standard       5m
pg-data-flight-db-0      Bound     pvc-3c1e8b90-4a12-4d77-8b21-5d9a0e4f1c22   1Gi        RWO            standard       5m
pg-data-identity-db-0    Bound     pvc-5d4a2f11-9c83-4e66-b732-8a1c6d9e0f55   1Gi        RWO            standard       5m
redis-data-redis-0       Bound     pvc-7e8b1a33-2f94-4a55-c643-4b2d8f1a9e66   1Gi        RWO            standard       5m

PV=pvc-5d4a2f11-9c83-4e66-b732-8a1c6d9e0f55 RECLAIM=Delete PATH=/var/local-path-provisioner/pvc-5d4a2f11-9c83-4e66-b732-8a1c6d9e0f55_apollo-airlines-apps_pg-data-identity-db-0 NODE=apollo11-worker

NAME       PROVISIONER             BINDING                RECLAIM
standard   rancher.io/local-path   WaitForFirstConsumer   Delete
```

Notice two facts proved by this single inspection:
- `pg-backups` is `Pending` because no `pg-backup` Job Pod has consumed it yet (`WaitForFirstConsumer`).
- `pg-data-identity-db-0` is bound to a PV whose `spec.nodeAffinity` hard-pins it to `apollo11-worker`.

### 2. Break: prove PV `nodeAffinity` pinning (multi-worker kind cluster)

If your kind cluster has at least two worker nodes (such as the 3-node `kind-apollo11` cluster), cordon the node holding `identity-db-0`'s PV and delete the Pod. Step 12 of `stages/stage3/scripts/verify.sh` automates this exact multi-worker cordon proof on `kind-apollo11` (on a single-worker `kind-apollo11-dev` cluster, `verify.sh` still verifies `PV.spec.nodeAffinity` matches the Pod's node and skips only the cordon step):

```bash
PINNED_NODE=$(kubectl get pod identity-db-0 -n apollo-airlines-apps -o jsonpath='{.spec.nodeName}')
echo "Cordoning $PINNED_NODE..."
kubectl cordon "$PINNED_NODE"
kubectl delete pod identity-db-0 -n apollo-airlines-apps
sleep 5
kubectl get pod identity-db-0 -n apollo-airlines-apps
kubectl describe pod identity-db-0 -n apollo-airlines-apps | grep -A3 "Events:"
```

Expected output:

```text
NAME            READY   STATUS    RESTARTS   AGE
identity-db-0   0/1     Pending   0          5s
Events:
  Type     Reason            Age   From               Message
  ----     ------            ----  ----               -------
  Warning  FailedScheduling  4s    default-scheduler  0/3 nodes are available: 1 node(s) were unschedulable, 2 node(s) didn't match PersistentVolume's node affinity.
```

Even though another worker node has plenty of CPU and memory, the scheduler refuses to place `identity-db-0` there because its bound PV exists only on `$PINNED_NODE`.

### 3. Recover: uncordon the node and verify re-attachment

```bash
kubectl uncordon "$PINNED_NODE"
kubectl wait --for=condition=Ready pod/identity-db-0 -n apollo-airlines-apps --timeout=60s
kubectl get pod identity-db-0 -n apollo-airlines-apps -o wide
```

Expected output: `identity-db-0` returns to `1/1 Running` on `$PINNED_NODE`, re-mounting its existing local-path directory.

## Diagnosing Pending claims and scheduling conflicts

| Symptom | Root cause | Diagnostic command | Fix |
|---|---|---|---|
| PVC stays `Pending` with `WaitForFirstConsumer` event | No Pod referencing the PVC has been scheduled yet (normal for CronJob PVCs like `pg-backups`) | `kubectl describe pvc <pvc> -n apollo-airlines-apps` | Trigger or deploy a consuming Pod; inspect Pod scheduling events if the Pod is also `Pending` |
| Pod `Pending`: `didn't match PersistentVolume's node affinity` | Bound local/zonal PV is pinned to a cordoned, tainted, or unavailable node/AZ | `kubectl get pv <pv> -o jsonpath='{.spec.nodeAffinity}'` | Uncordon/restore the pinned node; for zonal cloud disks, ensure nodes exist in that AZ |
| PVC `Pending`: `no persistent volumes available for this claim and no storage class is set` | Cluster has no default StorageClass, or manifest set `storageClassName: ""` | `kubectl get sc` | Mark a default StorageClass (`storageclass.kubernetes.io/is-default-class: "true"`) or set `storageClassName` explicitly |
| `ProvisioningFailed` event on PVC | Provisioner controller crashed, lacks cloud IAM permissions, or hit disk quota | `kubectl describe pvc <pvc> -n apollo-airlines-apps` & provisioner Pod logs (`local-path-storage` ns) | Fix provisioner controller health, credentials, or storage quota |

## Provisioning assumptions that break in production

- **“A `Pending` PVC always means storage is broken.”** False. Under `WaitForFirstConsumer`, `Pending` is the expected idle state until a consuming Pod is scheduled. Look at `pg-backups` right after installing Stage 3.
- **“Omitting `storageClassName` is the same as setting `storageClassName: ""`.”** False. Omitting the field selects the cluster's default `StorageClass` (`standard` on kind). Setting `""` explicitly disables dynamic provisioning and forces static binding to a pre-existing PV with no class.
- **“Setting `requests.storage: 1Gi` hard-caps disk usage on kind.”** False. `rancher.io/local-path` allocates a directory without hard disk quota on the node's root filesystem; writes can exceed `1Gi` until the node disk fills up. Cloud block drivers (EBS/PD) enforce the exact requested volume size.
- **“`Bound` means the data is safe.”** False. `Bound` only means a 1:1 link exists between the PVC and PV. It implies nothing about backups, replication, or reclaim policy.

## Check your understanding

<details>
<summary>1. After running `apply.sh` in Stage 3, `kubectl get pvc -n apollo-airlines-apps` shows `pg-data-booking-db-0` as `Bound` and `pg-backups` as `Pending`. Is Stage 3 broken?</summary>

No. Kind's `standard` StorageClass uses `volumeBindingMode: WaitForFirstConsumer`. `booking-db-0` was scheduled immediately, triggering provisioning for `pg-data-booking-db-0`. `pg-backups` is only consumed by the `pg-backup` CronJob (scheduled at `02:00 UTC`), so it intentionally remains `Pending` until a backup Job Pod is created (for example via `kubectl create job --from=cronjob/pg-backup ...`).

</details>

<details>
<summary>2. Why would switching kind's `standard` StorageClass from `WaitForFirstConsumer` to `Immediate` cause intermittent `FailedScheduling` errors in a multi-worker cluster?</summary>

With `Immediate`, the provisioner creates the local-path PV on an arbitrary node before the scheduler evaluates the Pod's CPU, memory, taints, or anti-affinity rules. If the chosen node cannot host the Pod, the Pod becomes permanently unschedulable due to `volume node affinity conflict`.

</details>

<details>
<summary>3. If you deploy a `Deployment` with `replicas: 2` that mounts a single `ReadWriteOnce` PVC and both Pods schedule on `apollo11-worker`, does Kubernetes block the second Pod from mounting the volume?</summary>

No. `ReadWriteOnce` is **node-scoped**, not Pod-scoped. Both Pods on `apollo11-worker` will mount the same directory read-write, which corrupts a PostgreSQL data directory. To enforce single-Pod exclusivity at the storage layer, you need `ReadWriteOncePod` (if supported by the CSI driver) — or better, one dedicated PVC per database instance via a StatefulSet.

</details>

## Next

[StatefulSets and headless DNS](./statefulsets-and-headless-dns) explains why Deployments cannot assign distinct PVCs to individual replicas, and how StatefulSets pair deterministic ordinals with headless Services to give each database a stable identity.

## References

- [Kubernetes PersistentVolumes and Access Modes](https://kubernetes.io/docs/concepts/storage/persistent-volumes/)
- [StorageClass Volume Binding Mode (`WaitForFirstConsumer`)](https://kubernetes.io/docs/concepts/storage/storage-classes/#volume-binding-mode)
- [Rancher `local-path-provisioner` design and limitations](https://github.com/rancher/local-path-provisioner#cons)

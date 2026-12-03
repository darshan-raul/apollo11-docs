---
title: "Claims and provisioning"
description: "Follow PVC -> PV -> StorageClass -> node disk on Stage 3, and understand WaitForFirstConsumer and ReadWriteOnce."
---

# Claims and provisioning

*Stage 3 · Mission Data*

:::info[What you will build and learn]
- Separate the three Kubernetes storage objects: **`PVC`** (request), **`PV`** (actual volume), and **`StorageClass`** (automated provisioner).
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

## Two critical rules: `WaitForFirstConsumer` and `ReadWriteOnce`

<StorageBindingViz />

1. **`WaitForFirstConsumer` prevents stranded volumes:** Inspect `standard` with `kubectl get sc standard -o yaml` and notice `volumeBindingMode: WaitForFirstConsumer`. Instead of creating a PV on a random node the instant a PVC appears, Kubernetes **waits until `kube-scheduler` picks a worker node for the Pod**, then creates the PV on *that* node. (A brand-new PVC showing `Pending` before its Pod schedules is completely normal!)
2. **`ReadWriteOnce` (`RWO`) is node-scoped, not Pod-scoped:** Two Pods on the **same** worker node could technically mount an RWO volume, whereas a Pod scheduled onto a **different** worker node cannot attach a node-local PV pinned to worker 1 (`FailedScheduling` / `Multi-Attach`).

*(You will test this live by cordoning `identity-db-0`'s pinned node and watching Kubernetes refuse to move `identity-db-0` to the other worker in Step 7 of the [Stage 3 walkthrough](../../stage-3).)*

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

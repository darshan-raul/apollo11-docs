---
title: "Volume lifetimes"
description: "Tear down Stage 2, deploy Stage 3, compare storage failure boundaries from RAM to off-cluster backups, and see why PGDATA uses a subdirectory."
---

# Volume lifetimes

*Stage 3 · Mission Data*

:::info[What you will build and learn]
- Replace Stage 2's `emptyDir` databases with Stage 3's persistent `StatefulSet`s on `kind-apollo11`.
- Name the exact failure boundary each storage tier survives—from process RAM to off-cluster backups.
- Understand why Postgres uses a `PGDATA` subdirectory (`/var/lib/postgresql/data/pgdata`) on a mounted volume.
:::

In Stages 1 and 2, deleting `booking-db` wiped every reservation because `emptyDir` lives and dies with the Pod. Stage 3 fixes that by giving each database a **PersistentVolumeClaim (PVC)** whose lifetime is independent of the Pod.

## Step 1: Tear down Stage 2 and deploy Stage 3

*(Want to practice converting a Deployment to a StatefulSet first? Complete the offline Author-Before-Bootstrap exercise in `learner-work/stage3/`—see [Practice before bootstrapping (`learner-work/stage3/`)](../../stage-3#practice-before-bootstrapping-learner-workstage3)—before running `apply.sh`.)*

Stage 2 must be torn down first so its old `emptyDir` database Deployments don't share Service selectors with Stage 3's new StatefulSets:

```bash
bash stages/stage2/scripts/teardown.sh
bash stages/stage3/scripts/apply.sh
kubectl get sts,pvc -n apollo-airlines-apps
```

All four stateful workloads (`identity-db-0`, `flight-db-0`, `booking-db-0`, `redis-0`) and their `1Gi` `Bound` PVCs are now running.

## The storage lifetime ladder

Never just ask "is it persistent?"—always ask **"which failure does this survive?"**

| Storage tier | Container crash (same Pod) | Pod deleted / replaced | Worker node lost | Namespace / PVC deleted |
|---|---|---|---|---|
| **Process memory & `tmpfs`** | Lost | Lost | Lost | Lost |
| **`emptyDir` (Stage 1–2 DBs)** | Survives | **Lost** | Lost | Lost |
| **`kind` `local-path` PVC (Stage 3)** | Survives | **Survives** (reattaches on same node) | **Lost** (directory is inside node container) | **Lost** |
| **Cloud block PVC (EBS / PD)** | Survives | Survives | Survives (within same AZ) | **Lost** |
| **Off-cluster tested backup** | Survives | Survives | Survives | **Survives** |

<ComparisonView
  title="Stage 2 emptyDir vs. Stage 3 PVC on Pod Replacement"
  subtitle="Deleting booking-db-0 creates a brand-new Pod UID, but the PVC keeps the database files intact."
  left={{
    title: "Stage 2: Deployment + emptyDir",
    badge: "Pod-scoped",
    tone: "danger",
    summary: "Storage belongs to the Pod sandbox and vanishes when the Pod is deleted.",
    points: [
      {label: "On Pod delete", value: "kubelet wipes emptyDir directory"},
      {label: "New Pod starts", value: "Empty PGDATA -> 0 bookings"},
      {label: "Lesson", value: "1/1 Running != data survived"}
    ],
    verdict: "Unacceptable for any stateful database"
  }}
  right={{
    title: "Stage 3: StatefulSet + PVC",
    badge: "Claim-scoped",
    tone: "data",
    summary: "Storage belongs to PVC pg-data-booking-db-0, which outlives the Pod.",
    points: [
      {label: "On Pod delete", value: "PVC stays Bound on the worker node"},
      {label: "New Pod starts", value: "booking-db-0 reattaches the exact same PVC"},
      {label: "Lesson", value: "Still bound to 1 worker node until Stage 9/backups"}
    ],
    verdict: "Survives Pod restarts, upgrades, and deletions"
  }}
/>

## Why `PGDATA` uses a subdirectory (`/var/lib/postgresql/data/pgdata`)

Look at `stages/stage3/k8s/apps/identity-db/identity-db-sts.yaml`:

```yaml
          env:
            - name: PGDATA
              value: /var/lib/postgresql/data/pgdata
          volumeMounts:
            - name: pg-data
              mountPath: /var/lib/postgresql/data
```

`initdb` refuses to initialize a directory that is not empty. A freshly formatted block volume (EBS, Persistent Disk) has a `lost+found` folder at its root, so pointing `PGDATA` at the mount root fails there. kind's `local-path` volume is a plain directory with no `lost+found`, so Stage 3 would start either way. The subdirectory is there so the same manifest works on block volumes, and so anything else placed at the mount root cannot break the empty-directory check. Setting `PGDATA=/var/lib/postgresql/data/pgdata` puts Postgres inside a clean subfolder on the volume.

*(Stage 3 moves the **databases** onto PVCs, while application workloads like `booking` and `frontend` remain stateless Deployments with no persistent volume mounts.)*

## Under the hood (optional)

<details>
<summary>Under the hood (optional): where kubelet mounts volumes on the worker node</summary>

Inside a container, `/var/lib/postgresql/data` looks like a normal directory (`open()`, `write()`, `fsync()`). On the worker node host, `kubelet` manages volume mounts under `/var/lib/kubelet/pods/<pod-uid>/volumes/`—so `emptyDir` lives inside that ephemeral `<pod-uid>` folder (deleted on Pod removal), while a PVC points outside the Pod folder to the PersistentVolume's backing path (`/var/local-path-provisioner/...` on `kind`, or an EBS/iSCSI block device in the cloud).

</details>

## Check your understanding

<KnowledgeCheck
  title="Check your understanding: volume lifetimes"
  questions={[
    {
      question: "On Stage 3's kind cluster, you delete Pod booking-db-0. Does your booking data survive—and what if you delete the worker node container instead?",
      options: [
        "Survives both Pod deletion and worker node deletion.",
        "Survives Pod deletion (PVC reattaches), but is lost if the worker node container is destroyed because kind local-path stores files on that single node.",
        "Lost on both Pod deletion and node deletion."
      ],
      answer: 1,
      explanation: "Stage 3 PVCs survive Pod deletion on the same worker node, but kind local-path has no cross-node replication."
    },
    {
      question: "Why does Stage 3 set PGDATA=/var/lib/postgresql/data/pgdata instead of mounting straight into PGDATA?",
      options: [
        "To keep filesystem metadata like lost+found at a block volume's root from breaking Postgres initdb's empty-directory check (and to keep the manifest portable beyond kind).",
        "Postgres refuses to run without 'pgdata' in the path.",
        "It doubles PostgreSQL disk speed."
      ],
      answer: 0,
      explanation: "Using a subdirectory avoids root-level filesystem artifacts like lost+found interfering with initdb."
    },
    {
      question: "If you run kubectl delete ns apollo-airlines-apps in Stage 3, what happens to the database PVCs?",
      options: [
        "PVCs survive namespace deletion automatically.",
        "Namespace deletion deletes every PVC inside it, wiping the backing directories too.",
        "Only Redis survives."
      ],
      answer: 1,
      explanation: "PVCs are namespace-scoped; deleting the namespace deletes all PVCs and triggers their Delete reclaim policy."
    }
  ]}
/>

Next: [Claims and provisioning](./claims-and-provisioning) follows the exact chain from `PVC` → `PV` → `StorageClass` down to the bytes on disk.

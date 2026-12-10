---
title: Backup, restore, and teardown
description: "Why only a rehearsed Velero restore proves a backup, ordered zero-residue teardown, and EKS-to-GKE portability."
---

# Backup, restore, and teardown

*Lunar Orbit · Planned*

:::warning[Planned module — design reference ($0 Velero lab available)]
Stage 9's Velero backup/restore lab and cloud teardown audit are planned (see [Stage 9 plan](../../stage-9) and [EKS boundary](../../eks)).
:::

Two operational habits protect both your data and your cloud bill:
1. **A backup only counts once you have rehearsed a restore** and verified live API responses against the restored data.
2. **A cloud teardown is an audit, not a single `kubectl delete` or `terraform destroy`.**

## Backups and Rehearsed Restores

Replicating storage across disks does **not** protect against an accidental `DROP TABLE` or a bad schema migration (replication copies the deletion faithfully). Stage 9 uses **Velero** to back up Kubernetes manifests plus persistent volume snapshots into off-cluster object storage (S3), measured against two targets:
- **RPO (Recovery Point Objective):** How much data loss you can tolerate (time since last completed snapshot).
- **RTO (Recovery Time Objective):** How quickly a clean cluster or namespace can be restored and pass application health checks.

### How Velero works

| Piece | Role |
|---|---|
| `velero` server (Deployment in `velero`) | Runs backups and restores by talking to the Kubernetes API |
| `BackupStorageLocation` (BSL) | Object storage (S3 bucket + prefix) where manifests and metadata go. Must be `Available` |
| `VolumeSnapshotLocation` / CSI snapshots | How PV *data* is captured: a cloud/CSI snapshot of each EBS volume |
| node-agent (Kopia) file-system backup | Alternative for volumes without snapshot support: copies files from inside the node |
| `Backup` / `Schedule` / `Restore` CRs | The operations themselves. A `Schedule` creates Backups on a cron with a `--ttl` for expiry |

- **What a backup contains:** the selected namespaces' API objects (JSON in S3), plus a snapshot or file copy of each PVC's data.
- **Postgres is the hard part.** A volume snapshot of a running database is *crash-consistent*: equivalent to pulling the power. PostgreSQL normally recovers from its WAL, but that is a hope, not a guarantee. Two stronger options:
  - **Pre-backup hooks**, a Pod annotation that runs a command before the snapshot:

    ```yaml
    # Planned / Illustrative — not yet in Apollo11
    metadata:
      annotations:
        pre.hook.backup.velero.io/container: postgres
        pre.hook.backup.velero.io/command: '["/bin/sh","-c","psql -U postgres -c CHECKPOINT"]'
    ```

  - **A logical dump** (`pg_dump`) to object storage, restored with `pg_restore` / `psql`. The [CloudNativePG mission](../../labs/cloudnativepg) shows a logical restore working.
- **Restore semantics:**
  - Velero restores resources in its own priority order (namespaces, CRDs, storage, Secrets and ConfigMaps before workloads), so you don't sequence them by hand.
  - It **skips objects that already exist**. Restoring into the same cluster therefore needs either the namespace deleted first or `--namespace-mappings` into a fresh one.
  - A restore can end `PartiallyFailed`. Always read `describe --details` and `logs`.

### Rehearsing a restore (illustrative)

To verify a Velero backup is real, restore it into a clean namespace (or cluster) and query the restored `booking` API for bookings made before the backup. A green `velero backup get` status alone proves nothing.

```bash
# Planned / Illustrative — not yet in Apollo11 (requires Velero + S3 BackupStorageLocation)
velero backup-location get
velero backup create apollo11-pre-upgrade \
  --include-namespaces apollo-airlines-apps,apollo-airlines-ui --wait
velero backup get
velero backup describe apollo11-pre-upgrade --details
# Rehearse into a CLEAN namespace: a plain restore skips objects that already exist
velero restore create apollo11-rehearsal --from-backup apollo11-pre-upgrade \
  --namespace-mappings apollo-airlines-apps:apollo-restore-apps,apollo-airlines-ui:apollo-restore-ui --wait
velero restore describe apollo11-rehearsal --details     # Phase: Completed (not PartiallyFailed); per-resource warnings
velero restore logs apollo11-rehearsal | grep -iE 'error|warn'
kubectl -n apollo-restore-apps get pods,pvc              # databases Ready, PVCs Bound to NEW volumes
velero schedule create apollo11-nightly --schedule="0 2 * * *" \
  --include-namespaces apollo-airlines-apps --ttl 168h0m0s
```

- **Restore does not overwrite.** `velero restore create` puts objects back into their original namespaces and **skips** any that already exist, reporting them as warnings. Restoring over a live namespace neither rolls back data nor proves anything.
- **A real rehearsal** either deletes the namespace first (incident simulation) or uses `--namespace-mappings` into a clean namespace. Then you query the restored data.

### What Velero + EBS snapshots still don't solve

- **Same-region / same-account blast radius:** Standard EBS CSI snapshots live inside the same AWS region and account—true cross-region disaster recovery requires copying snapshots/backups to another region or bucket (`S3 Replication` + `BackupStorageLocation` sync).
- **`CHECKPOINT` is not true PITR:** Running `psql -c CHECKPOINT` before a snapshot shortens PostgreSQL crash recovery, **not** point-in-time recovery. True continuous PITR to any timestamp requires streaming WAL segments (`pg_basebackup` + WAL archive to S3, as CloudNativePG + Barman provide).
- **Cluster-scoped resources (`--include-cluster-resources`):** Restoring into a brand-new cluster with `--include-namespaces` can miss cluster-scoped dependencies (`StorageClass`, `ClusterRole`, `PriorityClass`) unless they are already provisioned or `--include-cluster-resources=true` is intentionally verified.

| Failure | Symptom | First check |
|---|---|---|
| Storage location unreachable or IAM wrong | `velero backup-location get` shows `Unavailable`; backups `Failed` | Bucket name and region, plus the Velero ServiceAccount's IAM role (EKS Pod Identity) |
| Snapshot of a PV in another AZ | Restored PVC `Pending` / Pod `FailedAttachVolume` | The volume's AZ vs the node's AZ |
| Restored app can't log in to its DB | Secret restored, but the DB holds a different password (or the reverse) | Restore the Secret and the PVC from the **same** backup |
| Duplicate-object warnings, nothing changed | Restored over existing objects, which Velero skipped | Use `--namespace-mappings` or delete the namespace first |

:::caution[Unverified]
Velero commands and flags follow upstream Velero 1.x documentation. Stage 9 is planned, and nothing here has run against Apollo.
:::

:::tip[Operate it: standalone lab, $0]
[Operate: Velero backup and restore](../../operate/velero-backup-restore) runs this on a throwaway kind cluster with in-cluster MinIO. It covers a file-system volume backup, deleting the namespace, restoring and reading the data back, measuring RTO, showing that a restore over live objects is skipped, a `--namespace-mappings` rehearsal, and an `Unavailable` backup location.
:::

## Zero-Residue Teardown Order

Never run `terraform destroy` blindly first. Clean up in reverse ownership order:

1. Delete application Ingress/Gateway/`Service type: LoadBalancer` objects and wait for cloud NLBs/ALBs to disappear.
2. Delete PVCs (`Retain` vs `Delete` policies) and confirm no EBS volumes remain `in-use` or orphaned `available`.
3. Run `terraform destroy` to tear down the EKS cluster, node groups, NAT gateways, and VPC.
4. **Audit cloud billing residue:** Check for stray load balancers, unattached EBS volumes/snapshots, Elastic IPs, NAT gateways, and ECR image tags using read-only AWS CLI queries (adapted from `stages/eks/README.md`):

```bash
# Read-only AWS residue audit, scoped by ownership tags (zero output expected after clean teardown)
aws resourcegroupstaggingapi get-resources --region us-east-1 \
  --tag-filters Key=elbv2.k8s.aws/cluster,Values=apollo11-dev \
  --query 'ResourceTagMappingList[].ResourceARN' --output text      # controller-created load balancers
aws ec2 describe-volumes --region us-east-1 \
  --filters Name=tag-key,Values=kubernetes.io/created-for/pvc/name Name=status,Values=available \
  --query 'Volumes[].VolumeId' --output text                        # unattached CSI-created volumes
aws ec2 describe-nat-gateways --region us-east-1 \
  --filter Name=tag-key,Values=kubernetes.io/cluster/apollo11-dev Name=state,Values=available \
  --query 'NatGateways[].NatGatewayId' --output text
```

- Filter by tags that prove ownership, not by a name substring (`contains(LoadBalancerName, 'apollo11')`) or by "every available volume in the region". Those can match another team's resources.
- Exact tag keys depend on how the cluster and controllers were configured, so confirm them on one live resource first.

## Planned Portability Deliverable: EKS → GKE

Stage 9 concludes with a required **EKS-to-GKE architecture and manifest portability analysis** (no live GKE spend required), mapping AWS equivalents (VPC CNI, NLB controller, EBS CSI, EKS Pod Identity) to GKE counterparts (Dataplane V2, GKE Gateway/LB, Compute Engine PD CSI, Workload Identity Federation).

Use this table as the deliverable's skeleton. Fill every cell with an exact object, annotation or CLI flag, not a product name alone:

| Concern | EKS (what you used) | GKE counterpart | Manifest change needed | Operational difference |
|---|---|---|---|---|
| Pod network / CNI | AWS VPC CNI | GKE Dataplane V2 (Cilium-based) | | |
| External L4/L7 entry | AWS Load Balancer Controller, NLB annotations | GKE Gateway controller / `Service` LB | | |
| Block storage | `ebs.csi.aws.com`, `ebs-gp3` | `pd.csi.storage.gke.io`, `standard-rwo` / `premium-rwo` | | |
| Workload cloud identity | EKS Pod Identity / IRSA | Workload Identity Federation for GKE | | |
| Node scaling | Cluster Autoscaler on ASGs | GKE cluster autoscaler / node auto-provisioning | | |
| Human access | EKS access entries | IAM + GKE RBAC | | |
| Registry | ECR | Artifact Registry | | |
| Backup | Velero + S3 + EBS snapshots | Velero + GCS (or Backup for GKE) | | |

A complete analysis names at least one Apollo manifest that must change (for example the `EnvoyProxy` Service annotations) and one that is fully portable (for example the `booking` Deployment).

<KnowledgeCheck
  title="Check your understanding"
  questions={[
    {
      question: "What proves a Velero backup of Apollo Airlines will work in an incident?",
      options: [
        "Seeing Phase: Completed in velero backup get.",
        "Rehearsing a restore into a clean namespace/cluster and querying historical bookings via the API.",
        "Enabling S3 bucket versioning alone."
      ],
      answer: 1,
      explanation: "Untested backups often fail on missing secrets, IAM permissions, or schema mismatches during an actual outage."
    },
    {
      question: "Why doesn't synchronous database replication remove the need for off-cluster backups?",
      options: [
        "Replication cannot copy PostgreSQL tables.",
        "Replication faithfully copies accidental deletes, corrupt writes, and bad migrations to replicas immediately.",
        "Only ConfigMaps can be replicated."
      ],
      answer: 1,
      explanation: "Point-in-time off-cluster backups recover from human/application mistakes and cluster-wide loss."
    },
    {
      question: "What is the correct order for zero-residue cloud teardown?",
      options: [
        "Run terraform destroy first, then delete Ingress.",
        "Delete Kubernetes LoadBalancer Services and PVCs first, verify cloud NLBs/EBS are gone, then run terraform destroy and audit remaining resources.",
        "Delete only the EKS IAM role."
      ],
      answer: 1,
      explanation: "Removing Kubernetes-provisioned load balancers and disks first prevents Terraform hangs and ongoing hourly bills."
    }
  ]}
/>

**Next:** Review the [Stage 9 capstone scope](../../stage-9) and the [EKS prototype boundary](../../eks).

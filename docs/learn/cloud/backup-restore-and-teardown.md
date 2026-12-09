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

To verify a Velero backup is real, restore into a clean environment/namespace in dependency order (StorageClass/PVCs + Databases → Secrets/Configs → Apps) and query the restored `booking` API for pre-outage bookings. A green `velero backup get` status alone proves nothing.

```bash
# Planned / Illustrative — not yet in Apollo11 (requires Velero + S3 BackupStorageLocation)
velero backup-location get
velero backup create apollo11-pre-upgrade \
  --include-namespaces apollo-airlines-apps,apollo-airlines-ui --wait
velero backup get
velero backup describe apollo11-pre-upgrade --details
# Rehearse into a CLEAN namespace: a plain restore skips objects that already exist
velero restore create --from-backup apollo11-pre-upgrade \
  --namespace-mappings apollo-airlines-apps:apps-restored,apollo-airlines-ui:ui-restored --wait
```

- **Restore does not overwrite.** `velero restore create` puts objects back into their original namespaces and **skips** any that already exist, reporting them as warnings. Restoring over a live namespace neither rolls back data nor proves anything.
- **A real rehearsal** either deletes the namespace first (incident simulation) or uses `--namespace-mappings` into a clean namespace. Then you query the restored data.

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

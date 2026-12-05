---
title: Backup, restore, and teardown
description: "Why only a rehearsed Velero restore proves a backup, ordered zero-residue teardown, and EKS-to-GKE portability."
---

# Backup, restore, and teardown

*Lunar Orbit · Planned*

:::warning[Planned module — design reference (no runnable cloud lab yet)]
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
velero restore create --from-backup apollo11-pre-upgrade --wait
```

## Zero-Residue Teardown Order

Never run `terraform destroy` blindly first. Clean up in reverse ownership order:

1. Delete application Ingress/Gateway/`Service type: LoadBalancer` objects and wait for cloud NLBs/ALBs to disappear.
2. Delete PVCs (`Retain` vs `Delete` policies) and confirm no EBS volumes remain `in-use` or orphaned `available`.
3. Run `terraform destroy` to tear down the EKS cluster, node groups, NAT gateways, and VPC.
4. **Audit cloud billing residue:** Check for stray load balancers, unattached EBS volumes/snapshots, Elastic IPs, NAT gateways, and ECR image tags using read-only AWS CLI queries (adapted from `stages/eks/README.md`):

```bash
# Read-only AWS residue audit (zero output expected after clean teardown)
aws ec2 describe-nat-gateways --region us-east-1 --filter Name=state,Values=available \
  --query 'NatGateways[].NatGatewayId' --output text
aws elbv2 describe-load-balancers --region us-east-1 \
  --query 'LoadBalancers[?contains(LoadBalancerName, `apollo11-dev`)].LoadBalancerArn' --output text
aws ec2 describe-volumes --region us-east-1 --filters Name=status,Values=available \
  --query 'Volumes[].VolumeId' --output text
aws ec2 describe-addresses --region us-east-1 \
  --query 'Addresses[?AssociationId==null].AllocationId' --output text
```

## Planned Portability Deliverable: EKS → GKE

Stage 9 concludes with a required **EKS-to-GKE architecture and manifest portability analysis** (no live GKE spend required), mapping AWS equivalents (VPC CNI, NLB controller, EBS CSI, EKS Pod Identity) to GKE counterparts (Dataplane V2, GKE Gateway/LB, Compute Engine PD CSI, Workload Identity Federation).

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

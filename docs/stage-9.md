---
title: "Stage 9 — AWS Cloud Lifecycle Roadmap"
description: "Planned AWS/EKS capstone, the untrusted legacy boundary, and what a cloud stage must prove."
sidebar_label: "Stage 9: Cloud (Planned)"
---

# Stage 9: Lunar Orbit (AWS lifecycle)

:::danger[Status: not implemented]
- **Do not apply** anything from `stages/stage9/`. Legacy `code/`, `k8s/`, and `terraform/` scaffolding were **removed** in `Apollo11` commit `18c887e`, leaving only `stages/stage9/README.md` (note that line 13 of `stages/stage9/README.md` still references those already-pruned files).
- `stages/eks/` is **Prototype / Research input only — do not run as a learner lifecycle** (`up.sh`, `apply-workloads.sh`, and `down.sh` create billable AWS resources and have unresolved defects).
- Sources: `stages/stage9/README.md`, `ROADMAP.md`, `stages/eks/README.md`.
:::

**You will be able to:** trace how `EKS Pod Identity`, `Cluster Autoscaler`, and zonal EBS CSI work together on AWS, list what Stage 9 must prove, and verify `stages/stage9/` on disk.

## Where we left off

- Stages 1–7 (and the planned Stage 8) all run on **kind**: three Docker containers on your laptop.
- That hides everything a real cloud adds:
  - a `LoadBalancer` Service gets a real, billable AWS Network Load Balancer (NLB), not a MetalLB address,
  - a PVC becomes an EBS disk in **one availability zone**,
  - Pods authenticate to AWS APIs via **EKS Pod Identity** (`eks-pod-identity-agent` + `pods.eks.amazonaws.com`), not static kubeconfig files,
  - nodes can be added and removed by **Cluster Autoscaler** when `kube-scheduler` leaves Pods `Pending`,
  - upgrades, backups and teardown cost real money when they go wrong.
- Stage 9 is where "production-shaped" meets real infrastructure.

## Planned journey (AWS/EKS primary)

| # | Step | Evidence required |
|---|---|---|
| 1 | Terraform step by step: network, EKS, nodes, registry, storage, identity, add-ons | `plan` reviewed |
| 2 | **List every billable resource before applying** | Cost inventory |
| 3 | ECR images; deploy the latest **hardened** Helm snapshot | Not the old Stage 3 prototype |
| 4 | **EKS Pod Identity**, dynamic `ebs-gp3` storage, AWS LBC NLB, DNS, TLS | Passenger request over HTTPS |
| 5 | Pod scaling + **Cluster Autoscaler** (not Karpenter) | `Pending` Pods → EC2 ASG scale-out → zonal EBS CSI attachment |
| 6 | Drain/replace a node; measure topology + PDB effect | Request sampler during drain |
| 7 | Controlled Kubernetes upgrade | Behaviour checks before and after |
| 8 | **Required** backup/restore with **Velero** | Restored app and data verified after deletion |
| 9 | Ownership-scoped teardown (Terraform state + dual ownership tags) | Zero NLB, EBS, EIP, ECR artifact, or EC2 node residue |
| 10 | **Required** EKS → GKE portability analysis (hands-on GKE deployment optional) | Written architecture and manifest comparison |

- Goal is **production-shaped**, not production-ready; a final gap analysis covers database HA, regional resilience, RPO/RTO, capacity, security and ownership.

## Control-plane mechanics and negative boundaries

- **EKS Pod Identity (`pods.eks.amazonaws.com`):** Associates `(cluster, namespace, ServiceAccount)` with an IAM role at the EKS API layer and delivers temporary credentials via the node-local `eks-pod-identity-agent` DaemonSet. It is an alternative to IRSA (which remains supported and is required on Fargate) that removes the per-cluster OIDC issuer and ServiceAccount annotation plumbing.
- **`Pending` → Cluster Autoscaler → Zonal EBS CSI:** `kube-scheduler` marks a Pod `Pending` when node CPU/memory is exhausted; **Cluster Autoscaler** scales the matching EC2 Auto Scaling Group; once the new EC2 node registers `Ready`, `kube-scheduler` places the Pod in one AZ and `ebs.csi.aws.com` (`WaitForFirstConsumer`) creates and attaches the EBS volume in that same AZ.
- **Ownership-scoped teardown:** Never sweep a region by cluster substring; require Terraform state plus dual ownership tags (cluster name and Apollo namespace/resource tags).

| Evidence / Check | What it proves | What it does NOT prove |
|---|---|---|
| `kubectl get pvc` shows `Bound` | One EBS volume exists and attached in one Availability Zone | Does **not** prove multi-AZ availability, restorable Velero backups, or an RPO |
| `terraform destroy` exits `0` | Resources tracked inside Terraform state were destroyed | Does **not** guarantee dynamically provisioned AWS LBC NLBs, `WaitForFirstConsumer` EBS volumes, Velero snapshots/S3 objects, or ENIs left zero billing residue |

## Check the repo's status

Read-only, no AWS credentials needed:

```bash
ls -la stages/stage9
sed -n '1,45p' stages/stage9/README.md
grep -n "not implemented" stages/stage9/README.md
grep -n "research input only" stages/stage9/README.md
sed -n '1,80p' stages/eks/README.md
```

Expected output excerpt (`stages/stage9/` holds `README.md` only):

```text
total 4
drwxr-xr-x 1 darshan darshan  ... .
drwxr-xr-x 1 darshan darshan  ... ..
-rw-r--r-- 1 darshan darshan 1794 ... README.md
8:> **Status: not implemented. Do not apply the files currently in this directory.**
16:The standalone [`stages/eks`](../eks/README.md) module is research input only.
```

- Both `grep`s should match. If one doesn't, the repo has changed, so re-read the READMEs before trusting any script.
- **The steps most likely to leave billable leftovers:** step 4 (NLB, Elastic IP), steps 5–6 (extra EC2 nodes and EBS volumes after scale-up), step 8 (Velero snapshots and S3 objects), plus NAT gateways and ECR images from steps 1 and 3.

## Reference inspection commands (planned / prototype)

:::note[Planned / Illustrative — not yet in Apollo11]
Stage 9 cloud commands below (`cert-manager`, Cluster Autoscaler, Velero) illustrate the planned target workflow. Read-only AWS residue queries come from `stages/eks/README.md`.
:::

```bash
# Step 4 — cert-manager TLS CRD chain (illustrative)
kubectl get clusterissuer,certificate,certificaterequest,order,challenge -A
kubectl describe certificate apollo-edge-tls -n apollo-airlines-apps

# Step 5 — Cluster Autoscaler status and scale-up block reasons (illustrative)
kubectl -n kube-system get configmap cluster-autoscaler-status -o yaml
kubectl -n apollo-airlines-apps get events --field-selector reason=NotTriggerScaleUp

# Step 8 — Velero backup and rehearsed restore (illustrative)
velero backup-location get
velero backup create apollo11-pre-upgrade --include-namespaces apollo-airlines-apps,apollo-airlines-ui --wait
velero backup get
velero backup describe apollo11-pre-upgrade --details
velero restore create apollo11-rehearsal --from-backup apollo11-pre-upgrade \
  --namespace-mappings apollo-airlines-apps:apollo-restore-apps --wait   # existing objects are skipped, so restore beside, not over
velero restore describe apollo11-rehearsal --details

# Step 9 — Read-only AWS billing-residue audit, scoped by ownership tag (cluster apollo11-dev)
aws resourcegroupstaggingapi get-resources --region us-east-1 \
  --tag-filters Key=elbv2.k8s.aws/cluster,Values=apollo11-dev \
  --query 'ResourceTagMappingList[].ResourceARN' --output text      # LBC-created load balancers
aws ec2 describe-volumes --region us-east-1 \
  --filters Name=tag:kubernetes.io/cluster/apollo11-dev,Values=owned Name=status,Values=available \
  --query 'Volumes[].VolumeId' --output text
aws ec2 describe-addresses --region us-east-1 \
  --filters Name=tag-key,Values=kubernetes.io/cluster/apollo11-dev \
  --query 'Addresses[].AllocationId' --output text
```

- Expected after a clean teardown: all three print nothing.
- The tag keys depend on controller configuration. The AWS Load Balancer Controller tags with `elbv2.k8s.aws/cluster`. The EBS CSI driver adds `kubernetes.io/cluster/<name>` only when it is given a cluster ID. Confirm the keys on a live resource before relying on them.
- `stages/eks/README.md` uses name-substring and account-wide filters (`contains(LoadBalancerName, 'apollo11-dev')`, every `available` volume). These can match other people's resources. That is tolerable as a read-only hint, but never as a deletion filter.

## Operate the mechanisms now: standalone labs

The cloud stage is not implemented, but most of its mechanisms can be practised without an AWS bill. These are standalone labs, not the Stage 9 lifecycle, and are marked *Unverified* until run live.

| Mechanism | Lab | Cost |
|---|---|---|
| Terraform init/plan/apply/state/drift/import/destroy, modules | [Operate: Terraform on a local cluster](./operate/terraform-local) | $0 (kind + `hashicorp/kubernetes`) |
| Velero backup, deletion, restore, clean-namespace rehearsal, failed BSL | [Operate: Velero backup and restore](./operate/velero-backup-restore) | $0 (kind + in-cluster MinIO) |
| Drain, PDB headroom, `Pending` Pods (Cluster Autoscaler's trigger) | [Topology, scaling and upgrades](./learn/cloud/topology-scaling-and-upgrades) | $0 (`kind-apollo11`) |
| Control-plane static Pods, kubeadm certs, etcd snapshot & scheduler recovery | [Operate: Control plane, etcd & upgrades](./operate/control-plane-and-upgrades) | $0 (kind) |
| EKS, Pod Identity, EBS CSI, NLB, tag-scoped teardown | [Operate: EKS basics](./operate/eks-basics) | **Billable**, about $0.30–0.40/h; optional |

## You should now be able to explain

- Explain why `stages/stage9/` has only `README.md` and why `stages/eks/` is not a supported learner stage.
- Trace how `EKS Pod Identity`, `Cluster Autoscaler`, and `WaitForFirstConsumer` EBS CSI interact across Kubernetes and AWS APIs.
- Say why single-AZ PVC persistence ≠ Velero restore or multi-AZ recovery, and why `terraform destroy` exit `0` still requires an ownership-tagged residue audit.
- Explain why the EKS → GKE portability analysis is required even if hands-on GKE execution is skipped.

Next: [Stage 10](./stage-10) or the [EKS boundary](./eks).

---
title: Infrastructure and ownership
description: "Who configures, operates, repairs, secures and pays for each layer."
---

# Infrastructure and ownership

:::note[Conceptual chapter · Stage 9 planned]
Stage 9 (*Lunar Orbit*) is **planned** in [`ROADMAP.md`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/ROADMAP.md). The AWS/EKS layout referenced below comes from the structurally reviewed prototype in `stages/eks/` (see the [EKS boundary](../../eks)), which has not yet been verified through a live AWS lifecycle.
:::

:::info[What you will learn]
By the end of this chapter, you will be able to:
- Separate **provider**, **platform team**, and **application team** responsibilities across every layer of a managed Kubernetes stack.
- Author a concrete **ownership record** that replaces vague `"shared"` labels with actionable incident, security, and cost boundaries.
- Map IAM and Kubernetes RBAC boundaries (EKS Access Entries, Pod Identity, and node IAM roles) to specific owners.
- Use an ownership-driven triage workflow to route incidents to the exact layer and operator authorized to change it.
:::

## Why a 504 outage stalls when nobody owns the boundary

At 03:15 UTC, synthetic checks for Apollo Airlines fail: `POST /api/bookings` returns `504 Gateway Timeout` from outside the cluster. Inside Kubernetes, `booking` Pods are `1/1 Ready` (all `2/2` Deployment replicas available) and `booking-db-0` is `1/1 Ready`.

In a `kind` lab, one person owns everything—Docker, `kind`, MetalLB, Envoy Gateway, Terraform, and Go code. In a cloud deployment, that single booking request traverses six distinct ownership boundaries:

1. **Public DNS** (Route 53 hosted zone)
2. **AWS Network Load Balancer & VPC** (subnets, NAT Gateway, security groups)
3. **EKS Managed Control Plane & Add-ons** (`vpc-cni`, `coredns`, `aws-load-balancer-controller`, `aws-ebs-csi-driver`)
4. **Worker Nodes & IAM** (EC2 Managed Node Group, AL2023 AMI, ECR pull policy)
5. **Gateway API Platform Layer** (Envoy Gateway controller, `GatewayClass`, `Gateway`, `EnvoyProxy`)
6. **Apollo Airlines Workloads & Data** (`booking` Deployment, `HTTPRoute`, `booking-db` StatefulSet, EBS volume, backups)

During an outage, technical diagnosis is often faster than organizational routing. If nobody knows who is authorized to inspect the NLB security group, rotate the LBC IAM role, or approve an EBS snapshot restore, Mean Time to Recovery (MTTR) balloons while teams point at green dashboards in their own slice of the stack.

## Where AWS stops and platform and application teams take over

"Managed Kubernetes" (EKS, GKE, AKS) does **not** transfer end-to-end availability to the cloud provider. It moves a specific horizontal line—primarily the control-plane processes (`kube-apiserver`, `etcd`, `kube-controller-manager`, `kube-scheduler`) and underlying physical hardware—onto the provider. Everything above and around that line remains owned by your platform and application teams.

<LayerStack
  title="Shared Ownership Stack in Production Kubernetes (AWS EKS)"
  subtitle="Managed Kubernetes removes etcd/control-plane ops, while Platform and Application teams still own distinct layers above it."
  direction="bottom-up"
  layers={[
    {
      id: "own-aws",
      name: "Cloud Provider (AWS)",
      badge: "Managed Foundation",
      sublabel: "EKS Control Plane · Physical Compute · Network Fabric · EBS · ELB",
      tone: "data",
      detail: "Operates HA API server, etcd backups, hypervisors, network fabric, EBS block storage backend, and ELB infrastructure.",
      items: ["EKS API + etcd HA", "EC2/EBS/ELB fabric"],
    },
    {
      id: "own-plat",
      name: "Platform Engineering Team",
      badge: "Cluster & Guardrails",
      sublabel: "VPC/NAT/SGs · IAM/Pod Identity · Managed Node Groups · Envoy Gateway · FinOps",
      tone: "control",
      detail: "Owns Terraform VPC/subnets/NAT, IAM roles & EKS Access Entries, AMI/K8s upgrades, add-ons, StorageClasses, Envoy Gateway controller, and cost controls.",
      items: ["VPC + IAM + Node Groups", "Gateway + StorageClasses"],
    },
    {
      id: "own-app",
      name: "Apollo Airlines Application Team",
      badge: "Workloads & Data Safety",
      sublabel: "OCI Images & Code · Helm/Probes/PDBs/HPAs · HTTPRoutes · DB Restore Drills",
      tone: "workload",
      detail: "Owns app code, DB schema evolution, probes, resource requests/limits, PDBs, HPAs, HTTPRoutes, app SLOs, and logical backup restore testing.",
      items: ["Helm + Probes + PDB + HPA", "Logical Backups + SLOs"],
    },
  ]}
/>

### The five ownership questions

For every component in Apollo Airlines' cloud architecture, an engineering design review must answer five concrete questions before `terraform apply`:

1. **Configuration owner:** Who authors and reviews the declarative source of truth (Terraform module, Helm values, or DNS record)?
2. **Operations & observability owner:** Who receives alerts when this layer degrades, and what telemetry proves health?
3. **Repair & lifecycle owner:** Who executes upgrades, patching, failover, or replacement when it breaks?
4. **Access & identity owner:** Who controls IAM policies, Kubernetes RBAC, and secret rotation for this component?
5. **Cost & teardown owner:** Whose budget absorbs hourly charges, and who verifies zero residue on deletion?

### Concrete ownership record for Apollo Airlines (EKS prototype)

Never write `"Shared"` in an ownership matrix without decomposing it into two explicit actions.

| Component | Configuration Owner | Day-to-Day Operations | Primary Health Evidence | Cost / Teardown Owner |
|---|---|---|---|---|
| **EKS Control Plane** | Platform (Terraform `cluster/eks.tf`) | **AWS** (API/etcd HA); **Platform** (K8s version upgrades) | AWS Health + `kubectl get --raw /readyz` | Platform (~$73/mo fixed) |
| **VPC, Subnets & NAT GW** | Platform (`network/vpc.tf`) | **AWS** (fabric); **Platform** (route tables, CIDR exhaustion) | VPC Flow Logs, NAT `ErrorPortAllocation` | Platform (~$36.50/mo per NAT + EIP) |
| **Worker Nodes (EC2)** | Platform (`cluster/node-groups.tf`) | **AWS** (hypervisor); **Platform** (AMI refresh, node drains, spot capacity) | `kubectl get nodes`, EC2 status checks | Platform (EC2 + root gp3 EBS) |
| **EKS Add-ons (`vpc-cni`, `ebs-csi`, `lbc`)** | Platform (`cluster/addons.tf` + Pod Identity) | **Platform** (addon version skew, IAM policy drift) | `aws eks describe-addon` (`ACTIVE`) + controller logs | Platform (included; creates billable AWS resources) |
| **Envoy Gateway + NLB** | Platform (`gateway/envoyproxy.yaml.tftpl`) | **AWS** (NLB data plane); **Platform** (Gateway/EnvoyProxy, target health) | NLB `healthy` targets + `Gateway` `Programmed=True` | Platform (NLB + public IPv4 fees) |
| **`booking` Deployment & `HTTPRoute`** | App Team (Helm chart) | **App Team** (rollouts, probes, error budgets, traces) | `POST /api/bookings` 201 + Prometheus SLOs | App Team (compute share) |
| **`booking-db` StatefulSet & EBS PVC** | App Team (schema, StatefulSet); Platform (`ebs-gp3` `StorageClass`) | **AWS** (EBS durability); **App/Data Team** (Postgres tuning, backups, restore drills) | Query latency, WAL health, **tested restore** | App Team (EBS GB + snapshots) |

### What managed EKS and IAM boundaries do NOT cover

| Boundary / Control | What It Covers | What It Does NOT Cover |
|---|---|---|
| AWS EKS SLA | Guarantees managed `kube-apiserver` and `etcd` availability | Does **not** cover worker EC2 OS patching, VPC CNI IP exhaustion, PDB deadlocks, or app SLOs |
| EKS Pod Identity (`aws_eks_pod_identity_association`) | Exchanges ServiceAccount tokens for scoped AWS IAM credentials | Does **not** grant Kubernetes RBAC permissions (`Role`/`ClusterRole`) |
| Node IAM (`AmazonEC2ContainerRegistryReadOnly`) | Lets `kubelet` pull ECR images for any Pod on the node | Does **not** isolate AWS API access between co-located Pods |
| `aws eks describe-addon` (`ACTIVE`) | Confirms add-on Pods/DaemonSets reconciled | Does **not** prove the add-on's IAM policy permits every required AWS API call (`CreateLoadBalancer`, `CreateVolume`) |

## Separating add-on IAM roles from workload ServiceAccounts

In cloud Kubernetes, **identity is the sharpest ownership boundary** because a misconfigured IAM role silently breaks controllers even when every Kubernetes manifest is valid.

In `stages/eks/terraform/cluster/pod-identity.tf`, `addons.tf`, and `node-groups.tf`, the prototype wires two distinct AWS identity paths. First, `pod-identity.tf` binds IAM roles (trusting `pods.eks.amazonaws.com` via `sts:AssumeRole` and `sts:TagSession`) directly to `kube-system` ServiceAccounts (`ebs-csi-controller-sa`, `aws-load-balancer-controller`, `aws-node`, and `eks-pod-identity-agent`) using **EKS Pod Identity**:

```hcl
# Prototype reference from stages/eks/terraform/cluster/pod-identity.tf
# (Not yet verified by a live AWS lifecycle)
module "lbc_role" {
  source  = "terraform-aws-modules/iam/aws//modules/iam-role"
  version = "~> 5.0"

  name = "${var.cluster_name}-lbc"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect = "Allow"
      Principal = {
        Service = "pods.eks.amazonaws.com"
      }
      Action = [
        "sts:AssumeRole",
        "sts:TagSession"
      ]
    }]
  })

  tags = local.common_tags
}

resource "aws_eks_pod_identity_association" "lbc" {
  cluster_name    = module.eks.cluster_name
  namespace       = "kube-system"
  service_account = "aws-load-balancer-controller"
  role_arn        = module.lbc_role.iam_role_arn
}
```

Meanwhile, `stages/eks/terraform/cluster/addons.tf` enables the `eks-pod-identity-agent`, `vpc-cni`, `aws-ebs-csi-driver`, and `aws-load-balancer-controller` EKS add-ons (note as a prototype quirk that `addons.tf` also passes a redundant `service_account_role_arn = module.*_role.iam_role_arn` alongside `pod-identity.tf`'s `aws_eks_pod_identity_association` — Stage 9's clean build will rely solely on EKS Pod Identity):

```hcl
# Prototype reference from stages/eks/terraform/cluster/addons.tf
# (Not yet verified by a live AWS lifecycle; service_account_role_arn is redundant with pod-identity.tf)
locals {
  cluster_addons = {
    eks-pod-identity-agent = {
      most_recent              = true
      before_compute           = true
      service_account_role_arn = module.pod_identity_agent_role.iam_role_arn
    }
    aws-ebs-csi-driver = {
      most_recent              = true
      service_account_role_arn = module.ebs_csi_role.iam_role_arn
    }
    aws-load-balancer-controller = {
      most_recent              = true
      service_account_role_arn = module.lbc_role.iam_role_arn
    }
  }
}
```

And on the worker node group (`stages/eks/terraform/cluster/node-groups.tf`):

```hcl
# Prototype reference from stages/eks/terraform/cluster/node-groups.tf
# Node IAM role grants kubelet permission to pull Apollo images from Amazon ECR
iam_role_additional_policies = {
  AmazonEC2ContainerRegistryReadOnly = "arn:aws:iam::aws:policy/AmazonEC2ContainerRegistryReadOnly"
}
```

Look closely at the ownership split this creates:
- **Platform owns the IAM roles** attached to `aws-ebs-csi-driver`, `aws-load-balancer-controller`, and the node group. An application developer deploying `booking` does not need (and should not have) `iam:CreateRole` or `elasticloadbalancing:*` permissions.
- **Application teams own the Kubernetes ServiceAccounts** inside `apollo-airlines-apps` and `apollo-airlines-ui` (with `automountServiceAccountToken: false` by default from Stage 1). If `booking` later needs S3 or SES access, Platform binds a scoped Pod Identity association to the `booking` ServiceAccount rather than broadening the worker node's EC2 instance profile (which would expose those AWS permissions to *every* Pod on the node).

### Cost ownership: making billable infrastructure visible before `apply`

Stage 9's roadmap requires a **billable-resource inventory before `terraform apply`**. In the `stages/eks/` prototype (`us-east-1` estimates in `stages/eks/README.md`), even a tiny 2-node dev cluster carries fixed baseline costs totaling **`~$156/mo`** with compute and storage:

- **Fixed control-plane & networking overhead (~$134/mo):** EKS control plane ($73.00), 1 NAT Gateway + EIP (~$36.50), internet-facing NLB + 2 public IPv4s (~$23.63), KMS key ($1.00), plus ~$0.50 CloudWatch Logs.
- **Variable workload compute & storage (~$22/mo):** 2 × `t3.small` spot nodes (~$18.25), 2 × 20GB root gp3 volumes ($3.20), 4 × 1Gi StatefulSet EBS volumes ($0.32).

Notice that **~86% of the baseline bill comes from platform infrastructure**, not application Pods. Scaling `booking` from 2 to 0 replicas saves $0 until the platform layer (NLB, NAT Gateway, EKS cluster) is torn down.

## Handing off incidents with boundary evidence

Before inspecting cloud APIs, you can verify Kubernetes-side identity, API server health, and schema boundaries directly against your local `kind-apollo11` cluster:

```bash
# 1. Discover identity and endpoint resources and inspect the ServiceAccount token contract
kubectl --context kind-apollo11 api-resources | grep -E 'serviceaccount|role|endpointslices'
kubectl --context kind-apollo11 explain serviceaccount.automountServiceAccountToken

# 2. Check the control-plane API health boundary and your own RBAC permissions
kubectl --context kind-apollo11 get --raw /readyz
kubectl --context kind-apollo11 auth can-i --list -n apollo-airlines-apps | head -n 15
```

When passengers report booking failures on a cloud cluster, walk **outward-in or inward-out along verifiable boundaries**, handing off only when you have evidence that a specific layer failed (conceptual EKS triage below):

```bash
# Step 1 (App boundary): Are booking Pods Ready and serving locally inside the cluster?
kubectl get endpointslices -n apollo-airlines-apps -l kubernetes.io/service-name=booking
```

```text
NAME            ADDRESSTYPE   PORTS   ENDPOINTS               AGE
booking-7x9k2   IPv4          8082    10.0.17.18,10.0.21.44   2h
```

```bash
# Step 2 (Platform Gateway boundary): Did Envoy accept the booking HTTPRoute?
kubectl get httproute booking -n apollo-airlines-apps -o jsonpath='{.status.parents[0].conditions[*].type}{"\t"}{.status.parents[0].conditions[*].status}{"\n"}'
```

```text
Accepted ResolvedRefs	True True
```

```bash
# Step 3 (Platform / AWS addon boundary): Are EKS addons healthy or degraded?
aws eks list-addons --cluster-name apollo11-dev --region us-east-1
aws eks describe-addon --cluster-name apollo11-dev --addon-name aws-load-balancer-controller --region us-east-1 \
  --query 'addon.{Status:status,Version:addonVersion,Issues:health.issues}'
```

```json
{
  "Status": "ACTIVE",
  "Version": "v2.11.0-eksbuild.1",
  "Issues": []
}
```

If Steps 1–3 are healthy, you have concrete evidence to inspect the NLB target group health (Platform/AWS) or public DNS (Platform/Network), rather than paging the application team for a `booking` crash that did not happen.

## Ownership failure modes and escalation map

| Symptom | Broken Boundary | First Owner to Act | Diagnostic Evidence |
|---|---|---|---|
| `kubectl` returns `You must be logged in to the server (Unauthorized)` | IAM ↔ EKS Access Entry | Platform | `aws sts get-caller-identity` + `aws eks list-access-entries` |
| `aws-ebs-csi-driver` addon shows `DEGRADED`; PVCs hang `Pending` | Add-on IAM / Pod Identity | Platform | `aws eks describe-addon` + `aws eks list-pod-identity-associations` |
| `booking` Pods `Ready`, `HTTPRoute` `Accepted=True`, but NLB stays `provisioning` | LBC → AWS ELB API | Platform (escalate to AWS Support if API stalls) | `kubectl logs -n kube-system -l app.kubernetes.io/name=aws-load-balancer-controller` |
| Traffic reaches `booking` Pod (`trace_id` logged), but `INSERT INTO bookings` fails with `500` | Application / Database | App & Data Team | `booking` JSON logs + `booking-db-0` PostgreSQL logs |
| AWS bill spikes after dev sprint ends | FinOps / Teardown boundary | Platform + Sprint Owner | AWS Cost Explorer / tag-scoped resource audit (`NLB`, `NAT`, `EBS`) |

## Managed Kubernetes ownership misconceptions

- **"Managed Kubernetes means the cloud provider owns uptime for Apollo Airlines."** AWS's EKS SLA covers only Kubernetes API server availability—not your worker nodes, CNI IP exhaustion, broken `HTTPRoute` rules, or corrupted `booking-db` tables.
- **"Labeling a layer 'Shared Responsibility' is an operational plan."** Without naming *who* runs the command, *who* holds the IAM permission, and *who* gets paged, `"shared"` guarantees delay during an incident.
- **"If AWS Health Dashboard is green, the cloud layer isn't the problem."** AWS Health reports regional service outages, not your misconfigured security group, exhausted subnet CIDR, or expired Pod Identity association.

## Check your understanding

<details>
<summary>1. During an outage, <code>booking</code> Pods are <code>Ready</code> with valid EndpointSlices, and <code>HTTPRoute/booking</code> reports <code>Accepted=True</code>, yet external HTTPS requests time out before reaching Envoy. Which team owns the next diagnostic step, and what should they inspect?</summary>

The **Platform team** owns the next step. They should inspect the AWS Load Balancer Controller logs, the NLB's `State.Code` and target group health (`aws elbv2 describe-target-health`), security group ingress rules between the NLB and Envoy Pod IPs, and public DNS resolution for the hostname.
</details>

<details>
<summary>2. Why is attaching broad AWS permissions (like <code>AmazonS3FullAccess</code> or <code>ElasticLoadBalancingFullAccess</code>) to the EKS worker node IAM role an ownership and security anti-pattern?</summary>

Every Pod scheduled on that EC2 worker node can inherit the node's instance metadata credentials (unless IMDSv2 hop limit = 1 is enforced and workloads are isolated). That collapses the security boundary between Platform controllers and Application Pods. Instead, Platform should bind narrowly scoped IAM roles to individual Kubernetes ServiceAccounts via **EKS Pod Identity**.
</details>

<details>
<summary>3. An engineering manager asks why the monthly AWS bill for a dev EKS cluster stayed above $130 even though the app team scaled all Apollo Deployments to 0 replicas over the weekend. How do you explain it?</summary>

Scaling Deployments to 0 replicas removes Pods, not the underlying platform infrastructure. The EKS control plane (~$73.00/mo), NAT Gateway + EIP (~$36.50/mo), internet-facing NLB + public IPv4s (~$23.63/mo), KMS key ($1.00/mo), and running EC2 worker nodes continue billing by the hour until explicitly scaled down or torn down.
</details>

<details>
<summary>4. Rewrite this vague ownership entry into an actionable one: <em>"Managed EKS Worker Nodes — Owner: Shared (AWS and Engineering)."</em></summary>

- **AWS:** Physical EC2 host hardware, hypervisor security patches, and publishing EKS-optimized AL2023 AMIs.
- **Platform Team:** Selecting instance types/spot capacity in Terraform, maintaining node group min/max sizing, rolling AMI/Kubernetes version updates while respecting PDBs, and managing node IAM policies.
- **App Team:** Setting accurate CPU/memory requests and PodDisruptionBudgets so Platform can safely drain nodes without dropping passenger traffic.
</details>

## Where this leads

Clear ownership tells you *who* acts when infrastructure shifts—especially when Availability Zones constrain storage, traffic triggers Pod and node autoscaling, or Kubernetes versions advance. Continue to [Topology, scaling, and upgrades](./topology-scaling-and-upgrades).

## References

- [AWS Shared Responsibility Model](https://aws.amazon.com/compliance/shared-responsibility-model/)
- [Amazon EKS User Guide: EKS Pod Identity](https://docs.aws.amazon.com/eks/latest/userguide/pod-identities.html)
- [Amazon EKS User Guide: Grant IAM Users Access with Access Entries](https://docs.aws.amazon.com/eks/latest/userguide/access-entries.html)
- [Apollo11 EKS Prototype Boundary](../../eks)

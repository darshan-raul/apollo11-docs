---
title: Infrastructure and ownership
description: "Separating Terraform cloud ownership from Kubernetes/Helm ownership, plus EKS Pod Identity."
---

# Infrastructure and ownership

*Lunar Orbit · Planned*

:::warning[Planned module — design reference (no runnable cloud lab yet)]
Stage 9 is planned (see [EKS boundary](../../eks)). This chapter explains the ownership split needed before creating real billable cloud resources.
:::

On a local `kind` cluster, one person owns everything and cleanup is one command (`kind delete cluster`). In a cloud deployment, a single `POST /api/bookings` outage crosses AWS VPC routing, EKS control plane/add-ons, EC2 nodes, Envoy Gateway, and Go application code — and mixing who owns which layer causes both **debugging paralysis** and **teardown deadlocks**.

## The two ownership boundaries: Terraform vs. Kubernetes/Helm

| Owner / Tool | What it creates and destroys | Example Apollo resources |
|---|---|---|
| **Cloud / Platform (Terraform)** | VPC, subnets, NAT gateways, EKS control plane, managed node groups, IAM roles, KMS/S3 backup buckets | `apollo11-vpc`, EKS cluster, `t3` worker nodes, EKS Pod Identity IAM roles |
| **Cluster Add-ons & Apps (Helm / Argo CD)** | `Gateway`, `Service type: LoadBalancer`, `PVC`s, `Deployment`s, `HPA`, `VPA` | `apollo-gateway` (provisions AWS NLB), `booking-db-0` (provisions EBS `gp3`), `booking` |

### Why separating them prevents teardown failures

Notice the dependency trap: Kubernetes controllers (**not** Terraform) create AWS NLBs (for `Service/LoadBalancer`) and EBS volumes (for `PVC`s) inside Terraform's VPC subnets and security groups.
- If you run `terraform destroy` while Helm releases or `LoadBalancer` Services still exist, the AWS Load Balancer Controller holds network interfaces (`ENI`s) inside the VPC — so `terraform destroy` **blocks and fails**, leaving orphaned billable NAT Gateways, NLBs, and EBS disks behind.
- **Rule:** Delete Kubernetes-owned Services/PVCs (via Helm uninstall / teardown script) **before** destroying Terraform-owned VPC infrastructure.

### Read-only Terraform inspection (`stages/eks/terraform/`)

Even without running `terraform apply` on the prototype, you can inspect formatting, module validity, and (against an initialized state) tracked resources and outputs read-only:

```bash
# Prototype inspection only — do not run apply/up.sh as a learner lifecycle
terraform -chdir=stages/eks/terraform fmt -check -recursive
terraform -chdir=stages/eks/terraform init -backend=false
terraform -chdir=stages/eks/terraform validate

# Read-only state/output inspection when a Terraform state exists:
terraform -chdir=stages/eks/terraform state list
terraform -chdir=stages/eks/terraform output
```

## Workload & Human Identity on EKS

- **Human/CI API access:** Managed through **EKS Access Entries** (mapping IAM users/roles cleanly to Kubernetes RBAC groups) instead of static `system:masters` certificates.
- **Pod-to-AWS access:** Managed through **EKS Pod Identity** (mapping a Kubernetes `ServiceAccount` directly to a scoped IAM role, with `automountServiceAccountToken` only enabled where needed).

<KnowledgeCheck
  title="Check your understanding"
  questions={[
    {
      question: "Why should Terraform own the VPC/EKS cluster while Helm owns LoadBalancer Services and PVCs?",
      options: [
        "Terraform cannot create VPCs.",
        "Separating lifecycle avoids state conflicts—provided Kubernetes-created cloud NLBs and EBS volumes are deleted before terraform destroy.",
        "Helm requires S3 access to render templates."
      ],
      answer: 1,
      explanation: "Clear ownership boundaries keep infrastructure state clean and prevent teardown ENI deadlocks."
    },
    {
      question: "What happens if you run terraform destroy while a Kubernetes Service type: LoadBalancer still exists in the VPC?",
      options: [
        "Terraform deletes the cluster faster.",
        "VPC/subnet deletion stalls or fails because an out-of-band AWS Load Balancer ENI is still attached.",
        "EKS automatically converts it to ClusterIP."
      ],
      answer: 1,
      explanation: "AWS refuses to delete subnets/security groups while Kubernetes-provisioned NLBs or EBS volumes still reference them."
    },
    {
      question: "Which mechanism maps a Kubernetes ServiceAccount to an IAM role in Stage 9's planned design?",
      options: [
        "EKS Pod Identity.",
        "Storing IAM access keys in Kubernetes ConfigMaps.",
        "Calico NetworkPolicy."
      ],
      answer: 0,
      explanation: "EKS Pod Identity provides short-lived IAM credentials without managing static secret keys."
    }
  ]}
/>

**Next chapter:** [Topology, scaling, and upgrades](./topology-scaling-and-upgrades)

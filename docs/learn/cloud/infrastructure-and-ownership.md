---
title: Infrastructure and ownership
description: "Separating Terraform cloud ownership from Kubernetes/Helm ownership, plus EKS Pod Identity."
---

# Infrastructure and ownership

*Lunar Orbit · Planned*

:::warning[Planned module — design reference ($0 Terraform lab available)]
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
- If you run `terraform destroy` while Helm releases or `LoadBalancer` Services still exist, the controller-created load balancer still holds network interfaces (`ENI`s) and security-group references in the VPC. Terraform cannot delete the subnets or VPC, so `destroy` **stalls and then fails partway**. Whatever it had not yet deleted keeps billing (for example NAT gateways), alongside the NLBs and EBS volumes it never knew about.
- **Rule:** Delete Kubernetes-owned Services/PVCs (via Helm uninstall / teardown script) **before** destroying Terraform-owned VPC infrastructure.

### The Terraform lifecycle you will use in Stage 9

| Step | Command | What to read in the output |
|---|---|---|
| Initialise | `terraform init` | Provider and module versions downloaded; backend configured |
| Plan | `terraform plan -out=tfplan` | Every resource marked `+` create, `-` destroy, `~` update in place, `-/+` **replace** (the line `# forces replacement` names the attribute that caused it) |
| Apply | `terraform apply tfplan` | Applies exactly the saved plan, nothing newer |
| Inspect | `terraform state list`, `terraform output` | What Terraform *believes* exists |
| Detect drift | `terraform plan -refresh-only` | Changes made outside Terraform (console clicks, controllers) |
| Destroy | `terraform plan -destroy`, then `terraform destroy` | Read the destroy plan first: count resources and check none are shared |

```text
  # module.eks.aws_eks_node_group.this["general"] must be replaced
-/+ resource "aws_eks_node_group" "this" {
      ~ instance_types = ["t3.medium"] -> ["t3.large"] # forces replacement
```

- **State is the source of Terraform's truth.** The prototype uses a **local** backend ([`backend.tf`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/eks/terraform/backend.tf)). Lose `terraform.tfstate` and Terraform no longer knows it created a VPC, NAT gateway or cluster: `destroy` does nothing and the bill continues. The file's own comment shows the shared alternative: an S3 backend with a DynamoDB lock table (or Terraform 1.10+ native S3 locking `use_lockfile = true`) so two people cannot apply at once. **Crucial rule:** `terraform.tfstate` stores resource outputs, tokens, and generated passwords in **plaintext**, so production remote state buckets must enforce KMS/SSE encryption, versioning, and strict IAM access controls.
- **A plan is a diff, not a promise.** Resources created by Kubernetes controllers (NLBs, EBS volumes) never appear in state. That is the ownership split this chapter is about.
- **`-target` is an escape hatch**, not a workflow: it skips dependencies and leaves state partially converged. The prototype's ordered teardown uses it only to remove Kubernetes-facing resources first.

### Read-only Terraform inspection (`stages/eks/terraform/`)

You can run the formatting check and validation without AWS credentials (`init` downloads providers):

```bash
# Prototype inspection only — do not run apply/up.sh as a learner lifecycle
terraform -chdir=stages/eks/terraform fmt -check -recursive
terraform -chdir=stages/eks/terraform init -backend=false
terraform -chdir=stages/eks/terraform validate      # expected to FAIL on this prototype; see below
```

**Why `validate` fails here, and what that teaches.** Terraform loads only the `.tf` files in its working directory; sub-directories are *not* part of the configuration unless a `module "x" { source = "./cluster" }` block calls them explicitly. The prototype's root `outputs.tf` and `providers.tf` reference `module.eks` and `module.vpc`, but nothing in the root calls `cluster/eks.tf` or `network/vpc.tf`. Expect `Error: Reference to undeclared module ... No module call named "eks" is declared in the root module.` This is one of the unresolved Terraform defects the [EKS boundary](../../eks) records (defect 6), not something to fix by hand on the way to an apply.

:::caution[Unverified]
The `validate` failure is inferred from the file layout at the pinned commit. It was not run for this page. If it passes in your checkout, the layout has changed: re-read `stages/eks/README.md`.
:::

`terraform state list` and `terraform output` only show something in a workspace that has a state file from a real apply, which this course does not ask you to create.

:::tip[Operate it: standalone lab, $0]
[Operate: Terraform on a local cluster](../../operate/terraform-local) runs the full workflow against a throwaway kind cluster with the `hashicorp/kubernetes` provider: `init`, saved `plan`, `apply`, `state list`/`show`, in-place vs replacement, drift, `import`, lost state and `destroy`. Its Task 6 reproduces this page's ownership trap: an object Terraform did not create is invisible to `plan` and `destroy`.
:::
## Workload & Human Identity on EKS

- **Human/CI API access:** Managed through **EKS Access Entries** (mapping IAM users/roles cleanly to Kubernetes RBAC groups) instead of static `system:masters` certificates.
- **Pod-to-AWS access:** Managed through **EKS Pod Identity**, which maps a Kubernetes `ServiceAccount` to a scoped IAM role through an EKS API association. **IRSA** (an OIDC provider plus a ServiceAccount annotation) is the supported alternative and is required on Fargate. [Operate: EKS basics](../../operate/eks-basics) compares the two side by side.

| Dimension | EKS Pod Identity | IRSA (IAM Roles for Service Accounts) |
|---|---|---|
| **How credentials arrive** | `eks-pod-identity-agent` DaemonSet (`169.254.170.23`) injects short-lived creds | EKS OIDC issuer + projected SA token exchanged via STS `AssumeRoleWithWebIdentity` |
| **Role trust policy** | Simple `pods.eks.amazonaws.com` service principal (reusable across clusters without editing trust policy per cluster OIDC URL) | Tied to each cluster's specific OIDC provider ARN/URL |
| **Fargate & hybrid support** | EC2 / Auto Mode nodes (not yet Fargate) | Works on both EC2 worker nodes and AWS Fargate |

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

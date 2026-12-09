---
title: "Cloud Appendix — EKS Research Boundary"
description: "What the EKS prototype contains, why it is not a supported stage, and how local concepts map to AWS."
sidebar_label: "Cloud Appendix: EKS Boundary"
---

# Cloud appendix: EKS research boundary

:::danger[Prototype / Research input only — do not run as a learner lifecycle]
- `stages/eks/` is classed **Prototype / Research input only**. Its README and `ROADMAP.md` record unresolved Terraform, routing, and teardown defects.
- It creates billable AWS resources and its cleanup is **not** accepted as ownership-safe. **Do not run `up.sh`, `apply-workloads.sh`, or `down.sh`.**
- Sources: `stages/eks/README.md`, `README.md`, `ROADMAP.md`.
:::

**You will be able to:** map each local mechanism to its AWS counterpart, explain `EKS Pod Identity`, `ebs-gp3`, and LBC NLB IP-target routing, and identify the exact disk-verified defects that keep `stages/eks/` out of the learner path.

## Where we left off

- Every stage so far ran on `kind`, and every `kind` piece has a cloud counterpart. This page maps each one so you can inspect how Stage 2 set 5 + Stage 3 workloads port to AWS EKS without running live AWS bills.

## Local → EKS prototype

| Local | EKS counterpart | File |
|---|---|---|
| `kind` control plane + workers | EKS + managed node groups | `terraform/cluster/eks.tf`, `node-groups.tf` |
| Local images | ECR repositories | `terraform/ecr.tf` |
| `kind` Docker network | VPC + subnets | `terraform/network/vpc.tf` |
| `local-path` volumes | EBS CSI + `ebs-gp3` `StorageClass` | `terraform/storage/storageclass.tf` |
| MetalLB address | AWS Load Balancer Controller (LBC) NLB | `terraform/gateway/envoyproxy.yaml.tftpl` |
| Local kubeconfig identity | **EKS Pod Identity** + IAM | `terraform/cluster/pod-identity.tf`, `iam-policies.tf` |

- The table says what the files **attempt**. It does not certify the combination is correct or safe.
- The prototype ports unhardened Stage 2 set 5 + Stage 3 workloads, not the Stage 4–8 baseline.

## AWS control-plane and data-plane mechanics in the prototype

- **EKS Pod Identity (`terraform/cluster/pod-identity.tf`), not IRSA:** The file associates four IAM roles trusting `pods.eks.amazonaws.com` via `aws_eks_pod_identity_association`, for the ServiceAccounts `ebs-csi-controller-sa`, `aws-load-balancer-controller`, `aws-node` and `eks-pod-identity-agent`. Pods fetch temporary credentials from the node-local `eks-pod-identity-agent` DaemonSet without per-cluster OIDC issuer annotations. IRSA remains a supported alternative (and the only option on Fargate). Two parts of this wiring are open questions, not reference mechanics:
  - The association for `eks-pod-identity-agent` itself is circular. The agent is what serves Pod Identity credentials, and AWS documents its `AmazonEKSPodIdentityAgentPolicy` on the **node** role.
  - `terraform/cluster/addons.tf` also passes these `pods.eks.amazonaws.com` roles as `service_account_role_arn`, which is the IRSA annotation path.
- **Why the `ebs-gp3` `StorageClass` is required (`terraform/storage/storageclass.tf`):** A fresh EKS cluster has **no default StorageClass backed by the EBS CSI driver**. The `aws-ebs-csi-driver` addon installs the `ebs.csi.aws.com` provisioner but creates no class. Depending on version, a legacy `gp2` class using the in-tree provisioner may exist, but on 1.30 and later it is not marked default. The prototype's comment ("no StorageClass objects at all") overstates this. Without `ebs-gp3` (`is-default-class: "true"`, `encrypted: "true"`, `WaitForFirstConsumer`), Stage 3 PVCs that omit `storageClassName` remain `Pending`. `WaitForFirstConsumer` delays EBS volume creation until `kube-scheduler` picks a node in one Availability Zone. *(Note: the prototype carries `mountOptions: ["debug"]` as an experimental setting.)*
- **LBC NLB annotations + VPC CNI (`terraform/gateway/envoyproxy.yaml.tftpl`):** Configures `aws-load-balancer-type: external` and `aws-load-balancer-nlb-target-type: ip`. Because EKS VPC CNI assigns each Pod a VPC-routable IP, IP target mode lets the NLB send packets directly to Envoy Pod IPs and skips the `NodePort` hop.

:::note[Prototype / Research input only — do not run as a learner lifecycle]
Excerpt from `stages/eks/terraform/gateway/envoyproxy.yaml.tftpl` (reference inspection only):
:::

```yaml
# Prototype / Research input only — stages/eks/terraform/gateway/envoyproxy.yaml.tftpl
apiVersion: gateway.envoyproxy.io/v1alpha1
kind: EnvoyProxy
metadata:
  name: envoyproxy-lb-config
  namespace: apollo-airlines-apps
spec:
  provider:
    type: Kubernetes
    kubernetes:
      envoyService:
        type: LoadBalancer
        annotations:
          service.beta.kubernetes.io/aws-load-balancer-type: "external"
          service.beta.kubernetes.io/aws-load-balancer-nlb-target-type: "${nlb_ip_target_type}"
          service.beta.kubernetes.io/aws-load-balancer-scheme: "${nlb_scheme}"
          service.beta.kubernetes.io/aws-load-balancer-ip-address-type: "ipv4"
          service.beta.kubernetes.io/aws-load-balancer-name: "${nlb_name}"
```

## Known structural defects on disk

Seven concrete defects in `stages/eks/` (six verified on disk, plus mixed v20/v21 module arguments) block it from being a runnable stage:

1. **Missing directory (`scripts/apply-workloads.sh:105`):** Runs `kubectl apply -f "${STAGE3_DIR}/k8s/serviceaccounts/"`, which does not exist (`ServiceAccount` manifests in Stage 3 live in `stages/stage3/k8s/config/`).
2. **Placeholder frontend URLs & HTTP-only Gateway (`scripts/apply-workloads.sh:70-79`, `terraform/gateway/gateway.yaml:14-16`):** Bakes `http://identity.nip.io` (without the NLB address) into the `frontend` bundle before NLB provisioning, and `gateway.yaml` only configures HTTP port `80` with no TLS listener.
3. **Un-isolated kubeconfig & missing account guard (`scripts/up.sh:57`):** Mutates `~/.kube/config` via `aws eks update-kubeconfig`, and none of the scripts enforce an `APOLLO11_AWS_ACCOUNT` allowlist.
4. **Broken cleanup path & substring ENI sweep (`scripts/down.sh:57,119,129-133`):** `down.sh` changes directory (`cd "$TF_DIR"`) at line 57 and then invokes `./scripts/ebs-sweep.sh` at line 119, breaking the relative path; `down.sh:129-133` also still sweeps EC2 network interfaces by `*${CLUSTER_NAME}*` description substring.
5. **No Stage 4–8 hardening:** Ports Stage 2 set 5 + Stage 3 manifests without probes, resource limits, PDBs, Helm packaging, observability, autoscaling, or Stage 8 security controls.
6. **Root module never declares its modules (`terraform/outputs.tf:20-52`, `terraform/providers.tf:10-16`):** Terraform loads only the `.tf` files in the working directory. The root references `module.eks` and `module.vpc`, but no root file has a `module` block, and the `cluster/`, `network/`, `storage/` and `gateway/` sub-directories are never called. `terraform validate` therefore fails with `Reference to undeclared module`, and `up.sh`'s `terraform apply` cannot build the cluster. See [Infrastructure and ownership](./learn/cloud/infrastructure-and-ownership#read-only-terraform-inspection-stageseksterraform).
7. **Mixed `terraform-aws-modules/eks` v20/v21 argument names (`terraform/cluster/eks.tf`, verify):** The file pins `~> 21.0` and uses v21 names (`name`, `kubernetes_version`, `endpoint_public_access`), but also v20 names (`cluster_addons`, `cluster_security_group_additional_rules`) that v21 renamed to `addons` and `security_group_additional_rules`. It would fail validation once defect 6 is fixed.

## What changes in the cloud

| Unchanged | Changes |
|---|---|
| Deployment → ReplicaSet → Pods; Service selects ready Pods; StatefulSet → PVCs | `LoadBalancer` → real cloud LB (cost); PVC → EBS (zonal); Pods use **EKS Pod Identity** instead of long-lived keys; nodes/NAT/EBS/ECR cost money and can outlive a failed command |

- EBS volumes are **zonal**: the Pod must run where the volume can attach. `WaitForFirstConsumer` aligns first placement; it is not replication.

## Read the prototype (no AWS credentials)

```bash
sed -n '1,120p' stages/eks/README.md
sed -n '1,64p' stages/eks/terraform/storage/storageclass.tf
sed -n '1,90p' stages/eks/terraform/cluster/pod-identity.tf
sed -n '1,37p' stages/eks/terraform/gateway/envoyproxy.yaml.tftpl
sed -n '1,157p' stages/eks/scripts/down.sh

# Read-only Terraform validation on the prototype (no cloud resources created;
# init downloads providers from registry.terraform.io)
terraform -chdir=stages/eks/terraform fmt -check -recursive
terraform -chdir=stages/eks/terraform init -backend=false
terraform -chdir=stages/eks/terraform validate   # expected to fail: root references module.eks/module.vpc
                                                 # declared in sub-directories it never calls (see Infrastructure and ownership)
# When inspecting an existing workspace with state:
# terraform -chdir=stages/eks/terraform state list
# terraform -chdir=stages/eks/terraform output
```

Expected `validate` result: **failure**, which is defect 6 (excerpt, unverified):

```text
Error: Reference to undeclared module

  on outputs.tf line 20, in output "cluster_name":
  20:   value       = module.eks.cluster_name

No module call named "eks" is declared in the root module.
```

- A failing `validate` is the expected evidence here, not a problem with your setup.
- To practise `init → plan → apply → state → destroy` with a root module that *does* call its modules, use [Operate: Terraform on a local cluster](./operate/terraform-local) ($0). For a cost-guarded EKS walkthrough that does not use this prototype, see [Operate: EKS basics](./operate/eks-basics).

| Resource | Scope | Stateful? | Billable? |
|---|---|---|---|
| EKS cluster | AWS-managed | No | Yes |
| EBS volume | One zone | Yes | Yes |
| NLB | AWS-managed | No | Yes |
| ECR repo | Regional | Images | Storage |
| IAM role | Account | No | No |

- **The rule a safe teardown must follow:** delete only what *your own* Terraform run or cluster controllers created, as proven by state or ownership tags. Never sweep a region by a name substring or a broad tag.

## You should now be able to explain

- Map kind concepts to AWS ones.
- Explain why Pod-replacement persistence is not AZ recovery.
- Say why scripts in `stages/eks/` are reference-only.

Next: [Stage 9: Lunar Orbit](./stage-9) or [Operate: EKS basics](./operate/eks-basics).

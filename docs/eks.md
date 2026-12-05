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

- **EKS Pod Identity (`terraform/cluster/pod-identity.tf`), not IRSA:** Associates four IAM roles (`ebs-csi-controller-sa`, `aws-load-balancer-controller`, `aws-node`, `eks-pod-identity-agent`) trusting `pods.eks.amazonaws.com` via `aws_eks_pod_identity_association`. Pods fetch temporary STS tokens from the node-local `eks-pod-identity-agent` DaemonSet without per-cluster OIDC issuer annotations.
- **Why `ebs-gp3` `StorageClass` is required (`terraform/storage/storageclass.tf`):** Fresh EKS clusters ship with **zero `StorageClass` objects**—the `aws-ebs-csi-driver` addon installs the `ebs.csi.aws.com` provisioner without creating a default class. Without `ebs-gp3` (`is-default-class: "true"`, `encrypted: "true"`, `WaitForFirstConsumer`), Stage 3 PVCs remain `Pending` indefinitely. `WaitForFirstConsumer` delays EBS volume creation until `kube-scheduler` picks a node in one Availability Zone. *(Note: the prototype carries `mountOptions: ["debug"]` as an experimental setting.)*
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

Five concrete defects verified in `stages/eks/` block it from being a runnable stage:

1. **Missing directory (`scripts/apply-workloads.sh:105`):** Runs `kubectl apply -f "${STAGE3_DIR}/k8s/serviceaccounts/"`, which does not exist (`ServiceAccount` manifests in Stage 3 live in `stages/stage3/k8s/config/`).
2. **Placeholder frontend URLs & HTTP-only Gateway (`scripts/apply-workloads.sh:70-79`, `terraform/gateway/gateway.yaml:14-16`):** Bakes `http://identity.nip.io` (without the NLB address) into the `frontend` bundle before NLB provisioning, and `gateway.yaml` only configures HTTP port `80` with no TLS listener.
3. **Un-isolated kubeconfig & missing account guard (`scripts/up.sh:57`):** Mutates `~/.kube/config` via `aws eks update-kubeconfig`, and none of the scripts enforce an `APOLLO11_AWS_ACCOUNT` allowlist.
4. **Broken cleanup path & substring ENI sweep (`scripts/down.sh:57,119,129-133`):** `down.sh` changes directory (`cd "$TF_DIR"`) at line 57 and then invokes `./scripts/ebs-sweep.sh` at line 119, breaking the relative path; `down.sh:129-133` also still sweeps EC2 network interfaces by `*${CLUSTER_NAME}*` description substring.
5. **No Stage 4–8 hardening:** Ports Stage 2 set 5 + Stage 3 manifests without probes, resource limits, PDBs, Helm packaging, observability, autoscaling, or Stage 8 security controls.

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

# Read-only Terraform validation on the prototype modules (no cloud resources created)
terraform -chdir=stages/eks/terraform fmt -check -recursive
terraform -chdir=stages/eks/terraform init -backend=false
terraform -chdir=stages/eks/terraform validate
# When inspecting an existing workspace with state:
# terraform -chdir=stages/eks/terraform state list
# terraform -chdir=stages/eks/terraform output
```

| Resource | Scope | Stateful? | Billable? |
|---|---|---|---|
| EKS cluster | AWS-managed | No | Yes |
| EBS volume | One zone | Yes | Yes |
| NLB | AWS-managed | No | Yes |
| ECR repo | Regional | Images | Storage |
| IAM role | Account | No | No |

- **The rule a safe teardown must follow:** delete only what *your own* Terraform run created and tagged. Never sweep a region by tag or name.

## You should now be able to explain

- Map kind concepts to AWS ones.
- Explain why Pod-replacement persistence is not AZ recovery.
- Say why scripts in `stages/eks/` are reference-only.

Next: [Stage 8](./stage-8) or back to [Stage 7](./stage-7).

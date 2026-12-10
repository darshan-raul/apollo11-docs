---
title: From local clusters to cloud
description: "Which system fulfils each Kubernetes request locally versus on managed AWS EKS, and what changes underneath."
---

# From local clusters to cloud

*Lunar Orbit · Planned*

:::warning[Planned module — design reference (no runnable cloud lab yet)]
Stage 9 (*Lunar Orbit*) is planned, and `Apollo11/stages/eks/` is a prototype reference only (not yet verified through a live AWS apply/verify/destroy run — see [EKS boundary](../../eks)). This chapter maps what transfers unchanged from `kind` versus what changes in the cloud.
:::

Most of Apollo Airlines' Kubernetes manifests (`Deployment`, `Service`, `StatefulSet`, `HTTPRoute`, probes, `HPA`) apply to Amazon EKS unchanged. What changes completely is **who fulfills the infrastructure requests underneath** — and what fails or bills money when assumptions break.

## Local `kind` vs. Managed Cloud (EKS)

| Kubernetes / App Layer | On Local `kind` (Stages 1–7) | On Planned AWS EKS (Stage 9) | Operational difference |
|---|---|---|---|
| **Ingress / LoadBalancer** | MetalLB on Docker bridge (`172.18.0.x`), `$0` | AWS Network Load Balancer (`AWS Load Balancer Controller`) | Cloud LB provisions billable AWS ENIs and must be deleted before `terraform destroy`. |
| **DNS & TLS** | `/etc/hosts` + self-signed cert | Route 53 + ACM / `cert-manager` | Real public DNS resolution and browser-trusted certificates. |
| **Pod Networking** | `kindnet` overlay on 1 host | AWS VPC CNI (Pods get VPC ENI IPs) | Pod count per EC2 node is bounded by instance ENI/IP capacity. |
| **Persistent Volumes** | `local-path` directory on 1 laptop SSD | EBS CSI (`gp3`), pinned to 1 Availability Zone | An EBS volume in `us-east-1a` cannot attach to a worker in `us-east-1b`. |
| **Workload AWS Auth** | None (`$0` local containers) | **EKS Pod Identity** (`ServiceAccount` → IAM role) | Grants Pods scoped AWS API permissions without static access keys. |

:::tip[Operate it]
[Operate: EKS basics](../../operate/eks-basics) walks through each row of this table on a minimal, **billable** EKS cluster: account guard, Pod Identity, a zonal EBS volume, an NLB-backed Service, and a tag-scoped teardown audit. Every step has its expected output, so you can read it without spending.
:::

## What "portable" really means

Helm charts and container images move easily (`Artifact` and `API` portability), but **behavior and operations are environment-specific**:
- On `kind`, all 3 "nodes" die together on laptop reboot, and nothing bills per hour.
- In AWS, Availability Zones fail independently, cloud load balancers take minutes to provision, and forgetting a single `LoadBalancer` Service or PVC leaves ongoing hourly charges.

### Cloud networking, cost & database realities

- **AWS VPC CNI ENI/IP limits & Prefix Delegation (`/28`):** Every Pod on EKS receives a real VPC IP from its node's Elastic Network Interfaces. Small instances (`t3.small`) cap at ~11 Pods by default and can exhaust narrow VPC subnets; enabling VPC CNI **Prefix Delegation** assigns `/28` IP blocks per ENI to raise Pod density safely.
- **Multi-AZ NAT Gateways & cross-AZ data transfer:** A single NAT Gateway is both a single-AZ outage point and adds cross-AZ egress charges from private subnets; likewise, Pod-to-Pod calls crossing Availability Zones bill per GB unless bounded with **Topology Aware Routing** (`trafficDistribution: PreferClose`).
- **Managed DB (RDS/Aurora) vs. in-cluster StatefulSet:** Running PostgreSQL inside a single-replica zonal EBS StatefulSet works for Stage 3 learning, whereas cloud production typically uses managed RDS/Aurora (automated multi-AZ failover, PITR backups, minor patching) or an HA Kubernetes operator like CloudNativePG across three AZs.

### Inspecting automated TLS (`cert-manager`) on a cloud cluster

In Stage 9's target architecture, `cert-manager` automates ACME certificate issuance instead of `generate-certs.sh`. Each issuance walks a CRD chain (`ClusterIssuer` → `Certificate` → `CertificateRequest` → `Order` → `Challenge`):

```bash
# Planned / Illustrative — not yet in Apollo11 (requires cert-manager installed)
kubectl get clusterissuer,certificate,certificaterequest,order,challenge -A
kubectl describe certificate apollo-edge-tls -n apollo-airlines-apps
```

<KnowledgeCheck
  title="Check your understanding"
  questions={[
    {
      question: "Which parts of Apollo Airlines transfer mostly unchanged from kind to EKS, versus what changes underneath?",
      options: [
        "App Deployments, Services, probes, and HPA transfer; LoadBalancer provisioning, zonal storage, CNI, DNS/TLS, and IAM change.",
        "Every Deployment must be rewritten into EC2 systemd units.",
        "Only ConfigMaps change."
      ],
      answer: 0,
      explanation: "Kubernetes API objects stay portable while cloud controllers replace local shims like MetalLB and local-path."
    },
    {
      question: "Why can the exact same StatefulSet PVC behave differently on EKS than on kind?",
      options: [
        "EKS disables StatefulSets.",
        "Cloud block volumes (EBS) are pinned to one Availability Zone rather than a single shared host disk.",
        "StatefulSets require LoadBalancer Services."
      ],
      answer: 1,
      explanation: "A Pod mounting an EBS volume can only schedule onto worker nodes in that same AZ."
    },
    {
      question: "How do EKS workloads authenticate to AWS APIs cleanly without static access keys?",
      options: [
        "Hardcode AWS_ACCESS_KEY_ID into a ConfigMap.",
        "Bind Kubernetes ServiceAccounts to IAM roles via EKS Pod Identity.",
        "Enable privileged: true."
      ],
      answer: 1,
      explanation: "EKS Pod Identity issues temporary IAM credentials scoped to specific ServiceAccounts."
    }
  ]}
/>

**Next chapter:** [Infrastructure and ownership](./infrastructure-and-ownership)

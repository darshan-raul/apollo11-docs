---
title: "Lunar Orbit — Carry the Mission Beyond the Local Cluster"
sidebar_label: "Mission briefing"
---

# Lunar Orbit: cloud and recovery

:::warning[Planned module — conceptual only]
- **Status:** Conceptual curriculum only. `Apollo11/stages/stage9/` contains `README.md` only (legacy `code/`, `k8s/`, and Terraform scaffolding were pruned in `18c887e`), and the standalone AWS EKS prototype in `Apollo11/stages/eks` is **research input / prototype only** (based on Stage 2 substage 5 + Stage 3, trailing Stage 4–7 hardening, and not yet verified through a real-account apply/verify/destroy lifecycle — see [EKS boundary](../eks) and [Stage 9 plan](../stage-9)).
- **Prerequisites:** [Command Module · Security](./command-module) and runnable Stages 1–7 on `kind`
- **Estimated study time:** 2.5–3.5 hours (4 conceptual chapters)
- **Planned architectural shift:** Single-machine `kind` cluster (`local-path` PVs, MetalLB L2 IPs, `/etc/hosts`) → managed cloud Kubernetes (AWS EKS + Terraform VPC/**EKS Pod Identity**/EBS CSI/NLB, real DNS/TLS, multi-AZ nodes with **Cluster Autoscaler**, cluster upgrades, Velero backup/restore, EKS-to-GKE portability analysis, and full cost-safe teardown)
:::

## The mission problem

Apollo Airlines' Helm chart and Kustomize overlays apply to a cloud Kubernetes cluster with surprisingly few manifest changes—yet almost every operational assumption changes underneath them. On `kind`, MetalLB hands out Docker-bridge IPs, `local-path` writes to a container directory, all three "nodes" share one laptop SSD, and tearing down costs zero dollars.

In the cloud, a `LoadBalancer` Service provisions a billable cloud Network Load Balancer, a `PersistentVolumeClaim` provisions an Availability-Zone–pinned EBS volume, IAM roles govern who owns every cloud resource, and forgetting one orphaned load balancer or unattached disk keeps charging your account after `kubectl delete namespace`. Lunar Orbit prepares you for cloud ownership, multi-AZ topology, upgrades, rehearsed disaster recovery, and complete teardown.

## What changes in this module (local vs cloud boundary)

```mermaid
flowchart LR
  subgraph LOCAL["Local kind (Stages 1-7)"]
    L1["MetalLB L2 IP + /etc/hosts"]
    L2["local-path node directory"]
    L3["3 Docker containers on 1 host"]
    L4["kind delete cluster ($0)"]
  end
  subgraph CLOUD["Managed Cloud EKS (Planned Stage 9)"]
    C1["Cloud NLB + External DNS / TLS"]
    C2["EBS CSI volumes (AZ-pinned)"]
    C3["Multi-AZ Managed Node Groups + EKS Pod Identity"]
    C4["Velero Backup/Restore + Terraform Destroy"]
  end
  LOCAL ==>|"same workload manifests,<br/>new failure domains & cost"| CLOUD
```

### Local `kind` vs managed cloud mapping

| Platform concern | Local `kind` (Stages 1–7) | Managed cloud EKS (Planned Stage 9) |
|---|---|---|
| **External ingress** | MetalLB L2 pool + local `/etc/hosts` + self-signed TLS | AWS Network Load Balancer + real DNS + automated TLS |
| **Persistent storage** | `local-path` directory inside one node container | EBS CSI volumes pinned to a single Availability Zone |
| **Cluster & node lifecycle** | `kind create/delete cluster` on one laptop | Terraform VPC/EKS (`EKS Pod Identity`) + managed node groups + **Cluster Autoscaler** + rolling version upgrades |
| **Disaster recovery & teardown** | Rebuild from scratch in minutes at `$0` | Velero backup + rehearsed restore + EKS-to-GKE portability analysis + audited zero-residue cloud teardown |

## Chapter roadmap

| # | Chapter | Focus | Est. Time |
|---|---|---|---|
| 1 | [Local to cloud](../learn/cloud/local-to-cloud) | What transfers unchanged from `kind` vs what changes (CNI, LoadBalancer, CSI storage, EKS Pod Identity, DNS/TLS) | 30 min |
| 2 | [Infrastructure and ownership](../learn/cloud/infrastructure-and-ownership) | Terraform state and VPC/EKS lifecycle, managed control plane vs worker ownership, and EKS Pod Identity boundaries | 35 min |
| 3 | [Topology, scaling and upgrades](../learn/cloud/topology-scaling-and-upgrades) | Multi-AZ failure domains, AZ-pinned block volumes, Cluster Autoscaler node scaling, and zero-downtime control-plane/node upgrades | 35 min |
| 4 | [Backup, restore and teardown](../learn/cloud/backup-restore-and-teardown) | Velero backup vs rehearsed restore verification, RPO/RTO validation, auditing cloud billing residue, and EKS-to-GKE portability analysis | 35 min |

## Ground rules & prototype boundaries

- **A backup only counts after a restore is rehearsed and the application is verified.** An object-storage snapshot that has never been restored into a fresh namespace and queried through `booking` is an untested assumption.
- **Teardown is an audit, not just `kubectl delete`.** Complete cloud teardown must account for EBS volumes, elastic/load-balancer addresses, NAT gateways, IAM roles, snapshots, and ECR images so nothing leaks cost.
- **Stage 9 requires a portability comparison:** After the AWS/EKS lifecycle and Velero restore rehearsal, Stage 9 concludes with a required **EKS-to-GKE architecture and manifest portability analysis** (hands-on GKE deployment is optional).
- **Inspect the current boundary:** Review the unverified [EKS prototype boundary](../eks) (`stages/eks/`, research input only based on Stage 2 substage 5 + Stage 3) and the planned [Stage 9 capstone scope](../stage-9) (`stages/stage9/` contains `README.md` only) before running any cloud provisioning.

## Readiness gate: before you move on

You are ready for the final Capstone when you can answer these without checking notes:

1. Which three `kind`-specific components from Stages 2–3 are replaced by cloud-native equivalents on AWS EKS?
2. Why can an EBS-backed `booking-db-0` Pod fail to reschedule onto a healthy worker node in a *different* Availability Zone?
3. During a managed EKS minor-version upgrade, what order do control plane and worker nodes upgrade in, and how do Stage 4 `PodDisruptionBudget`s interact with node draining?
4. What concrete evidence proves a Velero backup of Apollo Airlines is actually usable for disaster recovery?
5. Why can running `terraform destroy` fail—or leave billable orphans behind—if Kubernetes `LoadBalancer` Services and PVCs were not deleted first?

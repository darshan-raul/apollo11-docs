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

<ArchitectureCanvas
  title="Stage 9 (Planned): Local kind vs. Managed AWS EKS Capstone"
  subtitle="Application manifests stay portable while edge load balancers, storage zones, IAM ownership, and cloud costs change fundamentally."
  flow={["Terraform VPC + EKS", "NLB + External TLS", "EBS CSI (AZ-Pinned)", "Cluster Autoscaler + Upgrades", "Velero Restore + Zero-Residue Teardown"]}
  zones={[
    {
      id: "local",
      title: "Local kind (Stages 1–7)",
      subtitle: "Single-host learning cluster",
      tone: "worker",
      items: [
        {
          id: "l-net",
          name: "MetalLB + /etc/hosts",
          badge: "$0",
          sublabel: "Self-signed local TLS",
          tone: "edge",
          connectsTo: ["c-net"],
          detail: "Simulates LoadBalancer Services on Docker bridge IPs (172.18.0.50–100) with local hosts-file routing."
        },
        {
          id: "l-sto",
          name: "local-path Host Dir",
          badge: "Single node",
          sublabel: "rancher.io/local-path",
          tone: "workload",
          connectsTo: ["c-sto"],
          detail: "Writes Postgres PVCs onto one kind worker container's disk. Destroyed instantly on kind delete cluster."
        }
      ]
    },
    {
      id: "cloud",
      title: "AWS EKS Capstone (Planned Stage 9)",
      subtitle: "Multi-AZ managed infrastructure",
      tone: "control",
      items: [
        {
          id: "c-net",
          name: "AWS NLB + Real DNS/TLS",
          badge: "Cloud LB",
          sublabel: "AWS Load Balancer Controller",
          tone: "edge",
          detail: "Provisions billable AWS load balancers and public TLS certificates—must be cleaned up before terraform destroy."
        },
        {
          id: "c-sto",
          name: "EBS CSI (AZ-Pinned)",
          badge: "gp3",
          sublabel: "Bound to 1 Availability Zone",
          tone: "data",
          detail: "EBS volumes are zonal: booking-db-0 cannot reschedule to a worker in a different AZ than its gp3 volume."
        },
        {
          id: "c-iam",
          name: "Terraform + EKS Pod Identity",
          badge: "Multi-AZ",
          sublabel: "Cluster Autoscaler + rolling upgrades",
          tone: "control",
          detail: "Separates Terraform infrastructure state from Kubernetes Helm ownership, maps IAM roles via EKS Pod Identity, and enforces PDBs during EKS node upgrades."
        },
        {
          id: "c-dr",
          name: "Velero + Teardown Audit",
          badge: "DR & Cost",
          sublabel: "Rehearsed restore + EKS->GKE guide",
          tone: "warn",
          detail: "Requires a live restore rehearsal proving bookings survive namespace/cluster loss, plus an audited zero-orphan teardown and EKS-to-GKE portability analysis."
        }
      ]
    }
  ]}
/>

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

<LabCard
  title="Stage 9 (Planned): Inspect EKS Prototype Boundary"
  badge="PLANNED · PROTOTYPE"
  directory="Apollo11/stages/eks"
  command="cat stages/stage9/README.md && ls -la stages/eks/"
  environment="Architecture review (no live AWS apply until Stage 9 rebuild)"
  duration="15–20 min"
  verify="Understand local-to-cloud substitutions, AZ-pinned EBS limits, and ownership-scoped teardown."
  walkthroughTo="/docs/eks"
  walkthroughLabel="Inspect EKS prototype boundary →"
/>

## Readiness gate: before you move on

<KnowledgeCheck
  title="Lunar Orbit readiness check"
  questions={[
    {
      question: "Why can an EBS-backed booking-db-0 Pod fail to reschedule onto a healthy worker node in a different Availability Zone?",
      options: [
        "EBS volumes are zonal resources—a Pod mounting an AZ-a volume can only schedule onto nodes in AZ-a.",
        "PostgreSQL refuses to boot in another AZ.",
        "kube-scheduler ignores PVCs during node filtering."
      ],
      answer: 0,
      explanation: "EBS CSI volumes are pinned to a single Availability Zone, constraining where StatefulSet Pods mounting that PVC can run."
    },
    {
      question: "What concrete evidence proves a Velero backup of Apollo Airlines actually works for disaster recovery?",
      options: [
        "Seeing velero backup get report Phase: Completed.",
        "Restoring the snapshot into a fresh namespace/cluster and verifying historical bookings via booking's API.",
        "Checking that S3 bucket versioning is enabled."
      ],
      answer: 1,
      explanation: "A backup is only proven once an end-to-end restore into a clean environment passes application-level checks."
    },
    {
      question: "Why can running terraform destroy fail or leave billable orphans if Kubernetes LoadBalancer Services and PVCs were not deleted first?",
      options: [
        "Kubernetes controllers provisioned AWS NLBs/ALBs and EBS volumes outside Terraform state, blocking VPC/subnet deletion.",
        "Terraform deletes S3 buckets before EKS.",
        "EKS Pod Identity blocks IAM cleanup."
      ],
      answer: 0,
      explanation: "Out-of-band cloud resources created by Kubernetes controllers hold ENIs/dependencies on VPC subnets and incur ongoing charges."
    }
  ]}
/>

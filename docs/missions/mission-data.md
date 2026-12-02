---
title: "Stage 3 — Mission Data: Keep the Reservation"
description: "Understand how Apollo keeps database files across Pod replacement, gives each database a stable identity, and separates persistence from recovery."
sidebar_label: "Mission briefing"
---

# Stage 3 · Mission Data: storage & state

:::info[Module overview]
- **Status:** Runnable local lab (`Apollo11/stages/stage3`, 69/69 verify checks)
- **Prerequisites:** [Stage 2 · Guidance](./guidance) (ClusterIP Services, CoreDNS, Envoy Gateway + MetalLB access stack)
- **Estimated study time:** 3.5–4.5 hours (6 chapters + Stage 3 walkthrough)
- **Architectural shift:** Four ephemeral `emptyDir` database Deployments → four `StatefulSet`s (`identity-db`, `flight-db`, `booking-db`, `redis`) backed by 1Gi `PersistentVolumeClaim`s, headless Services, PostgreSQL `/docker-entrypoint-initdb.d/` schema hooks, and idempotent seed Jobs
:::

## The mission problem

Stage 2 gives Apollo Airlines stable Service names and an HTTPS Envoy Gateway entry point, but those names only survive Pod replacement—they do not preserve data. All three PostgreSQL databases and Redis still run as Deployments with `emptyDir` volumes. When `booking-db` is rescheduled, its replacement answers at the same Service name with an empty data directory, silently wiping every passenger reservation.

Stage 3 decouples storage lifetime from Pod lifetime across all four stateful workloads while keeping three distinct responsibilities separate: **PVCs** persist files across Pod replacements, **StatefulSets** reconnect each ordinal member (`booking-db-0`) to its own claim and headless DNS record, and **entrypoint hooks plus idempotent seed Jobs** initialize fresh volumes without masquerading as database migrations or backups.

## What changes in this module

<ArchitectureCanvas
  title="Stage 3: Dual-Service StatefulSets, PVCs & Backup Separation"
  subtitle="Separates data persistence (PVCs), stable ordinal reconnection (StatefulSets + headless DNS), and initialization/backups."
  flow={["App Services", "ClusterIP (booking-db:5432)", "StatefulSet (booking-db-0)", "PVC (pg-data-booking-db-0)", "PV (local-path) + pg-backup"]}
  zones={[
    {
      id: "svc",
      title: "Client & Peer Discovery",
      subtitle: "Two Services per DB",
      tone: "edge",
      items: [
        {
          id: "cips",
          name: "ClusterIP Service",
          badge: ":5432",
          sublabel: "booking-db / identity-db / flight-db",
          tone: "edge",
          connectsTo: ["sts"],
          detail: "App clients keep connecting to stable ClusterIP names (booking-db:5432) decoupled from StatefulSet ordinal numbers."
        },
        {
          id: "hsvc",
          name: "Headless Service",
          badge: "clusterIP: None",
          sublabel: "booking-db-0.booking-db-headless",
          tone: "control",
          connectsTo: ["sts"],
          detail: "Publishes Pod IPs directly in CoreDNS so operators or peer tools can address a specific ordinal (-0) directly."
        }
      ]
    },
    {
      id: "sts",
      title: "Stateful Workload & Seeding",
      subtitle: "4 StatefulSets",
      tone: "worker",
      items: [
        {
          id: "sts",
          name: "booking-db-0 (+ 3 peers)",
          badge: "StatefulSet",
          sublabel: "identity-db-0 · flight-db-0 · redis-0",
          tone: "workload",
          connectsTo: ["pvc"],
          detail: "Deleting booking-db-0 recreates the exact ordinal name booking-db-0 and reattaches its sticky PVC, while booking's initContainer waits on pg_isready."
        },
        {
          id: "init",
          name: "Init SQL & Seed Jobs",
          badge: "Idempotent",
          sublabel: "/docker-entrypoint-initdb.d/",
          tone: "warn",
          connectsTo: ["sts"],
          detail: "Entrypoint scripts initialize schema only when PGDATA is empty; idempotent seed Jobs insert demo data without overwriting existing reservations."
        }
      ]
    },
    {
      id: "storage",
      title: "Claims, Volumes & Backups",
      subtitle: "WaitForFirstConsumer",
      tone: "data",
      items: [
        {
          id: "pvc",
          name: "1Gi PVCs -> PVs",
          badge: "standard SC",
          sublabel: "pg-data-booking-db-0 · redis AOF",
          tone: "data",
          detail: "rancher.io/local-path provisions a host directory on the scheduled worker node. Survives Pod replacement, not node or PVC deletion."
        },
        {
          id: "backup",
          name: "pg-backup CronJob",
          badge: "0 2 * * *",
          sublabel: "pg-backups 1Gi RWO PVC",
          tone: "data",
          detail: "Runs scheduled pg_dump backups into a dedicated backup PVC—reminding learners that local PVCs alone are not a disaster-recovery plan."
        }
      ]
    }
  ]}
/>

### Three separated stateful responsibilities

| Responsibility | Stage 3 mechanism | What it provides in Apollo Airlines |
|---|---|---|
| **Keep database files** | `PersistentVolumeClaim` (1Gi via `standard` `StorageClass` / `rancher.io/local-path`, `Delete` reclaim) | Storage lifetime outlives individual Pod replacements |
| **Reconnect a member to its files** | `StatefulSet` + headless `Service` (`clusterIP: None`) | `booking-db-0` returns with the same ordinal, DNS record, and `pg-data-booking-db-0` PVC |
| **Prepare, wait & back up** | `/docker-entrypoint-initdb.d/` ConfigMap, idempotent seed `Job`s, `booking` `wait-for-booking-db` `initContainer`, and `pg-backup` `CronJob` (`0 2 * * *` → `pg-backups` 1Gi RWO PVC) | Initializes fresh volumes, gates `booking` startup on `pg_isready`, and runs scheduled logical dumps without claiming to be migrations |

## Chapter roadmap

| # | Chapter | Focus | Est. Time |
|---|---|---|---|
| 1 | [Volume lifetimes](../learn/storage/volume-lifetimes) | Process restart vs container restart vs Pod replacement, `emptyDir` boundaries, and `kind` local storage limits | 25 min |
| 2 | [Claims and provisioning](../learn/storage/claims-and-provisioning) | PVC, PV, `StorageClass`, dynamic provisioning, `WaitForFirstConsumer`, and `ReadWriteOnce` semantics | 35 min |
| 3 | [StatefulSets and headless DNS](../learn/storage/statefulsets-and-headless-dns) | Stable ordinals (`-0`), `clusterIP: None` headless Services, per-member DNS, and why Apollo keeps two Services per DB | 35 min |
| 4 | [StatefulSet storage and operations](../learn/storage/statefulset-storage-and-operations) | `volumeClaimTemplates`, PVC retention vs PV reclaim policies, and Redis AOF persistence | 30 min |
| 5 | [Initialization and seeding](../learn/storage/initialization-and-seeding) | Bootstrap vs seeding vs schema migrations, `/docker-entrypoint-initdb.d/` hooks, and idempotent seed Jobs | 30 min |
| 6 | [Recovery boundaries](../learn/storage/recovery-boundaries) | Persistence vs availability vs replication vs backups, RPO/RTO, and what a restore rehearsal actually proves | 30 min |

## Hands-on walkthrough & lab track

Follow the [Stage 3 walkthrough](../stage-3) from `Apollo11/stages/stage3`. The Envoy Gateway + MetalLB access stack from Stage 2 substage 5 carries forward here and remains the baseline for Stages 4–7.

<LabCard
  title="Stage 3: StatefulSets, PVCs & Recovery Verification"
  badge="OFFLINE + 70 CHECKS"
  directory="Apollo11"
  command="bash learner-work/stage3/check.sh && bash stages/stage3/scripts/apply.sh && bash stages/stage3/scripts/verify.sh"
  environment="kind-apollo11 (4 StatefulSets + pg-backup CronJob)"
  duration="35–40 min"
  verify="PVCs Bound, booking-db-0 replacement preserves bookings, and verify.sh passes."
  walkthroughTo="/docs/stage-3"
  walkthroughLabel="Open Stage 3 walkthrough →"
/>

In the walkthrough you will:
- **Author first (optional offline lab):** Convert `booking-db` to a StatefulSet + PVC + headless Service in `Apollo11/learner-work/stage3/` and validate offline with `bash learner-work/stage3/check.sh`.
- **Build & deploy** the 4 StatefulSets (`identity-db`, `flight-db`, `booking-db`, `redis`), 1Gi PVCs, headless Services, `booking` `wait-for-booking-db` `initContainer`, idempotent seed Jobs, and the `pg-backup` `CronJob` + `pg-backups` 1Gi `ReadWriteOnce` PVC (`stages/stage3/k8s/jobs/pg-backup-cronjob.yaml`).
- **Inspect** the full storage chain from `booking-db-0` → `PVC` → `PV` → the actual host directory inside the `kind` worker container.
- **Break** the live database by booking a flight and deleting `booking-db-0` (watching it return with a new Pod UID mounted to the same claim).
- **Recover & verify** by querying the same reservation after replacement and running `scripts/verify.sh` (`69/69` checks)—proving data durability rather than merely observing a `Bound` PVC.

:::warning[Local `kind` persistence boundary]
On `kind`, the `standard` `StorageClass` (`rancher.io/local-path` provisioner) creates a directory inside a single worker node container. It survives Pod deletion while the claim and node exist, but it does **not** provide replication, multi-node failover, or recovery if the node container or PVC is destroyed.
:::

## Readiness gate: before you move on

<KnowledgeCheck
  title="Stage 3 readiness check"
  questions={[
    {
      question: "Why does booking-db-0 mount the same PVC even after the Pod is deleted and gets a brand-new UID?",
      options: [
        "StatefulSets preserve ordinal names (booking-db-0) and rebind the matching volumeClaimTemplates PVC (pg-data-booking-db-0).",
        "Kubernetes copies the previous Pod's emptyDir to the new Pod.",
        "Headless Services cache PostgreSQL tables in memory."
      ],
      answer: 0,
      explanation: "StatefulSet Pods have sticky ordinal identities so booking-db-0 always reattaches pg-data-booking-db-0."
    },
    {
      question: "What does volumeBindingMode: WaitForFirstConsumer prevent?",
      options: [
        "Pods from mounting ReadWriteOnce volumes.",
        "Binding a PV on a different node or zone before the Pod is scheduled.",
        "Running initdb on container startup."
      ],
      answer: 1,
      explanation: "WaitForFirstConsumer delays PV provisioning until kube-scheduler picks the Pod's node, ensuring topology alignment."
    },
    {
      question: "Why is seeing seed demo users after a restart NOT sufficient proof of booking durability?",
      options: [
        "Because seed Jobs or entrypoint scripts recreate demo fixtures on a blank database too.",
        "Because PostgreSQL disables WAL logs for demo users.",
        "Because Redis overwrites PostgreSQL on startup."
      ],
      answer: 0,
      explanation: "True durability proof requires writing a post-seed booking, replacing the Pod, and verifying that exact booking still exists."
    }
  ]}
/>

**Start reading:** [Volume lifetimes](../learn/storage/volume-lifetimes).

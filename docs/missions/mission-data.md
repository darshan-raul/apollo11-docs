---
title: "Stage 3 — Mission Data: Keep the Reservation"
description: "Understand how Apollo keeps database files across Pod replacement, gives each database a stable identity, and separates persistence from recovery."
sidebar_label: "Mission briefing"
---

# Stage 3 · Mission Data: storage & state

:::info[Module overview]
- **Status:** Runnable local lab (`Apollo11/stages/stage3`, 85 verify checks on `kind-apollo11`)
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
| 1 | [Volume lifetimes](../learn/storage/volume-lifetimes) | Tear down Stage 2, deploy Stage 3, and map which failure destroys each storage tier | 20 min |
| 2 | [Claims and provisioning](../learn/storage/claims-and-provisioning) | Inspect `PVC`, `PV`, `StorageClass`, `WaitForFirstConsumer`, and `ReadWriteOnce` | 20 min |
| 3 | [StatefulSets and headless DNS](../learn/storage/statefulsets-and-headless-dns) | Sticky ordinals (`booking-db-0`) and why Apollo pairs `ClusterIP` with a headless Service | 20 min |
| 4 | [StatefulSet storage and operations](../learn/storage/statefulset-storage-and-operations) | `volumeClaimTemplates`, retain vs. delete policies, and Redis AOF persistence | 20 min |
| 5 | [Initialization and seeding](../learn/storage/initialization-and-seeding) | Separate one-time schema hooks from idempotent seed Jobs and `initContainer` waits | 20 min |
| 6 | [Recovery boundaries](../learn/storage/recovery-boundaries) | Persistence vs. HA vs. backups (`pg-backup` `CronJob` and what it still does not protect) | 20 min |

## Hands-on walkthrough & lab track

Follow the [Stage 3 walkthrough](../stage-3) from `Apollo11/stages/stage3`. The Envoy Gateway + MetalLB access stack from Stage 2 substage 5 carries forward here and remains the baseline for Stages 4–7.

<LabCard
  title="Stage 3: Author StatefulSet + Verify Persistence"
  badge="AUTHOR + 85 CHECKS"
  directory="Apollo11"
  command="export KUBE_CONTEXT=kind-apollo11 && bash learner-work/stage3/check.sh && bash stages/stage3/scripts/apply.sh && bash stages/stage3/scripts/verify.sh"
  environment="kind-apollo11 (4 StatefulSets + pg-backup CronJob)"
  duration="35–40 min"
  verify="Your authored manifests pass check.sh, PVCs are Bound, bookings survive Pod deletion, and verify.sh passes."
  walkthroughTo="/docs/stage-3"
  walkthroughLabel="Open Stage 3 walkthrough →"
/>

In this module you will:
- **Author-Before-Bootstrap:** Convert `booking-db` to a `StatefulSet` + `PVC` + headless `Service` in `Apollo11/learner-work/stage3/` and validate with `bash learner-work/stage3/check.sh`.
- **Build & deploy** the 4 StatefulSets (`identity-db`, `flight-db`, `booking-db`, `redis`), 1Gi PVCs, headless Services, `booking`'s `wait-for-booking-db` `initContainer`, idempotent seed Jobs, and the `pg-backup` `CronJob`.
- **Inspect, break & recover** by booking a flight, deleting `booking-db-0` (watching it return with a new Pod UID mounted to the same claim), and verifying `scripts/verify.sh` (`85` checks on multi-worker `kind-apollo11`).
- **Operate** the data tier beyond the happy path: restore a lost database in place from `pg-backups`, debug a `Pending` or stuck `Terminating` claim, scale a StatefulSet, resize a volume and back up Redis, in [Operate PostgreSQL, Redis and PVCs](../operate/postgres-and-pvcs.md).

:::warning[Local `kind` persistence boundary]
On `kind`, the `standard` `StorageClass` (`rancher.io/local-path` provisioner) creates a directory inside a single worker node container. It survives Pod deletion while the claim and node exist, but it does **not** provide replication, multi-node failover, or recovery if the node container or PVC is destroyed.
:::

After the walkthrough, practise the day-two work in [Operate PostgreSQL, Redis and PVCs](../operate/postgres-and-pvcs.md): health queries, capacity, running `pg-backup`, copying data off the cluster, an in-place restore, safe StatefulSet changes, Redis AOF repair, and break-and-fix drills. The optional [CloudNativePG lab](../labs/cloudnativepg) shows what a database operator automates on top of this.

**Start reading:** [Volume lifetimes](../learn/storage/volume-lifetimes).

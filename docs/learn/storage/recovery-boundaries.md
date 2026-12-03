---
title: "Recovery boundaries"
description: "Separate persistence, availability, replication, and backups, inspect Stage 3's pg-backup CronJob, and know what a backup inside the same cluster still does not survive."
---

# Recovery boundaries

*Stage 3 · Mission Data*

:::info[What you will build and learn]
- Separate four terms people mix up: **persistence**, **availability**, **replication**, and **tested backups**.
- Define **RPO** (how much data you can lose) and **RTO** (how long recovery takes).
- Inspect Stage 3's `pg-backup` `CronJob` (`0 2 * * *` → `pg-backups` PVC) and spot its single biggest gap.
:::

Stage 3 PVCs make your database survive Pod restarts and deletions—but **persistence is not disaster recovery**.

| Concept | What it solves | Does Stage 3 have it? |
|---|---|---|
| **Persistence** (PVC) | Files survive Pod replacement | **Yes** (`1Gi` PVCs) |
| **Availability / HA** | App stays online if a DB Pod or node dies | **No** (`replicas: 1` causes brief downtime during Pod replacement) |
| **Replication** | Zero/minimal data loss if a disk dies | **No** (single `local-path` directory on 1 node) |
| **Tested off-cluster backup** | Recover from accidental `DELETE`, corruption, or cluster loss | **Partial** (in-cluster `pg-backup` dumps to a local PVC, **not** off-cluster yet) |

## RPO and RTO in plain English

- **RPO (Recovery Point Objective — "how much data can we lose?"):** Daily `pg-backup` at `02:00` means up to **24 hours** of bookings can be lost if the disk dies at `01:59`. Redis `--appendfsync everysec` means up to **~1 second** of queued writes.
- **RTO (Recovery Time Objective — "how fast are we back online?"):** Replacing `booking-db-0` takes seconds; restoring a multi-gigabyte SQL dump from scratch takes longer.

## Inspect Stage 3's `pg-backup` `CronJob`

Look at `stages/stage3/k8s/jobs/pg-backup-cronjob.yaml` and inspect it on the cluster:

```bash
kubectl get cronjob,pvc pg-backups -n apollo-airlines-apps
```

Every night at `0 2 * * *`, `CronJob/pg-backup` spawns a `Job` that runs `pg_dump` across `identity`, `flight`, and `booking` and saves `.sql.gz` files into the `pg-backups` `1Gi` `ReadWriteOnce` PVC.

**The honest limit of Stage 3 backups:** Notice `pg-backups` lives in the **exact same `apollo-airlines-apps` namespace** and on a `kind` worker node using `local-path`! If someone runs `kubectl delete ns apollo-airlines-apps` or loses that worker node, **both the databases and the `pg-backups` PVC are wiped together.** True disaster recovery requires shipping backups off-cluster (covered in Stage 9's cloud design) and regularly rehearsing a real restore into a clean database.

*(You will trigger a manual `pg-backup` Job and run the full `booking-db-0` data-survival proof in Steps 5–7 of the [Stage 3 walkthrough](../../stage-3).)*

## Check your understanding

<KnowledgeCheck
  title="Check your understanding: recovery boundaries"
  questions={[
    {
      question: "With daily pg-backup running at 02:00 UTC, booking-db's disk is permanently destroyed at 01:55 UTC. What is your worst-case data loss (RPO)?",
      options: [
        "Zero data loss.",
        "Up to ~24 hours of bookings made since the previous 02:00 UTC backup.",
        "1 second."
      ],
      answer: 1,
      explanation: "Logical snapshot/dump backups only capture state at the moment the job ran; writes since 02:00 UTC are not in that dump."
    },
    {
      question: "Why does Stage 3's pg-backup CronJob NOT protect against `kubectl delete ns apollo-airlines-apps` or worker node loss?",
      options: [
        "pg_dump files are stored inside the pg-backups PVC in the same namespace and on a node-local volume.",
        "CronJobs never run pg_dump.",
        "Gzip deletes SQL tables."
      ],
      answer: 0,
      explanation: "In-cluster local backups share the same failure domain as the cluster/namespace; disaster recovery requires off-cluster storage."
    },
    {
      question: "What is the only thing that proves a backup actually works?",
      options: [
        "Seeing the CronJob status say Complete.",
        "Rehearsing a real restore into a fresh empty database and verifying row counts and queries.",
        "Checking that the .sql.gz file is larger than 0 bytes."
      ],
      answer: 1,
      explanation: "Untested backups frequently fail on restore due to missing extensions, permissions, or broken dumps—only a restore rehearsal proves recovery."
    }
  ]}
/>

Now complete the hands-on [Stage 3 walkthrough](../../stage-3) (authoring `learner-work/stage3/`, proving `booking-db-0` and `redis-0` persistence, testing `cordon` node-affinity, and running `pg-backup`), then move to [Stage 4 · Flight Control](../../missions/flight-control).

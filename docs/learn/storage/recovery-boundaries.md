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
- Know which recovery path fits which incident, and how to get a copy of the data off the cluster.
:::

Stage 3 PVCs make your database survive Pod restarts and deletions—but **persistence is not disaster recovery**.

| Concept | What it solves | Does Stage 3 have it? |
|---|---|---|
| **Persistence** (PVC) | Files survive Pod replacement | **Yes** (`1Gi` PVCs) |
| **Availability / HA** | App stays online if a DB Pod or node dies | **No** (`replicas: 1` causes brief downtime during Pod replacement) |
| **Replication** | Zero/minimal data loss if a disk dies | **No** (single `local-path` directory on 1 node) |
| **Tested off-cluster backup** | Recover from accidental `DELETE`, corruption, or cluster loss | **Partial** (in-cluster `pg-backup` dumps to a local PVC, **not** off-cluster yet) |

## RPO, RTO, and logical (`pg_dump`) vs. physical (`pg_basebackup` + WAL) backups

- **RPO (Recovery Point Objective — "how much data can we lose?"):** Determined by how frequently committed changes leave the database disk.
- **RTO (Recovery Time Objective — "how fast are we back online?"):** Determined by how long restoring those bytes and replaying logs takes.

| Dimension | Logical backup (`pg_dump` — used in Stage 3) | Physical backup (`pg_basebackup` + continuous WAL archiving / PITR) |
|---|---|---|
| **What it captures** | SQL DDL + `INSERT`/`COPY` statements for one database at the instant the job starts | Raw binary cluster data files (`PGDATA` blocks) plus continuous **Write-Ahead Log (WAL)** segments shipped as transactions commit |
| **RPO** | **Coarse schedule-interval:** daily `02:00` `CronJob` loses up to **24 hours** of bookings if disk dies at `01:59` (Redis `--appendfsync everysec` loses ~1s of queued writes) | **Near-zero / transaction-level:** Point-in-Time Recovery (PITR) replays WAL segments up to the last shipped transaction or exact second before an accidental `DROP TABLE` |
| **RTO** | **Slow SQL replay:** must re-execute every `CREATE TABLE`, `INSERT`, and rebuild every index from scratch | **Fast block-level restore:** copies raw data blocks directly and replays only trailing WAL segments |

## Inspect Stage 3's `pg-backup` `CronJob`

Look at [`stages/stage3/k8s/jobs/pg-backup-cronjob.yaml`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage3/k8s/jobs/pg-backup-cronjob.yaml) (trimmed excerpt):

```yaml
apiVersion: batch/v1
kind: CronJob
metadata:
  name: pg-backup
  namespace: apollo-airlines-apps
spec:
  schedule: "0 2 * * *"
  concurrencyPolicy: Forbid
  jobTemplate:
    spec:
      template:
        spec:
          serviceAccountName: pg-backup
          restartPolicy: OnFailure
          containers:
            - name: pg-backup
              image: postgres:15-alpine
              env:
                - name: PGPASSWORD
                  valueFrom: {secretKeyRef: {name: apollo-airlines-secrets, key: POSTGRES_PASSWORD}}
                - {name: RETENTION_DAYS, value: "7"}
                - {name: KEEP_LAST, value: "5"}
              command:
                - sh
                - -c
                - |
                  set -eu
                  ts="$(date -u +%Y%m%dT%H%M%SZ)"
                  for target in identity-db:identity flight-db:flight booking-db:booking; do
                    host="${target%%:*}"; db="${target#*:}"
                    tmpfile="/backups/${db}-${ts}.sql.tmp"; outfile="/backups/${db}-${ts}.sql.gz"
                    pg_isready -h "$host" -p 5432 -U postgres
                    pg_dump -h "$host" -U postgres -d "$db" -f "$tmpfile"
                    test -s "$tmpfile"            # an empty dump fails the run
                    gzip -c "$tmpfile" > "$outfile" && rm -f "$tmpfile"
                  done
                  # prune: delete dumps older than RETENTION_DAYS, then keep only the newest KEEP_LAST per DB
                  find /backups -type f -name '*.sql.gz' -mtime +"${RETENTION_DAYS}" -delete
                  # ... (per-database `ls -1t | awk 'NR > keep'` loop elided)
              volumeMounts:
                - {name: backup-storage, mountPath: /backups}
          volumes:
            - {name: backup-storage, persistentVolumeClaim: {claimName: pg-backups}}
```

Inspect it on the cluster and trigger a manual backup run:

```bash
kubectl get cronjob/pg-backup pvc/pg-backups -n apollo-airlines-apps
kubectl create job --from=cronjob/pg-backup pg-backup-manual -n apollo-airlines-apps
kubectl wait --for=condition=Complete job/pg-backup-manual -n apollo-airlines-apps --timeout=120s
kubectl logs job/pg-backup-manual -n apollo-airlines-apps
kubectl delete job pg-backup-manual -n apollo-airlines-apps
```

Every night at `0 2 * * *`, `CronJob/pg-backup` spawns a `Job` that runs `pg_dump` across `identity`, `flight`, and `booking`, retains the last `5` dumps per database (and prunes dumps older than `7` days), and saves `.sql.gz` files into the `pg-backups` `1Gi` `ReadWriteOnce` PVC.

## `pg_dump` formats & `.sql.gz` restore rehearsal

| Format | Dump command | Restore command | When to use |
|---|---|---|---|
| **Plain SQL + gzip** (used by Stage 3) | `pg_dump -h identity-db -U postgres -d identity \| gzip > identity.sql.gz` | `gunzip -c identity.sql.gz \| psql -h identity-db -U postgres -d identity_restore_test -v ON_ERROR_STOP=1` | Human-readable SQL; streams directly into `psql` without `pg_restore` |
| **Custom archive** (`-Fc`) | `pg_dump -Fc -h identity-db -U postgres -d identity -f identity.dump` | `pg_restore -h identity-db -U postgres -d identity_restore_test --clean --if-exists -j 2 identity.dump` | Compressed binary archive; supports parallel jobs (`-j`) and selective single-table restores (`-t`) |
| **CSI `VolumeSnapshot`** *(cloud / CSI)* | Apply `VolumeSnapshot` (`snapshot.storage.k8s.io/v1` referencing a `VolumeSnapshotClass`) | Create new `PVC` with `dataSource: {kind: VolumeSnapshot, name: ...}` | Fast block-level snapshot, but **crash-consistent only** on live DBs unless combined with WAL archiving or a pre-snapshot `CHECKPOINT`/quiesce hook |

Rehearse restoring a real `.sql.gz` archive from `/backups` on `pvc/pg-backups` into a scratch database (`identity_restore_test`), verify row counts, and clean up (see the runnable Pod manifest in [Stage 3 · PostgreSQL operations](../../stage-3#postgresql-operations--backuprestore-rehearsal)):

```bash
# Inside a Pod mounting pvc/pg-backups at /backups (with PGPASSWORD from apollo-airlines-secrets):
DUMP=$(ls -1t /backups/identity-*.sql.gz | head -n 1)
psql -h identity-db -U postgres -d postgres -v ON_ERROR_STOP=1 -c "CREATE DATABASE identity_restore_test;"
gunzip -c "$DUMP" | psql -h identity-db -U postgres -d identity_restore_test -v ON_ERROR_STOP=1 >/dev/null
psql -h identity-db -U postgres -d identity_restore_test -tAc "SELECT count(*) FROM users;"   # 2
psql -h identity-db -U postgres -d postgres -v ON_ERROR_STOP=1 -c "DROP DATABASE identity_restore_test;"
```

### Running the CronJob day to day

| Need | Command | Watch out for |
|---|---|---|
| Is it scheduled, paused, running? | `kubectl get cronjob pg-backup -n apollo-airlines-apps` | `TIMEZONE <none>` = the controller's clock (UTC on kind). `LAST SCHEDULE` ignores manual runs |
| Pause for maintenance | `kubectl patch cronjob pg-backup -n apollo-airlines-apps -p '{"spec":{"suspend":true}}'` | Remember to set it back to `false` |
| Missed runs | `startingDeadlineSeconds: 300` | A run more than 5 minutes late (cluster stopped at 02:00) is skipped, not caught up |
| Why did a run fail? | `kubectl logs -f job/<name>` **while it runs** | `restartPolicy: OnFailure` + `backoffLimit: 2`: at `BackoffLimitExceeded` the controller deletes the failed Pod, and its logs go with it |
| Is the newest dump fresh and readable? | `find /backups -name 'booking-*.sql.gz' -mmin -1500`; `gzip -t <file>` | `Complete` only proves the script exited `0`, not that you can restore |

### Getting a copy off the cluster

On kind, "off-cluster" means your laptop. Both commands below put a copy where `teardown.sh` cannot reach it:

```bash
kubectl exec -n apollo-airlines-apps booking-db-0 -- pg_dump -U postgres -Fc -d booking > booking-$(date +%F).dump
kubectl cp apollo-airlines-apps/<pod-mounting-pg-backups>:/backups ./pg-backups
```

The first streams a fresh custom-format dump through the API server. The second copies the CronJob's `.sql.gz` files out of the claim (it needs a Pod that mounts `pg-backups`). Stage 9 (planned) replaces this with Velero and object storage.

### Which recovery fits which incident

| Incident | What survived | Recovery path |
|---|---|---|
| `booking-db-0` Pod deleted or crashed | PVC and files | Nothing to do: the StatefulSet reattaches the claim |
| Rows deleted or corrupted by a bad query | PVC, but it faithfully kept the bad change | Stop writers, drop and recreate the database, restore the newest dump, verify, restart writers. Loses everything since the dump |
| `pg-data-booking-db-0` PVC deleted | Dumps in `pg-backups`, if they exist | New PVC runs `init.sql` (empty tables); restore with `pg_restore --clean --if-exists`, or drop/recreate then `gunzip \| psql` |
| Namespace deleted, node directory lost, `teardown.sh` | Only what you copied off the cluster | Re-apply Stage 3, then restore from the laptop copy |

[Operate PostgreSQL, Redis and PVCs](../../operate/postgres-and-pvcs.md#restoring-in-place-after-accidental-row-deletion-pvc-intact) covers the second row end to end, with commands and expected output.

**The honest limit of Stage 3 backups:** Notice `pg-backups` lives in the **exact same `apollo-airlines-apps` namespace** and on a `kind` worker node using `local-path`! If someone runs `kubectl delete ns apollo-airlines-apps` or loses that worker node, **both the databases and the `pg-backups` PVC are wiped together.** True disaster recovery requires shipping backups off-cluster (covered in Stage 9's cloud design) and regularly rehearsing a real restore into a clean database.

**A scratch restore is not a disaster restore.** Replaying into `identity_restore_test` proves the dump is readable. Replacing a **lost** live database adds three things:

- Stop the writers.
- Drop and recreate the database. A new volume runs `init.sql`, so a plain replay fails at `relation "…" already exists`.
- Measure the rows written after the dump. Those rows are your real RPO.

The full procedure on `booking-db` is [Operate PostgreSQL, Redis and PVCs, Task 3](../../operate/postgres-and-pvcs.md#task-3-restore-a-lost-database-in-place).

*(You will trigger a manual `pg-backup` Job in the Postgres operations section, and run the `identity-db-0` data-survival proof in Step 5, of the [Stage 3 walkthrough](../../stage-3). `verify.sh` runs the same proof on `booking-db-0`.)*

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

Now complete the hands-on [Stage 3 walkthrough](../../stage-3) (authoring `learner-work/stage3/`, proving `booking-db-0` and `redis-0` persistence, testing `cordon` node-affinity, and running `pg-backup`). Then practise the day-two work in [Operate PostgreSQL, Redis and PVCs](../../operate/postgres-and-pvcs.md): health checks, an in-place restore, Redis repair and break-and-fix drills. After that, move to [Stage 4 · Flight Control](../../missions/flight-control).

---
title: "Recovery boundaries"
description: "Understand claim deletion, node loss, and bad writes, then inspect recovery by restoring a logical backup into a separate database."
---

# Recovery boundaries

*Stage 3 · Mission Data*

:::info[What you will learn]
- Separate four distinct operational guarantees: **persistence**, **availability**, **replication**, and **backup**.
- Define **RPO (Recovery Point Objective)** and **RTO (Recovery Time Objective)** in concrete Apollo Airlines terms.
- Predict the exact outcome of every deletion and failure event (Pod deletion, PVC deletion, namespace deletion, node reboot, worker destruction, and accidental `DROP TABLE`).
- Inspect Stage 3's **`pg-backup` CronJob** and **`pg-backups` PVC**, and identify why an in-cluster local-path backup PVC still shares the cluster's failure domain.
- Trigger a manual backup Job and rehearse a safe, non-destructive `pg_dump` restore into an isolated database.

**Prerequisites:** [Initialization and seeding](./initialization-and-seeding).
:::

## Why surviving Pod deletion is not disaster recovery

In Stage 3, deleting `booking-db-0` and querying the same booking ID afterward proves that **Pod replacement** preserves committed PostgreSQL rows. It is tempting to stop there and declare the database "protected."

That conclusion fails under real production incidents:
- An engineer accidentally runs `DELETE FROM bookings;` without a `WHERE` clause. PostgreSQL dutifully flushes the deletion to WAL on `pg-data-booking-db-0`. The PVC **persists the mistake**.
- A kind worker container (or a bare-metal node with local disks) suffers permanent disk failure. The PV metadata still exists in etcd, but the bytes on disk are gone.
- Someone runs `kubectl delete namespace apollo-airlines-apps` on the wrong context. Every PVC is deleted, and under `reclaimPolicy: Delete`, every backing volume is wiped.

[Initialization and seeding](./initialization-and-seeding) also showed a subtler trap: if a fresh volume is created, `docker-entrypoint.sh` recreates empty tables and seed Jobs repopulate demo users and flights. The app looks healthy, `/readyz` returns `200`, and every passenger booking is silently gone.

## Persistence, availability, replication, and backup as four failure domains

Never collapse storage durability into a single word. Production systems treat **persistence**, **availability**, **replication**, and **backup** as independent engineering layers:

| Guarantee | Mechanism | Survives | Does **not** survive |
|---|---|---|---|
| **Persistence** | Dedicated PV / PVC (`pg-data-booking-db-0`) | Container crash, Pod deletion, clean node reboot | PVC deletion (`Delete` reclaim), local node disk loss, accidental SQL `DROP`/`DELETE` |
| **Availability** | Multiple replicas, health probes, automated failover | Single Pod crash, rolling upgrade of one member | Storage corruption, logical data loss |
| **Replication** | Streaming WAL, synchronous/asynchronous replicas (Raft/Patroni/CNPG) | Worker node loss, Availability Zone outage | Accidental `DROP TABLE` (replicated to every standby within milliseconds!) |
| **Backup** | Point-in-time copy stored **outside** the primary failure domain | Accidental `DROP`/`DELETE`, storage corruption, total cluster destruction | Unrestorable dumps, backups taken on the same failed disk, data written *after* the last backup |

<ArchitectureCanvas
  title="Failure Domain Blast Radius: Cluster-Local PVCs vs. Off-Cluster Object Storage"
  subtitle="In-cluster PVC backups survive logical mistakes (accidental DROP TABLE), but only off-cluster immutable backups survive worker or cluster loss."
  flow={["booking-db-0 PVC", "CronJob pg-backup (02:00 UTC)", "pg-backups local-path PVC", "S3 / GCS Object Lock"]}
  zones={[
    {
      id: "fd-cluster",
      title: "Failure Domain A: Kubernetes Cluster / kind Node",
      subtitle: "Protected against Pod replacement & SQL errors — NOT node disk loss",
      tone: "warn",
      items: [
        {
          id: "fd-db",
          name: "booking-db-0 + PVC pg-data",
          badge: "Survives Pod deletion",
          sublabel: "Pinned to worker disk",
          tone: "workload",
          detail: "Survives Pod restarts and StatefulSet Pod recreation, but dies if that single worker host disk is wiped.",
          connectsTo: ["fd-cj"],
        },
        {
          id: "fd-cj",
          name: "CronJob: pg-backup",
          badge: "02:00 UTC daily",
          sublabel: "pg_dump -> .sql.gz",
          tone: "control",
          detail: "Streams a logical SQL snapshot every night independently of the live PostgreSQL data files.",
          connectsTo: ["fd-bpvc"],
        },
        {
          id: "fd-bpvc",
          name: "PVC: pg-backups (local-path)",
          badge: "Same cluster",
          sublabel: "Survives DROP TABLE only",
          tone: "warn",
          detail: "Recovers accidental table drops or bad migrations, but lives on a kind node so it is lost if the cluster is destroyed.",
          connectsTo: ["fd-s3"],
        },
      ],
    },
    {
      id: "fd-offcluster",
      title: "Failure Domain B: Off-Cluster Object Storage",
      subtitle: "Production target (Stage 9 / Velero)",
      tone: "data",
      items: [
        {
          id: "fd-s3",
          name: "S3 / GCS / Object Lock Bucket",
          badge: "Independent failure domain",
          sublabel: "Survives cluster destruction",
          tone: "data",
          detail: "Separate durability zone & IAM boundary — restores full database state even after total node, namespace, or cluster loss.",
        },
      ],
    },
  ]}
/>

### Measuring disaster recovery: RPO and RTO

- **Recovery Point Objective (RPO):** Maximum acceptable age of lost data. Stage 3's `pg-backup` CronJob runs nightly at `02:00 UTC` (`0 2 * * *`). If `bookings` is dropped at `23:30 UTC` and you restore from the nightly dump, you lose **21.5 hours** of bookings (worst-case RPO = 24 hours). Tightening RPO to seconds requires continuous WAL archiving (Point-in-Time Recovery / PITR).
- **Recovery Time Objective (RTO):** Maximum acceptable duration from incident detection until the service is restored and verified. A backup that takes 4 hours to restore misses a 30-minute RTO regardless of how fresh the dump is.

### Failure and deletion matrix in Stage 3

| Event in Apollo Stage 3 | Control-plane & storage behavior | Data survives? |
|---|---|---|
| `kubectl delete pod booking-db-0` | StatefulSet creates new `booking-db-0` (new UID); re-mounts `pg-data-booking-db-0` on same node | **Yes** |
| `kubectl scale sts booking-db --replicas=0` | `whenScaled: Retain` keeps `pg-data-booking-db-0` `Bound`; DB is offline | **Yes** |
| `kubectl delete sts booking-db` | `whenDeleted: Retain` keeps `pg-data-booking-db-0` `Bound`; re-apply rebinds | **Yes** |
| `kubectl delete pvc pg-data-booking-db-0` | `kubernetes.io/pvc-protection` waits until Pod exits; then `reclaimPolicy: Delete` wipes directory | **No** |
| `kubectl delete ns apollo-airlines-apps` | Deletes all Pods and PVCs (including `pg-backups`); `reclaimPolicy: Delete` wipes all directories | **No** |
| Temporary kind worker reboot | DB unavailable while node is down; local-path directory remains on restart | **Yes** |
| Permanent destruction of kind worker container | Local-path directory destroyed; PV in etcd cannot reconstruct bytes | **No** |
| Accidental `DROP TABLE bookings;` | Committed to WAL on `pg-data-booking-db-0` immediately | **No** (requires restore from prior backup) |

:::warning[Do not delete PVs directly as a cleanup shortcut]
Avoid running `kubectl delete pv <name>` on a `Bound` volume. The `kubernetes.io/pv-protection` finalizer blocks deletion while the PV is bound to a PVC, and bypassing controlled PVC/reclaim workflows risks leaving orphaned cloud disks or corrupting active mounts.
:::

## What pg-backup, Retain policies, and replication do NOT protect against

| Mechanism | What it protects against | What it does **NOT** protect against |
|---|---|---|
| **`pg-backup` CronJob + `pg-backups` PVC (`local-path`)** | Accidental `DROP TABLE` / `DELETE` within the last 24h (`02:00 UTC` schedule) while the namespace and node remain intact | Does **not** survive `kubectl delete ns apollo-airlines-apps` (`reclaimPolicy: Delete`), permanent worker node loss, or writes made *after* the last nightly dump |
| **`PV.spec.persistentVolumeReclaimPolicy: Retain`** | Automatic disk deletion when a PVC is removed | Does **not** create a separate point-in-time copy—it preserves the exact same single volume, including SQL deletions or filesystem corruption |
| **Streaming WAL replication (standbys)** | Single-Pod or single-node hardware outages via failover | Does **not** undo human SQL mistakes (`DROP TABLE` / `DELETE` without `WHERE` replicates to every standby in milliseconds) |
| **A green `pg-backup` CronJob (`Complete 1/1`)** | Unnoticed `pg_dump` crashes (`test -s` + `set -eu` catch empty dumps) | Does **not** guarantee the dump restores cleanly on a fresh database—only an actual restore drill proves recoverability |

## Reading Stage 3's pg-backup CronJob and verify.sh boundaries

Inspect the `CronJob` schema directly against the cluster API and preview a manual backup Job using `--dry-run=client -o yaml`:

```bash
kubectl explain cronjob.spec
kubectl explain cronjob.spec.concurrencyPolicy
kubectl explain cronjob.spec.startingDeadlineSeconds
kubectl create job --from=cronjob/pg-backup pg-backup-manual \
  -n apollo-airlines-apps --dry-run=client -o yaml
```

Stage 3 includes a real scheduled logical backup CronJob (`stages/stage3/k8s/jobs/pg-backup-cronjob.yaml`) backed by the `pg-backups` PVC:

```yaml
# Excerpt from stages/stage3/k8s/jobs/pg-backup-cronjob.yaml
apiVersion: batch/v1
kind: CronJob
metadata:
  name: pg-backup
  namespace: apollo-airlines-apps
spec:
  # Nightly at 02:00 UTC -> worst-case logical backup RPO is 24 hours
  schedule: "0 2 * * *"
  # Never overlap two backup runs against the same ReadWriteOnce PVC
  concurrencyPolicy: Forbid
  successfulJobsHistoryLimit: 3
  failedJobsHistoryLimit: 1
  startingDeadlineSeconds: 300
  jobTemplate:
    spec:
      backoffLimit: 2
      template:
        metadata:
          labels:
            app: pg-backup
        spec:
          serviceAccountName: pg-backup
          restartPolicy: OnFailure
          containers:
            - name: pg-backup
              image: postgres:15-alpine
              imagePullPolicy: IfNotPresent
              env:
                - name: PGPASSWORD
                  valueFrom:
                    secretKeyRef:
                      name: apollo-airlines-secrets
                      key: POSTGRES_PASSWORD
                - name: RETENTION_DAYS
                  value: "7"
                - name: KEEP_LAST
                  value: "5"
              command:
                - sh
                - -c
                - |
                  set -eu
                  ts="$(date -u +%Y%m%dT%H%M%SZ)"
                  for target in identity-db:identity flight-db:flight booking-db:booking; do
                    host="${target%%:*}"
                    db="${target#*:}"
                    tmpfile="/backups/${db}-${ts}.sql.tmp"
                    outfile="/backups/${db}-${ts}.sql.gz"
                    pg_isready -h "$host" -p 5432 -U postgres
                    # Atomic write: dump to .tmp, verify non-empty, gzip to .sql.gz
                    pg_dump -h "$host" -U postgres -d "$db" -f "$tmpfile"
                    test -s "$tmpfile"
                    gzip -c "$tmpfile" > "$outfile"
                    rm -f "$tmpfile"
                    test -s "$outfile"
                    echo "Backed up ${db} from ${host} -> ${outfile}"
                  done
                  find /backups -type f -name '*.sql.gz' -mtime +"${RETENTION_DAYS}" -delete
                  for db in identity flight booking; do
                    ls -1t "/backups/${db}-"*.sql.gz 2>/dev/null | awk -v keep="${KEEP_LAST}" 'NR > keep' | while IFS= read -r old; do
                      rm -f "$old"
                    done
                  done
                  ls -lh /backups
              volumeMounts:
                - name: backup-storage
                  mountPath: /backups
          volumes:
            - name: backup-storage
              persistentVolumeClaim:
                claimName: pg-backups
```

### What `stages/stage3/scripts/verify.sh` proves — and what it does NOT prove

- **Proven by `verify.sh` (69/69 checks + `verify-tls.sh`):** (1) A live passenger booking survives `kubectl delete pod booking-db-0`; (2) a Redis key survives `kubectl delete pod redis-0` via AOF; (3) `cronjob/pg-backup` can be manually triggered to produce non-empty `.sql.gz` dumps for `identity`, `flight`, and `booking` on `pg-backups`; (4) local-path PV `nodeAffinity` pins `identity-db-0` to its worker node; (5) trusted HTTPS routing and hostname rejection pass via `verify-tls.sh`.
- **Not proven by `verify.sh`:** Survival of worker node destruction, survival of namespace/cluster deletion (because `pg-backups` is an in-cluster local-path PVC in the same namespace), or automated off-cluster restore on fresh infrastructure. Those require off-cluster storage (e.g., S3 + Velero or CloudNativePG WAL archiving, introduced in Stage 9).

## Lab: run pg-backup manually and rehearse a non-destructive pg_dump restore

### 1. Inspect `pg-backup` and trigger a manual backup Job

Before triggering a backup, `pg-backups` may still be `Pending` (`WaitForFirstConsumer`). Create a one-off Job from the CronJob — the exact path verified in Step 11 of `verify.sh`:

```bash
kubectl create job --from=cronjob/pg-backup pg-backup-manual -n apollo-airlines-apps
kubectl wait --for=condition=Complete job/pg-backup-manual -n apollo-airlines-apps --timeout=120s
kubectl logs job/pg-backup-manual -n apollo-airlines-apps
kubectl get pvc pg-backups -n apollo-airlines-apps
```

Expected output:

```text
job.batch/pg-backup-manual created
job.batch/pg-backup-manual condition met
identity-db:5432 - accepting connections
Backed up identity from identity-db -> /backups/identity-20261024T121500Z.sql.gz
flight-db:5432 - accepting connections
Backed up flight from flight-db -> /backups/flight-20261024T121500Z.sql.gz
booking-db:5432 - accepting connections
Backed up booking from booking-db -> /backups/booking-20261024T121500Z.sql.gz
...
NAME         STATUS   VOLUME                                     CAPACITY   ACCESS MODES   STORAGECLASS   AGE
pg-backups   Bound    pvc-1a2b3c4d-5e6f-7a8b-9c0d-1e2f3a4b5c6d   1Gi        RWO            standard       15m
```

Clean up the manual Job object (its `.sql.gz` dumps remain on `pg-backups`):

```bash
kubectl delete job pg-backup-manual -n apollo-airlines-apps
```

### 2. Rehearse a non-destructive restore into an isolated database

A backup is only a hypothesis until you restore it. Export `identity` locally via `pg_dump` and restore it into a temporary `identity_restore_check` database without touching the live `identity` database:

```bash
(
  set -euo pipefail
  BACKUP_DIR=$(mktemp -d "${TMPDIR:-/tmp}/apollo-identity-backup.XXXXXX")
  trap 'rm -rf "$BACKUP_DIR"' EXIT
  printf 'Backup directory: %s\n' "$BACKUP_DIR"

  kubectl exec -n apollo-airlines-apps identity-db-0 -- \
    pg_dump -U postgres -d identity --no-owner --no-privileges \
    > "$BACKUP_DIR/identity.sql"
  test -s "$BACKUP_DIR/identity.sql"

  kubectl exec -n apollo-airlines-apps identity-db-0 -- \
    createdb -U postgres identity_restore_check
  kubectl exec -i -n apollo-airlines-apps identity-db-0 -- \
    psql -U postgres -d identity_restore_check -v ON_ERROR_STOP=1 \
    --single-transaction < "$BACKUP_DIR/identity.sql"

  kubectl exec -n apollo-airlines-apps identity-db-0 -- \
    psql -U postgres -d identity_restore_check \
    -c 'SELECT id, email, role FROM users ORDER BY email;'
)
```

Expected output:

```text
Backup directory: /tmp/apollo-identity-backup.a1b2c3
                  id                  |            email             |   role
--------------------------------------+------------------------------+-----------
 a1b2c3d4-e5f6-7890-abcd-ef1234567890 | admin@apolloairlines.com     | ADMIN
 b2c3d4e5-f6a7-8901-bcde-f12345678901 | passenger@apolloairlines.com | PASSENGER
(2 rows)
```

### 3. Clean up the temporary restore database

The subshell's `EXIT` trap (`rm -rf "$BACKUP_DIR"`) already removed the temporary host export directory. Drop the temporary `identity_restore_check` database in PostgreSQL:

```bash
kubectl exec -n apollo-airlines-apps identity-db-0 -- \
  dropdb -U postgres identity_restore_check
```

Remember what this rehearsal proves: the SQL dump is syntactically valid and restores cleanly on PostgreSQL 15. Because both databases share one Pod and one node, a full DR drill must restore onto **independent infrastructure** and verify the application against restored runtime records.

## Diagnosing backup overlaps and broken restores

| Symptom | Root cause | Diagnostic command | Fix |
|---|---|---|---|
| Backup CronJob fails with `Multi-Attach error` on `pg-backups` | Previous backup Job is still running on another node while a new Job scheduled | `kubectl get jobs -n apollo-airlines-apps` | Keep `concurrencyPolicy: Forbid` on `pg-backup` and inspect why the prior Job hung |
| `psql` restore reports `0` errors but tables are missing | Restore ran without `-v ON_ERROR_STOP=1` or `--single-transaction`, silently continuing past errors | `kubectl exec -n apollo-airlines-apps identity-db-0 -- psql -U postgres -d <db> -c '\dt'` | Always restore with `-v ON_ERROR_STOP=1 --single-transaction` so partial restores roll back atomically |
| `pg_dump` file is 0 bytes after a pipeline error | Shell redirected stdout (`> file.sql`) before `pg_dump` failed, clobbering an older good dump | `ls -lh` on backup directory | Write to a unique timestamped `.tmp` file, verify `test -s`, then atomically rename/compress (as `pg-backup-cronjob.yaml` does) |
| Data gone after `kubectl delete ns apollo-airlines-apps` despite `pg-backup` CronJob | `pg-backups` PVC lived in the same deleted namespace under `reclaimPolicy: Delete` | `kubectl get pv` (cluster-scoped; verify bound PVs disappeared with the namespace) | Ship backups off-cluster to immutable object storage (e.g., S3 with Object Lock) |

## Disaster-recovery misconceptions

- **“Setting `reclaimPolicy: Retain` on a PV is a backup.”** False. `Retain` only prevents automatic disk deletion after a PVC is removed. It keeps the exact same single copy — including corruption, ransomware, or accidental `DROP TABLE` — on the same failure domain.
- **“Streaming replication protects against accidental `DELETE` or `DROP TABLE`.”** False. Replication faithfully replays the `DROP TABLE` WAL record to every replica within milliseconds. Only a point-in-time backup or delayed replica protects against logical errors.
- **“A green `pg-backup` CronJob guarantees we can recover.”** False. Unverified backups frequently fail during restore due to version mismatches, missing extensions, truncated dumps, or broken permissions. Only a tested restore proves recoverability.

## Check your understanding

<details>
<summary>1. In Stage 3, `pg-backup` runs every night and writes `.sql.gz` dumps to the `pg-backups` PVC in `apollo-airlines-apps`. Which of these two disasters can `pg-backups` recover from: (a) an accidental `DELETE FROM bookings;` at 10:00 UTC, or (b) `kubectl delete namespace apollo-airlines-apps`?</summary>

It can recover from **(a)** (back to the `02:00 UTC` snapshot, losing up to 8 hours of bookings — an 8-hour actual data loss within the 24-hour RPO). It **cannot** recover from **(b)** because `pg-backups` lives in `apollo-airlines-apps` and is backed by kind's `standard` StorageClass (`reclaimPolicy: Delete`), so deleting the namespace wipes both the live databases and the backups.

</details>

<details>
<summary>2. Why does `pg-backup-cronjob.yaml` set `concurrencyPolicy: Forbid` and write to `$tmpfile` before creating `$outfile`?</summary>

`concurrencyPolicy: Forbid` prevents two concurrent backup Pods from fighting over the `ReadWriteOnce` `pg-backups` PVC if a backup runs long. Writing to `.sql.tmp`, checking `test -s`, and then compressing into `.sql.gz` prevents a failed or interrupted `pg_dump` from leaving a truncated `.sql.gz` file that looks like a valid backup.

</details>

<details>
<summary>3. If `booking-db` is migrated to AWS EKS with an EBS volume (`gp3`), does EBS eliminate the need for `pg_dump` or WAL backups?</summary>

No. EBS decouples the disk from a single EC2 worker node (surviving worker node replacement within the same Availability Zone), but it does not protect against accidental SQL deletions, database corruption, AZ-wide outages, or accidental PVC/volume deletion. Off-cluster backups and tested restores remain mandatory.

</details>

## Next

Follow the hands-on [Stage 3 walkthrough](../../stage-3) to run every command end-to-end on your cluster. Then continue to [Stage 4](../../stage-4) to harden probes, graceful shutdown (`SIGTERM` + `preStop`), resource QoS, scheduling, and `PodDisruptionBudget`s — operational resilience layers that complement, but never replace, backups.

## References

- [Kubernetes PersistentVolume Reclaiming and Protection](https://kubernetes.io/docs/concepts/storage/persistent-volumes/#reclaiming)
- [PostgreSQL 15 SQL Dump and Restore (`pg_dump`)](https://www.postgresql.org/docs/15/backup-dump.html)
- [PostgreSQL 15 `psql` Error Handling and Single-Transaction Restore](https://www.postgresql.org/docs/15/app-psql.html)

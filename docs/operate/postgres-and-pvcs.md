---
title: "Operate PostgreSQL, Redis and PVCs in Kubernetes"
description: "Task runbook for Apollo's Stage 3 data tier: inspect a database and its claim, take a backup, restore a lost database in place, debug a Pending or stuck PVC, scale a StatefulSet, resize a volume, and back up Redis."
---

# Operate PostgreSQL, Redis and PVCs

*Runbook · Stage 3 data tier (`identity-db`, `flight-db`, `booking-db`, `redis`)*

This page covers the operations the [Stage 3 walkthrough](../stage-3.md) only shows in passing: restoring a lost database from its backup, fixing a claim that will not bind, and changing the size or replica count of stateful storage. Each task uses the real Stage 3 object names.

**You will be able to:**

- Take an on-demand backup, copy dumps off the cluster, and restore a **lost** database (or accidentally deleted rows) in place, measuring what the backup did not contain.
- Diagnose a `Pending` or stuck `Terminating` PVC from its events, without risking live data.
- Scale a StatefulSet up and back down, clean up the claim it leaves behind, and apply safe StatefulSet or version changes.
- Explain why a `kind` volume cannot be resized in place, investigate `local-path` capacity and disk-full symptoms, and resize or migrate a volume.
- Check, copy, and repair Redis persistence (`AOF` and `dump.rdb`).

:::caution[Unverified]
The commands and expected output on this page were written against the Stage 3 and Stage 4 manifests at the pinned commit. They have not yet been run on a live cluster. Expected output is abbreviated, and exact wording can vary between Kubernetes and PostgreSQL versions.
:::

## Before you start

- **Cluster:** `kind-apollo11` running [Stage 3](../stage-3.md) (`bash stages/stage3/scripts/apply.sh`), with `verify.sh` passing.
- **Run commands from:** the `Apollo11` repo root.
- **Stage 4 note:** Stage 4 removes `CronJob/pg-backup`, `pvc/pg-backups` and the `pg-backup` ServiceAccount. On a Stage 4 cluster, put them back before Tasks 2–3:

  ```bash
  kubectl apply -f stages/stage3/k8s/config/serviceaccounts.yaml      # identical to Stage 4's file plus pg-backup
  kubectl apply -f stages/stage3/k8s/jobs/pg-backup-cronjob.yaml
  ```

Set a shell variable used throughout:

```bash
NS=apollo-airlines-apps
```

## Task 1: Inspect a database, its claim and its node

```bash
kubectl get pods -n $NS -l tier=data -o wide              # which node each database runs on
kubectl get pvc -n $NS
kubectl exec -n $NS booking-db-0 -- psql -U postgres -d booking -c '\dt'
kubectl exec -n $NS booking-db-0 -- psql -U postgres -d booking -tAc 'SELECT count(*) FROM bookings;'
kubectl exec -n $NS booking-db-0 -- psql -U postgres -c 'SELECT datname, pg_size_pretty(pg_database_size(datname)) FROM pg_database;'
kubectl exec -n $NS booking-db-0 -- df -h /var/lib/postgresql/data
```

Expected:

```text
NAME                   STATUS   VOLUME     CAPACITY   ACCESS MODES   STORAGECLASS
pg-data-booking-db-0   Bound    pvc-...    1Gi        RWO            standard
...
 Schema |   Name   | Type  |  Owner
--------+----------+-------+----------
 public | bookings | table | postgres
```

- `kubectl exec … psql -U postgres` uses the local Unix socket, which the image trusts without a password. Connections over TCP (`-h booking-db`) need `PGPASSWORD` from `Secret/apollo-airlines-secrets` (`kubectl get secret apollo-airlines-secrets -n $NS -o jsonpath='{.data.POSTGRES_PASSWORD}' | base64 -d`).
- `df -h` shows the **node's** filesystem size, not `1Gi`. local-path does not enforce the requested capacity (see Task 7).

### Daily Postgres health queries and session control

Test the same network path the application uses (TCP through the ClusterIP Service, or from a throwaway client Pod) and check server health:

```bash
kubectl exec -n $NS booking-db-0 -- sh -c 'PGPASSWORD=postgres psql -h booking-db -U postgres -d booking -c "SELECT 1"'
kubectl run psql-client -n $NS --rm -it --restart=Never --image=postgres:15-alpine \
  --env PGPASSWORD=postgres -- psql -h booking-db -U postgres -d booking
```

Run these diagnostic queries with `kubectl exec -n $NS booking-db-0 -- psql -U postgres -d booking -tAc '<query>'` (or `pg_isready` directly):

| Question | Command / query | Healthy answer |
|---|---|---|
| Accepting connections? | `pg_isready -U postgres` | `/var/run/postgresql:5432 - accepting connections`, exit `0` (`1` = starting/stopping, `2` = no response) |
| Primary or standby? | `SELECT pg_is_in_recovery();` | `f` (Stage 3 has no replicas; `t` means standby or recovery in progress) |
| Biggest tables | `SELECT relname, pg_size_pretty(pg_total_relation_size(relid)) FROM pg_statio_user_tables ORDER BY pg_total_relation_size(relid) DESC LIMIT 5;` | `bookings`, `flights` or `users` near the top |
| Connections used vs limit | `SELECT count(*), current_setting('max_connections') FROM pg_stat_activity;` | Well below `100` |
| Long-running queries | `SELECT pid, now()-query_start AS age, state, left(query,60) FROM pg_stat_activity WHERE state <> 'idle' ORDER BY age DESC;` | Only your own query |
| Blocked sessions | `SELECT pid, pg_blocking_pids(pid), left(query,60) FROM pg_stat_activity WHERE cardinality(pg_blocking_pids(pid)) > 0;` | No rows |
| Server log errors | `kubectl logs -n $NS booking-db-0 \| grep -E 'FATAL\|PANIC\|ERROR' \| tail` | Empty, or only auth errors you caused |

- **Ending a stuck session:** `SELECT pg_cancel_backend(<pid>);` cancels the active query; `SELECT pg_terminate_backend(<pid>);` drops the connection. Try cancel first. The app reconnects, but its in-flight transaction rolls back.
- **Ready is not "schema present":** the readiness probe runs only `pg_isready`. After any volume change, confirm the tables exist with `\dt` and a row count ([Initialization and seeding](../learn/storage/initialization-and-seeding.md)).

## Task 2: Take a backup now

`CronJob/pg-backup` runs at `02:00` UTC. Before any risky operation, start a run by hand:

```bash
kubectl create job --from=cronjob/pg-backup pg-backup-now -n $NS
kubectl wait --for=condition=Complete job/pg-backup-now -n $NS --timeout=120s
kubectl logs job/pg-backup-now -n $NS | tail -n 6
kubectl delete job pg-backup-now -n $NS
```

Expected (timestamps differ):

```text
Backed up booking from booking-db -> /backups/booking-20261207T101500Z.sql.gz
-rw-r--r--    1 root     root         1.2K ... booking-20261207T101500Z.sql.gz
-rw-r--r--    1 root     root         9.8K ... flight-20261207T101500Z.sql.gz
-rw-r--r--    1 root     root         1.5K ... identity-20261207T101500Z.sql.gz
```

| If it fails | Likely cause | First command |
|---|---|---|
| Job Pod `Pending` | `pg-backups` is bound to a node that is cordoned or gone (local-path) | `kubectl describe pod -n $NS -l job-name=pg-backup-now` |
| `pg_isready` loops, then `BackoffLimitExceeded` | A database Pod is not Ready | `kubectl get pods -n $NS -l tier=data` |
| `error: cronjobs.batch "pg-backup" not found` | Stage 4 cluster | Apply the files listed in [Before you start](#before-you-start) |

### CronJob day-to-day controls and off-cluster copies

[`pg-backup-cronjob.yaml`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage3/k8s/jobs/pg-backup-cronjob.yaml) sets `schedule: "0 2 * * *"`, `concurrencyPolicy: Forbid`, `startingDeadlineSeconds: 300`, `backoffLimit: 2` and `restartPolicy: OnFailure`.

- **Clock and schedule state:** `kubectl get cronjob pg-backup -n $NS` shows `TIMEZONE <none>` (UTC on `kind`; set `spec.timeZone` to an IANA name to pin it). Manual `kubectl create job --from` runs do not update `LAST SCHEDULE`. With `Forbid`, an `ACTIVE` run skips the next scheduled tick; with `startingDeadlineSeconds: 300`, a schedule missed by more than 5 minutes (cluster stopped at `02:00`) is skipped rather than run late.
- **Pause and resume during maintenance:**

  ```bash
  kubectl patch cronjob pg-backup -n $NS -p '{"spec":{"suspend":true}}'
  kubectl patch cronjob pg-backup -n $NS -p '{"spec":{"suspend":false}}'
  ```

:::warning[A failed backup can leave no logs]
With `restartPolicy: OnFailure` and `backoffLimit: 2`, a failing `pg_dump` restarts inside the same Pod. Once the Job hits `BackoffLimitExceeded`, the job controller **deletes that Pod**, taking its logs with it. Follow manual runs live (`until kubectl logs -f job/"$JOB" -n $NS 2>/dev/null; do sleep 1; done`) or inspect `kubectl logs <pod> -n $NS --previous` while the Job is still retrying.
:::

**Take a copy off the cluster** (your laptop is the only copy that survives `teardown.sh`, namespace deletion or losing the node directory):

```bash
mkdir -p ~/apollo-backups && cd ~/apollo-backups

# Option A: stream a custom-format dump straight to your laptop (do NOT pass -t; a TTY mangles binary output)
kubectl exec -n $NS booking-db-0 -- pg_dump -U postgres -Fc -d booking > booking-$(date +%F).dump

# Restore an -Fc dump into a fresh Stage 3 cluster (--clean --if-exists drops empty init.sql tables first):
kubectl exec -i -n $NS booking-db-0 -- pg_restore -U postgres -d booking --clean --if-exists --no-owner < booking-$(date +%F).dump
```

Or mount `pg-backups` read-only in a helper Pod (`backup-reader`) to verify dumps and copy them out (`Option B`). Because `pg-backups` is `ReadWriteOnce`, `local-path` schedules `backup-reader` on the same node as the backup Job:

```bash
kubectl apply -f - <<'YAML'
apiVersion: v1
kind: Pod
metadata: {name: backup-reader, namespace: apollo-airlines-apps}
spec:
  restartPolicy: Never
  containers:
    - name: psql
      image: postgres:15-alpine
      imagePullPolicy: IfNotPresent
      command: ["sleep", "3600"]
      env:
        - name: PGPASSWORD
          valueFrom: {secretKeyRef: {name: apollo-airlines-secrets, key: POSTGRES_PASSWORD}}
      volumeMounts: [{name: backups, mountPath: /backups, readOnly: true}]
  volumes:
    - name: backups
      persistentVolumeClaim: {claimName: pg-backups}
YAML
kubectl wait --for=condition=Ready pod/backup-reader -n $NS --timeout=60s
kubectl exec -n $NS backup-reader -- sh -c 'f=$(ls -1t /backups/booking-*.sql.gz | head -1); ls -l "$f"; gzip -t "$f" && echo "gzip OK"'
kubectl exec -n $NS backup-reader -- sh -c 'find /backups -name "booking-*.sql.gz" -mmin -1500 | sort | tail -1'   # empty = no dump in last 25 h
kubectl cp $NS/backup-reader:/backups ./pg-backups
```

Delete the helper Pod when finished (`kubectl delete pod backup-reader -n $NS`).

## Task 3: Restore a lost database in place

This task destroys `booking-db`'s volume and restores it from the dump on `pvc/pg-backups`. It also measures the **recovery point**: a row written after the backup is lost.

**Why a plain re-run of the dump fails.** A new, empty claim makes the Postgres entrypoint run `init.sql` again, which creates the `bookings` table ([`booking-db-init-script.yaml`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage3/k8s/apps/booking-db/booking-db-init-script.yaml)). The backup Job runs `pg_dump` without `--clean`, so its dump contains `CREATE TABLE public.bookings`. Replaying it into the freshly initialised database stops at `relation "bookings" already exists`, because `ON_ERROR_STOP=1` is set. The fix is to drop and recreate the database before replaying.

### 3a. Write a marker, back up, then write a second marker

```bash
Q() { kubectl exec -n $NS booking-db-0 -- psql -U postgres -d booking -v ON_ERROR_STOP=1 -tAc "$1"; }
Q "INSERT INTO bookings (booking_reference, user_id, flight_id, status)
   VALUES ('DRILL-BEFORE', 'b2c3d4e5-f6a7-8901-bcde-f12345678901', gen_random_uuid(), 'CONFIRMED');"
kubectl create job --from=cronjob/pg-backup pg-backup-drill -n $NS
kubectl wait --for=condition=Complete job/pg-backup-drill -n $NS --timeout=120s
Q "INSERT INTO bookings (booking_reference, user_id, flight_id, status)
   VALUES ('DRILL-AFTER', 'b2c3d4e5-f6a7-8901-bcde-f12345678901', gen_random_uuid(), 'CONFIRMED');"
Q "SELECT booking_reference FROM bookings WHERE booking_reference LIKE 'DRILL-%' ORDER BY 1;"
```

Expected: `DRILL-AFTER` and `DRILL-BEFORE`.

### 3b. Lose the volume

Stop the writers first, so nothing writes to the half-restored database:

```bash
kubectl scale deploy/booking -n $NS --replicas=0
kubectl scale sts/booking-db -n $NS --replicas=0
kubectl wait --for=delete pod/booking-db-0 -n $NS --timeout=90s
kubectl delete pvc pg-data-booking-db-0 -n $NS --wait=true
kubectl scale sts/booking-db -n $NS --replicas=1
kubectl wait --for=create pod/booking-db-0 -n $NS --timeout=90s
kubectl wait --for=condition=Ready pod/booking-db-0 -n $NS --timeout=120s
Q "SELECT count(*) FROM bookings;"
```

Expected: `0`. The tables exist (from `init.sql`) but every row is gone. `kubectl get pvc pg-data-booking-db-0 -n $NS` shows a **new** volume name.

### 3c. Restore from the newest dump

```bash
kubectl apply -f - <<'YAML'
apiVersion: v1
kind: Pod
metadata:
  name: pg-restore-booking
  namespace: apollo-airlines-apps
spec:
  restartPolicy: Never
  containers:
    - name: psql
      image: postgres:15-alpine
      imagePullPolicy: IfNotPresent
      env:
        - name: PGPASSWORD
          valueFrom:
            secretKeyRef: {name: apollo-airlines-secrets, key: POSTGRES_PASSWORD}
        - {name: PGHOST, value: booking-db}
        - {name: PGUSER, value: postgres}
      command:
        - sh
        - -c
        - |
          set -eu
          DUMP=$(ls -1t /backups/booking-*.sql.gz | head -n 1)
          echo "Using $DUMP"
          if gunzip -c "$DUMP" | psql -d booking -v ON_ERROR_STOP=1 >/dev/null; then
            echo "Unexpected: naive replay succeeded"
          else
            echo "Naive replay failed (tables pre-created by init.sql), recreating database"
          fi
          psql -d postgres -v ON_ERROR_STOP=1 -c 'DROP DATABASE booking WITH (FORCE);'
          psql -d postgres -v ON_ERROR_STOP=1 -c 'CREATE DATABASE booking;'
          gunzip -c "$DUMP" | psql -d booking -v ON_ERROR_STOP=1 >/dev/null
          echo "Restored markers: $(psql -d booking -tAc "SELECT string_agg(booking_reference, ',') FROM bookings WHERE booking_reference LIKE 'DRILL-%';")"
      volumeMounts:
        - {name: backups, mountPath: /backups, readOnly: true}
  volumes:
    - name: backups
      persistentVolumeClaim: {claimName: pg-backups}
YAML
kubectl wait --for=jsonpath='{.status.phase}'=Succeeded pod/pg-restore-booking -n $NS --timeout=120s
kubectl logs -n $NS pg-restore-booking
```

Expected:

```text
Using /backups/booking-20261207T101800Z.sql.gz
psql:<stdin>:NN: ERROR:  relation "bookings" already exists
Naive replay failed (tables pre-created by init.sql), recreating database
DROP DATABASE
CREATE DATABASE
Restored markers: DRILL-BEFORE
```

### 3d. Bring the app back and measure the loss

```bash
kubectl scale deploy/booking -n $NS --replicas=2
kubectl rollout status deploy/booking -n $NS --timeout=120s
Q "SELECT booking_reference FROM bookings WHERE booking_reference LIKE 'DRILL-%' ORDER BY 1;"
```

Expected: only `DRILL-BEFORE`. `DRILL-AFTER` was written after the dump, so it is gone.

- **RPO (recovery point objective):** how much data a restore loses. Here it is everything written since the last dump; with the daily CronJob, up to 24 hours.
- **RTO (recovery time objective):** how long recovery takes. Time steps 3b–3d to measure yours.

Clean up:

```bash
Q "DELETE FROM bookings WHERE booking_reference LIKE 'DRILL-%';"
kubectl delete pod pg-restore-booking -n $NS
kubectl delete job pg-backup-drill -n $NS
```

| If it fails | Likely cause | First command |
|---|---|---|
| `pg-restore-booking` stays `Pending` | `pg-backups` is pinned to a node the Pod cannot use, or a backup Job Pod still mounts the RWO claim on another node | `kubectl describe pod pg-restore-booking -n $NS` |
| `DROP DATABASE` fails: `database "booking" is being accessed by other users` | PostgreSQL older than 13 (no `WITH (FORCE)`), or a writer reconnected | `kubectl get pods -n $NS -l app=booking`; scale the writer to 0 |
| `ls: /backups/booking-*.sql.gz: No such file or directory` | No backup ever ran, or retention pruned it | Repeat Task 2 *before* destroying data |
| `booking` Pods stay `Init:0/1` after scale-up | `wait-for-booking-db` cannot reach `booking-db` | `kubectl logs -n $NS <pod> -c wait-for-booking-db` |

**Making the dump restore-ready.** Adding `--clean --if-exists` to the `pg_dump` line in `pg-backup-cronjob.yaml` makes every dump start with `DROP … IF EXISTS`, so it can be replayed into a database that `init.sql` has already filled. The [CloudNativePG mission](../labs/cloudnativepg.md) does this (`pg_dump --clean --if-exists --no-owner`). Dropping and recreating the database, as above, works with the dumps Stage 3 already produces.

### Restoring in place after accidental row deletion (PVC intact)

If someone ran `DELETE FROM bookings;` against the live database, the PVC is fine and `PGDATA` is **not** empty, so `init.sql` does not rerun on restart and persistence faithfully kept the delete. You still stop writers first (so pooled connections do not race `DROP` or write into a half-restored DB, since `wait-for-booking-db` only runs at Pod start), drop and recreate the database, and replay from the `backup-reader` Pod:

```bash
kubectl scale deploy/booking -n $NS --replicas=0
kubectl exec -n $NS booking-db-0 -- psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
  -c 'DROP DATABASE booking WITH (FORCE);' -c 'CREATE DATABASE booking;'
kubectl exec -n $NS backup-reader -- sh -c '
  set -eu
  DUMP=$(ls -1t /backups/booking-*.sql.gz | head -n 1); echo "Restoring $DUMP"
  gunzip -c "$DUMP" | psql -h booking-db -U postgres -d booking -v ON_ERROR_STOP=1 -q'
kubectl exec -n $NS booking-db-0 -- psql -U postgres -d booking -tAc 'SELECT count(*) FROM bookings;'
kubectl scale deploy/booking -n $NS --replicas=2
kubectl rollout status deploy/booking -n $NS
```

## Task 4: Debug a Pending PVC

A `Pending` claim is normal until its first Pod is scheduled (`WaitForFirstConsumer`). This drill creates a claim that can **never** bind, on a throw-away name, so no Apollo data is at risk.

```bash
kubectl apply -f - <<'YAML'
apiVersion: v1
kind: PersistentVolumeClaim
metadata: {name: drill-claim, namespace: apollo-airlines-apps}
spec:
  storageClassName: fast-ebs            # no such class on kind
  accessModes: ["ReadWriteOnce"]
  resources: {requests: {storage: 100Mi}}
---
apiVersion: v1
kind: Pod
metadata: {name: drill-claim-user, namespace: apollo-airlines-apps}
spec:
  containers:
    - {name: sh, image: busybox:1.36, command: ["sleep", "3600"],
       volumeMounts: [{name: d, mountPath: /d}]}
  volumes: [{name: d, persistentVolumeClaim: {claimName: drill-claim}}]
YAML
sleep 10
kubectl get pvc drill-claim -n $NS
kubectl describe pvc drill-claim -n $NS | sed -n '/Events/,$p'
kubectl describe pod drill-claim-user -n $NS | sed -n '/Events/,$p'
```

Expected:

```text
NAME          STATUS    VOLUME   CAPACITY   ACCESS MODES   STORAGECLASS
drill-claim   Pending                                      fast-ebs
  Warning  ProvisioningFailed  ...  storageclass.storage.k8s.io "fast-ebs" not found
  Warning  FailedScheduling    ...  0/3 nodes are available: pod has unbound immediate PersistentVolumeClaims. ...
```

Read the evidence in this order:

1. **PVC events** name the cause (class missing, provisioner error).
2. **Pod events** only say the Pod waits for the claim. Don't read container logs: no container exists yet.
3. **The class and provisioner:**

   ```bash
   kubectl get sc
   kubectl -n local-path-storage logs -l app=local-path-provisioner --tail=20
   ```

`storageClassName` is immutable on a PVC. To fix the drill, delete and recreate it. On a real claim that holds data, never delete it to "fix" binding; correct the class instead.

```bash
kubectl delete pod drill-claim-user -n $NS
kubectl delete pvc drill-claim -n $NS
```

| You see in PVC events | Meaning | Fix |
|---|---|---|
| `waiting for first consumer to be created before binding` | Normal under `WaitForFirstConsumer` | Start a Pod that uses it |
| `storageclass … not found` | Typo or missing class | Recreate the claim with an existing class, or omit `storageClassName` |
| `ProvisioningFailed` from `rancher.io/local-path` | Provisioner Pod failing, or node path not writable | Provisioner logs above |
| Pod event `volume node affinity conflict` | The bound PV lives on a cordoned or missing node | `kubectl get pv <pv> -o jsonpath='{.spec.nodeAffinity}'`; `kubectl uncordon` (see [Stage 3 Step 7](../stage-3.md#step-7-see-that-the-volume-also-pins-the-pod-to-a-node)) |

## Task 5: Delete a PVC safely (and read a stuck `Terminating`)

```bash
kubectl apply -f - <<'YAML'
apiVersion: v1
kind: PersistentVolumeClaim
metadata: {name: drill-held, namespace: apollo-airlines-apps}
spec:
  accessModes: ["ReadWriteOnce"]
  resources: {requests: {storage: 100Mi}}
---
apiVersion: v1
kind: Pod
metadata: {name: drill-holder, namespace: apollo-airlines-apps}
spec:
  containers:
    - {name: sh, image: busybox:1.36, command: ["sleep", "3600"],
       volumeMounts: [{name: d, mountPath: /d}]}
  volumes: [{name: d, persistentVolumeClaim: {claimName: drill-held}}]
YAML
kubectl wait --for=condition=Ready pod/drill-holder -n $NS --timeout=60s
kubectl delete pvc drill-held -n $NS --wait=false
kubectl get pvc drill-held -n $NS
kubectl get pvc drill-held -n $NS -o jsonpath='{.metadata.finalizers}{"\n"}'
kubectl delete pod drill-holder -n $NS
kubectl wait --for=delete pvc/drill-held -n $NS --timeout=60s
```

Expected: `STATUS Terminating`, finalizers `["kubernetes.io/pvc-protection"]`, then the claim disappears once the Pod is gone.

- **The safe order** for a database claim: take a backup (Task 2), scale the StatefulSet to `0`, wait for the Pod to be deleted, then delete the claim.
- **A claim marked for deletion cannot be "undeleted".** Once `deletionTimestamp` is set, the claim is lost as soon as the last Pod releases it. If that was a mistake, take a backup **now**, while the Pod still serves.
- **Never remove the `pvc-protection` finalizer** while a Pod is still writing to the claim.

## Task 6: Scale a StatefulSet up and back down

A StatefulSet adds a member with its **own empty claim**; it does not copy data. This uses `redis`, because the gap is easy to see and a short outage is harmless.

```bash
kubectl exec -n $NS redis-0 -- redis-cli SET lab:scale from-redis-0
kubectl scale sts/redis -n $NS --replicas=2
kubectl wait --for=condition=Ready pod/redis-1 -n $NS --timeout=90s
kubectl get pvc -n $NS | grep redis-data
kubectl exec -n $NS deploy/identity -- getent hosts redis-headless
kubectl exec -n $NS redis-1 -- redis-cli GET lab:scale
```

Expected:

```text
redis-data-redis-0   Bound   ...   1Gi   RWO   standard
redis-data-redis-1   Bound   ...   1Gi   RWO   standard
10.244.1.12     redis-headless.apollo-airlines-apps.svc.cluster.local
10.244.2.9      redis-headless.apollo-airlines-apps.svc.cluster.local

```

`GET` on `redis-1` prints an empty line (`nil`): it is a separate, empty Redis. While two members exist, the `redis` ClusterIP Service balances clients across **two unrelated datastores**. That is why Apollo's data tier stays at `replicas: 1` until an operator manages replication.

Scale back and clean up:

```bash
kubectl scale sts/redis -n $NS --replicas=1
kubectl wait --for=delete pod/redis-1 -n $NS --timeout=90s
kubectl get pvc redis-data-redis-1 -n $NS            # still Bound: scale-down keeps claims
kubectl delete pvc redis-data-redis-1 -n $NS
kubectl exec -n $NS redis-0 -- redis-cli DEL lab:scale
```

- **Scale-down order:** the highest ordinal goes first (`redis-1`), and `redis-0` is untouched.
- **Leftover claims:** the default `persistentVolumeClaimRetentionPolicy` is `whenScaled: Retain`, so `redis-data-redis-1` stays. A later scale-up would reattach that old data. Setting `whenScaled: Delete` on the StatefulSet removes it automatically.

### Safe StatefulSet updates and major version upgrades

| Change | How | Data risk |
|---|---|---|
| Template change (env, probes, resources, minor image tag `15.x`) | `kubectl diff -f <file>`, `kubectl apply -f <file>`, `kubectl rollout status sts/<db>` | Pod restart only (short outage at `replicas: 1`) |
| Roll back a template change | Re-apply the previous file from Git (`kubectl rollout undo sts/<db>` uses `ControllerRevision`s, but does not update `last-applied-configuration`) | None |
| Hold a rollout back | `spec.updateStrategy.rollingUpdate.partition: N` updates only ordinals `>= N` | None |
| `volumeClaimTemplates` (size, class, access mode) | Immutable: `kubectl delete sts <db> --cascade=orphan`, then apply the new file | None to existing PVCs, but existing PVCs are **not** resized |
| Major Postgres version (`15` → `16`) | **Not an image bump.** A 16 server refuses a 15 data directory (`database files are incompatible with server`). Dump with 15, start a fresh volume on 16, restore | Total if you bump the image on the live volume and then delete the PVC to "fix" the crash |

```bash
kubectl diff -f stages/stage3/k8s/apps/booking-db/booking-db-sts.yaml
kubectl rollout history sts/booking-db -n $NS
kubectl get controllerrevisions -n $NS -l app=booking-db
```

`partitioned roll out complete` in `kubectl rollout status sts/<db>` appears even without a partition; it is the StatefulSet phrasing for "rollout done".

## Task 7: Resize a volume

**On kind it is refused.** The `standard` class has `ALLOWVOLUMEEXPANSION false`:

```bash
kubectl get sc standard -o jsonpath='{.allowVolumeExpansion}{"\n"}'   # empty or false
kubectl patch pvc pg-data-booking-db-0 -n $NS \
  -p '{"spec":{"resources":{"requests":{"storage":"2Gi"}}}}'
```

Expected:

```text
Error from server (Forbidden): persistentvolumeclaims "pg-data-booking-db-0" is forbidden: only dynamically provisioned pvc can be resized and the storageclass that provisions the pvc must support resize
```

There are two resize paths, depending on the storage class:

| Situation | Procedure |
|---|---|
| **CSI class with `allowVolumeExpansion: true`** (EBS `gp3`, Persistent Disk) | 1. Patch each PVC's `spec.resources.requests.storage`. 2. Watch `kubectl get pvc … -o jsonpath='{.status.conditions}'`; some drivers report `FileSystemResizePending` until the Pod restarts. 3. The StatefulSet's `volumeClaimTemplates` cannot be edited, so run `kubectl delete sts <name> --cascade=orphan`, update the template size, and re-apply. Running Pods and existing PVCs are adopted unchanged; new ordinals get the new size. |
| **No expansion (kind local-path)** | Migrate, with downtime: 1. Task 2 (backup). 2. Scale the writers to 0. 3. `kubectl delete sts booking-db -n $NS --cascade=orphan`. 4. Delete Pod `booking-db-0`, then claim `pg-data-booking-db-0`. 5. Re-apply `booking-db-sts.yaml` with the new `storage:` value in `volumeClaimTemplates`. 6. Task 3c (restore). 7. Scale the writers back. |

- **Shrinking** a PVC is never supported. Migrate to a smaller claim with dump and restore.
- **On kind, the size is a label.** `local-path` creates a plain directory on the node and does not enforce `1Gi`, so a full database grows until it fills the node's filesystem.

### Capacity on `local-path` and disk-full symptoms

Inside a Pod on `local-path`, `df -h` reports the **node** disk, and `Mounted on` often names another bind mount from the same host device:

```bash
kubectl exec -n $NS booking-db-0 -- df -h /var/lib/postgresql/data
```

```text
Filesystem                Size      Used Available Use% Mounted on
/dev/nvme0n1p2          238.2G    183.6G     52.4G  78% /etc/hosts
```

The kubelet's volume stats (`kubectl get --raw /api/v1/nodes/<node>/proxy/stats/summary`) also list no PVC usage for `local-path` volumes. Measure application usage directly instead (on cloud block volumes like EBS, `df` inside the Pod shows the real claim size and kubelet reports `kubelet_volume_stats_used_bytes`):

| What | Command |
|---|---|
| Postgres database size | `kubectl exec -n $NS booking-db-0 -- psql -U postgres -tAc "SELECT pg_size_pretty(pg_database_size('booking'));"` |
| Postgres data directory on disk (includes WAL) | `kubectl exec -n $NS booking-db-0 -- du -sh /var/lib/postgresql/data/pgdata` |
| Redis AOF and RDB | `kubectl exec -n $NS redis-0 -- du -sh /data` |
| Backups | `kubectl exec -n $NS backup-reader -- du -sh /backups` |

**When a volume (or node disk) fills:**

| Workload | Symptom |
|---|---|
| Postgres | `ERROR: could not extend file "base/…": No space left on device`. If WAL cannot be written: `PANIC: could not write to file "pg_wal/…"`, and the server restarts in a loop |
| Redis | `INFO persistence` shows `aof_last_write_status:err`, writes fail with `MISCONF`, and `notification` cannot enqueue |
| `pg-backup` | `gzip: write error: No space left on device` in the Job; `test -s` fails the run |

## Task 8: Check and copy Redis persistence

In Stage 3, Redis holds `notifications:queue` (pushed via `LPUSH` by `notification`, [`code/notification/main.go`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage3/code/notification/main.go)), and later stages add `search:*` cache keys—so `FLUSHALL` is never a safe "reset the cache" command.

```bash
kubectl exec -n $NS redis-0 -- redis-cli PING
kubectl exec -n $NS redis-0 -- redis-cli INFO persistence | \
  grep -E 'aof_enabled|aof_last_write_status|aof_last_bgrewrite_status|aof_rewrite_in_progress|rdb_last_bgsave_status|rdb_last_save_time'
kubectl exec -n $NS redis-0 -- redis-cli DBSIZE
kubectl exec -n $NS redis-0 -- redis-cli LLEN notifications:queue
kubectl exec -n $NS redis-0 -- redis-cli LRANGE notifications:queue 0 2
kubectl exec -n $NS redis-0 -- redis-cli SCAN 0 MATCH 'search:*' COUNT 50   # use SCAN, never KEYS * (blocks single-threaded server)
kubectl exec -n $NS redis-0 -- redis-cli BGSAVE
sleep 2
kubectl exec -n $NS redis-0 -- ls -la /data /data/appendonlydir
kubectl cp $NS/redis-0:/data/dump.rdb ./redis-dump.rdb
```

Expected: `PONG`, `aof_enabled:1` (confirms `--appendonly yes`, same as `CONFIG GET appendonly`), `aof_last_write_status:ok`, `aof_last_bgrewrite_status:ok`, `rdb_last_bgsave_status:ok`, a fresh `dump.rdb`, and the `appendonly.aof.*` files.

- **Compacting the AOF:** `redis-cli BGREWRITEAOF` rewrites `/data/appendonlydir` in the background into a new `appendonly.aof.N.base.rdb` plus an empty `.incr.aof`.
- **`aof_last_write_status:err`** means Redis cannot append (usually disk full); writes fail with `MISCONF` and `notification` cannot enqueue.
- **On boot with AOF on, Redis loads the AOF, not `dump.rdb`.** To restore from a copied RDB, start Redis with `--appendonly no` (or remove `appendonlydir`) so the RDB is used, then re-enable AOF.
- `kubectl cp` needs `tar` in the container; `redis:7-alpine` has it.

### Repair a corrupt Redis AOF

Redis replays `/data/appendonlydir/*` at startup. Two failure modes behave differently:

- **Truncated tail** (crash mid-write): Redis logs `Truncating the AOF … loaded anyway because aof-load-truncated is enabled`, drops the last partial command, and starts.
- **Corruption in the middle:** Redis refuses to start (`Error` / `CrashLoopBackOff`) with `Bad file format reading the append only file appendonly.aof.2.incr.aof: make a backup of your AOF file, then use ./redis-check-aof --fix <filename.manifest>`.

Repair offline so two processes never touch the same AOF (`ReadWriteOnce` would let a helper Pod schedule onto the same node while `redis-0` runs, which risks further corruption):

```bash
kubectl scale sts/redis -n $NS --replicas=0
kubectl wait --for=delete pod/redis-0 -n $NS --timeout=60s
kubectl apply -f - <<'YAML'
apiVersion: v1
kind: Pod
metadata: {name: redis-aof-repair, namespace: apollo-airlines-apps}
spec:
  restartPolicy: Never
  containers:
    - name: repair
      image: redis:7-alpine
      command: ["sleep", "3600"]
      volumeMounts: [{name: data, mountPath: /data}]
  volumes:
    - name: data
      persistentVolumeClaim: {claimName: redis-data-redis-0}
YAML
kubectl wait --for=condition=Ready pod/redis-aof-repair -n $NS --timeout=60s
kubectl exec -n $NS redis-aof-repair -- cp -a /data/appendonlydir /data/appendonlydir.bak
kubectl exec -n $NS redis-aof-repair -- sh -c 'cd /data/appendonlydir && echo y | redis-check-aof --fix appendonly.aof.manifest'
kubectl delete pod redis-aof-repair -n $NS
kubectl scale sts/redis -n $NS --replicas=1
kubectl wait --for=condition=Ready pod/redis-0 -n $NS --timeout=60s
```

`redis-check-aof --fix` truncates from the first bad record to the end—read the `diff=` byte count before answering `y` in an interactive session, because every write after the corruption in that incremental file is lost (keys in `.base.rdb` survive). Delete `/data/appendonlydir.bak` once Redis is healthy.

## Break and fix

### Keep data after deleting a claim (`Retain` + rebind)

Create a StorageClass using `rancher.io/local-path` with `reclaimPolicy: Retain` in a scratch namespace (`ops-practice`), bind a claim, write a file, delete the claim, and mount the **same** PV from a new claim with a different name.

<details>
<summary>How to check / solution</summary>

```yaml
apiVersion: storage.k8s.io/v1
kind: StorageClass
metadata: {name: local-path-retain}
provisioner: rancher.io/local-path
reclaimPolicy: Retain
volumeBindingMode: WaitForFirstConsumer
```

1. Create a PVC with `storageClassName: local-path-retain`, mount it in a Pod, and write a file.
2. `kubectl delete pvc <claim> -n ops-practice` → `kubectl get pv <pv>` shows `RECLAIM POLICY Retain`, `STATUS Released`, `CLAIM ops-practice/<claim>`.
3. Clear the stale claim reference: `kubectl patch pv <pv> --type json -p '[{"op":"remove","path":"/spec/claimRef"}]'` → `STATUS Available`.
4. Create a new PVC with `storageClassName: local-path-retain` and `volumeName: <pv>`. It binds to that exact PV and preserves the file.
5. Clean up: delete `ops-practice`, record the node directory (`kubectl get pv <pv> -o jsonpath='{.spec.hostPath.path}'`), delete the PV and `StorageClass`, and remove the node directory (`docker exec <node> rm -rf <path>`).

</details>

### Add a column to a live database

`booking` needs a nullable `seat_class VARCHAR(10)` column on `bookings`. Ship it as a rerunnable Job, and explain why editing `booking-db-init-script.yaml` alone does nothing.

<details>
<summary>How to check / solution</summary>

The init script runs only when `PGDATA` is empty (`booking-db-0` logs `Skipping initialization` on restarts). Run an idempotent migration Job (and add the `ALTER` to `init.sql` for future fresh volumes):

```yaml
apiVersion: batch/v1
kind: Job
metadata: {name: migrate-booking-001-seat-class, namespace: apollo-airlines-apps}
spec:
  backoffLimit: 1
  template:
    spec:
      restartPolicy: Never
      containers:
        - name: migrate
          image: postgres:15-alpine
          env:
            - name: PGPASSWORD
              valueFrom: {secretKeyRef: {name: apollo-airlines-secrets, key: POSTGRES_PASSWORD}}
          command: ["psql", "-h", "booking-db", "-U", "postgres", "-d", "booking", "-v", "ON_ERROR_STOP=1",
                    "-c", "ALTER TABLE bookings ADD COLUMN IF NOT EXISTS seat_class VARCHAR(10);"]
```

Check `\d bookings` lists `seat_class` and rerunning the Job succeeds. Restore: `ALTER TABLE bookings DROP COLUMN IF EXISTS seat_class;` and `kubectl delete job migrate-booking-001-seat-class -n $NS`.

</details>

### Corrupt Redis AOF and diagnose a silent `pg-backup` failure

1. Inject `GARBAGE\r\n` at the start of `/data/appendonlydir/*.incr.aof` after setting `drill:1..3`, delete `pod/redis-0`, repair the AOF, and verify which keys survive.
2. Break `CronJob/pg-backup` with `kubectl set env cronjob/pg-backup -n $NS PGPASSWORD=wrong`, trigger `nightly-sim` without `-f`, wait ~1 minute, and diagnose why it failed when `kubectl logs job/nightly-sim` finds no Pod.

<details>
<summary>How to check / solution</summary>

1. `redis-0` enters `CrashLoopBackOff` (`Bad file format reading the append only file`). Running the Task 8 repair truncates the incremental file to `0` bytes (`drill:*` and newer `notifications:queue` writes are lost; `.base.rdb` survives). Remove `/data/appendonlydir.bak` when done.
2. `nightly-sim` reaches `BackoffLimitExceeded` and the job controller deletes its failed Pod, so `kubectl logs job/nightly-sim` fails. `kubectl describe job nightly-sim` and events show `BackoffLimitExceeded`; `kubectl get cronjob pg-backup -o yaml | grep -A3 PGPASSWORD` reveals the literal `value` replacing `secretKeyRef` (or re-running with `kubectl logs -f` shows `FATAL: password authentication failed`). Restore with `kubectl apply -f stages/stage3/k8s/jobs/pg-backup-cronjob.yaml` and delete `job/nightly-sim`.

</details>

### Quick reference: additional failure modes

| You see | Likely cause | Fix |
|---|---|---|
| `FATAL: password authentication failed` over `-h` | Wrong `PGPASSWORD` or Secret changed after `initdb` (password lives in `PGDATA`, not re-read) | Use the original password or `ALTER USER postgres PASSWORD '…'` over the Unix socket |
| `FATAL: sorry, too many clients already` | Connection pool exhaustion | Inspect `SELECT count(*), usename, application_name FROM pg_stat_activity GROUP BY 2,3;`; terminate idle sessions or restart the leaking Deployment |
| `booking-db-0` `CrashLoopBackOff`: `database files are incompatible with server` | Major Postgres version bump on an old data directory | Re-apply the old image and upgrade via dump/restore (**do not delete the PVC**) |
| `kubectl apply` on StatefulSet: `Forbidden: updates to statefulset spec for fields other than …` | Edited `volumeClaimTemplates` | `kubectl delete sts <db> --cascade=orphan`, then `kubectl apply -f` |

## Check yourself

<details>
<summary>You deleted <code>pg-data-booking-db-0</code> and the new Pod is Ready. Why does replaying last night's dump fail, and what are two fixes?</summary>

The empty claim made the entrypoint run `init.sql`, which created `bookings`. The dump's `CREATE TABLE public.bookings` then fails under `ON_ERROR_STOP=1`. Fix it by dropping and recreating the database before the replay, or by producing dumps with `pg_dump --clean --if-exists`.
</details>

<details>
<summary>A PVC is <code>Pending</code> with "waiting for first consumer". Is it broken?</summary>

No. Under `WaitForFirstConsumer`, binding waits until a Pod that uses the claim is scheduled. Investigate only if a Pod is scheduled and the claim still does not bind; read the PVC's events first.
</details>

<details>
<summary>After <code>kubectl scale sts/redis --replicas=1</code>, what remains of <code>redis-1</code>, and why does it matter?</summary>

Its claim `redis-data-redis-1` stays `Bound` (`whenScaled: Retain`). A later scale-up reattaches that old, stale data unless you delete the claim.
</details>

<details>
<summary>Why can't you resize <code>pg-data-booking-db-0</code> on kind, and what do you do instead?</summary>

The `standard` class does not allow volume expansion, so admission rejects the patch. Back up, recreate the claim at the new size (orphan-delete and re-apply the StatefulSet with the new template), and restore.
</details>

Related: [Recovery boundaries](../learn/storage/recovery-boundaries.md) · [StatefulSet storage and operations](../learn/storage/statefulset-storage-and-operations.md) · [CloudNativePG lab](../labs/cloudnativepg.md) · [Drains, disruptions and probe failures](./drains-and-disruptions.md)

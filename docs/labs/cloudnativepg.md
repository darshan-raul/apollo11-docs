---
title: "CloudNativePG — Replication and Logical Restore"
---

# CloudNativePG: replicated booking data and recovery

:::info[Optional standalone mission]
Source: [`stages/stage10/missions/cloudnativepg`](https://github.com/darshan-raul/Apollo11/tree/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage10/missions/cloudnativepg). Start in the pinned Apollo11 repository root. Later commands run from the mission directory. Each mission creates its own disposable cluster (`apollo11-cloudnativepg`) and private kubeconfig (`$PWD/.kubeconfig`); legacy Stage 10 `code/` and `k8s/` trees were removed in `18c887e`, leaving only `README.md` and `missions/`.
:::

Optional Stage 10 mission. Prerequisites: Stage 3 persistence, Stage 4 disruption, Docker, `kind`, `helm`, `kubectl`, and Internet access. Budget roughly 3 GiB additional free RAM and two 1 GiB database volumes (estimate). Run separately from a full Stage 7 deployment on constrained hosts.

This mission creates a small `booking-evidence` database (`booking_evidence` table in database `booking`), **not** a migration of the running Apollo Booking service. The CloudNativePG operator (Helm chart `0.29.1` in `cnpg-system`) manages two `PostgreSQL 17.5` instances across two worker nodes.

## How the operator and PostgreSQL split the work

- **Control plane (`cnpg` operator in `cnpg-system`):** Watches the `Cluster` custom resource (`postgresql.cnpg.io/v1`), provisions two Pods (`booking-lab-1`, `booking-lab-2`) and two `1Gi` PVCs (`local-path`), tracks replication health, updates `.status.currentPrimary`, and retargets the `booking-lab-rw` Service endpoints to whichever instance holds the primary role.
- **Data plane (PostgreSQL `17.5`):** Runs `initdb` with `postInitApplicationSQL` on the primary, streams Write-Ahead Log (WAL) records asynchronously (`async`) to the standby instance, and answers SQL queries on port `5432`.
- **Why an operator instead of a raw `StatefulSet`:** Kubernetes `StatefulSet` gives Pods stable identities (`-0`, `-1`) and per-Pod PVCs, but has no concept of PostgreSQL primary vs. standby roles, WAL streaming, or failover promotion. A raw `StatefulSet` behind a single Service would route writes to read-only standbys and leave replicas read-only if the primary dies; CNPG manages instance roles, promotion, and role-split Services (`-rw` primary only, `-ro` standbys, `-r` all instances).
- **Async vs. synchronous commit durability:** Stage 10's default (`sync_state=async`) commits on the primary and acknowledges clients before the standby flushes WAL—keeping write latency low while risking loss of recent unshipped commits on abrupt primary loss (`RPO > 0`). Enabling PostgreSQL synchronous replication (`synchronous_commit` with CNPG `minSyncReplicas`) waits for standby WAL flush to achieve `RPO = 0` for committed transactions, at the cost of extra network round-trip latency per commit (and blocked writes if sync standbys drop below quorum).
- **WAL-LSN primary election and fencing:** During failover, CNPG compares each surviving standby's received/replayed **WAL Log Sequence Number (LSN)** and promotes the most up-to-date replica to minimize data loss. It also **fences** the former primary (preventing it from accepting stale writes until it rejoins as a replica via `pg_rewind`), avoiding dual-primary **split-brain**.

| Mechanism | What it proves | What it does NOT do |
|---|---|---|
| **CNPG `Cluster` + `booking-lab-rw` Service** | Operator promotes a standby on primary Pod deletion and updates `booking-lab-rw` endpoints automatically | Does **not** migrate Stage 3–7 `booking-db` or guarantee zero data loss on abrupt failure |
| **PostgreSQL async streaming replication** | Standby receives committed WAL continuously after the primary commits | Does **not** wait for standby flush before acknowledging writes (recent writes can be lost on sudden primary loss) |
| **`pg_dump` + separate `booking_restore` DB** | Logical SQL dump is readable and restorable without touching the surviving source database | Does **not** provide physical WAL archiving, Point-in-Time Recovery (PITR), or an RPO measurement; the Velero backup/restore lab planned for Stage 9 is separate |

## Manifest anatomy: `cluster.yaml`

Verbatim manifest from `stages/stage10/missions/cloudnativepg/cluster.yaml`:

```yaml
apiVersion: v1
kind: Namespace
metadata:
  name: apollo-data-lab
---
apiVersion: postgresql.cnpg.io/v1
kind: Cluster
metadata:
  name: booking-lab
  namespace: apollo-data-lab
spec:
  instances: 2
  imageName: ghcr.io/cloudnative-pg/postgresql:17.5
  storage:
    size: 1Gi
  resources:
    requests: {cpu: 100m, memory: 256Mi}
    limits: {cpu: '1', memory: 512Mi}
  bootstrap:
    initdb:
      database: booking
      owner: booking
      postInitApplicationSQL:
        - CREATE TABLE booking_evidence (reference text PRIMARY KEY, passenger text NOT NULL);
        - INSERT INTO booking_evidence VALUES ('APOLLO-001', 'mission-passenger');
```

Once the operator installs the CRD, inspect its OpenAPI schema straight from `kube-apiserver`:

```bash
kubectl api-resources | grep -i postgresql.cnpg.io
kubectl explain cluster.spec.bootstrap.initdb
```

## Build

Open a dedicated Bash shell first. Its directory and `KUBECONFIG` changes stay inside that shell; keep it open through cleanup. If you stop early, run `bash teardown.sh` from the mission directory before leaving it.

```bash
bash
cd stages/stage10/missions/cloudnativepg
bash apply.sh
export KUBECONFIG="$PWD/.kubeconfig"
kubectl -n apollo-data-lab get cluster,pods,svc,pvc
```

Realistic output excerpt (Pod IPs and ages vary per run):

```text
NAME                                  AGE   INSTANCES   READY   STATUS                     PRIMARY
cluster.postgresql.cnpg.io/booking-lab 42s   2           2       Cluster in healthy state   booking-lab-1

NAME                READY   STATUS    RESTARTS   AGE
pod/booking-lab-1   1/1     Running   0          40s
pod/booking-lab-2   1/1     Running   0          24s

NAME                     TYPE        CLUSTER-IP      EXTERNAL-IP   PORT(S)    AGE
service/booking-lab-r    ClusterIP   10.96.x.x       <none>        5432/TCP   41s
service/booking-lab-ro   ClusterIP   10.96.x.x       <none>        5432/TCP   41s
service/booking-lab-rw   ClusterIP   10.96.x.x       <none>        5432/TCP   41s

NAME                                  STATUS   VOLUME                                     CAPACITY   STORAGECLASS
persistentvolumeclaim/booking-lab-1   Bound    pvc-...                                    1Gi        standard
persistentvolumeclaim/booking-lab-2   Bound    pvc-...                                    1Gi        standard
```

Identify `status.currentPrimary`, the replica Pod, and the `booking-lab-rw` read-write Service. Two `Running` Pods alone do not prove replication—verify `pg_stat_replication` next.

## Inspect, break, recover

First inspect the seeded row, replication stream, and `Cluster` status/conditions on the active primary:

```bash
kubectl -n apollo-data-lab describe cluster booking-lab | sed -n '/Status:/,$p'
primary=$(kubectl -n apollo-data-lab get cluster booking-lab -o jsonpath='{.status.currentPrimary}')
kubectl -n apollo-data-lab exec "$primary" -- psql -U postgres -d booking -c 'TABLE booking_evidence'
kubectl -n apollo-data-lab exec "$primary" -- psql -U postgres -c 'SELECT application_name,state,sync_state FROM pg_stat_replication'
```

*(Note: `Apollo11`'s `verify.sh` uses raw `kubectl` + `exec psql`, and `mise.toml` does not pre-install `kubectl-cnpg`. If you install the optional `kubectl cnpg` operator plugin separately, these shortcuts target the same `apollo-data-lab` mission cluster:)*

```bash
# Optional — requires the kubectl-cnpg plugin installed locally
kubectl cnpg status booking-lab -n apollo-data-lab
kubectl cnpg psql booking-lab -n apollo-data-lab -- -d booking -c 'TABLE booking_evidence'
kubectl cnpg promote booking-lab booking-lab-2 -n apollo-data-lab
kubectl cnpg logs cluster booking-lab -n apollo-data-lab
```

```text
 reference  |     passenger
------------+-------------------
 APOLLO-001 | mission-passenger
(1 row)

 application_name |   state   | sync_state
------------------+-----------+------------
 booking-lab-2    | streaming | async
(1 row)
```

### Drive a failover yourself

:::caution[Unverified]
This sequence was written against `cluster.yaml` and `verify.sh` at the pinned commit. It has not yet been run live, and the `STATUS` wording comes from CloudNativePG phase names, which vary by operator version.
:::

Watch the `Cluster` in a second shell (with the same `KUBECONFIG`):

```bash
kubectl -n apollo-data-lab get cluster booking-lab -w
```

In the first shell, write a row through the read-write Service, delete the primary, and check the row on the new primary:

```bash
primary=$(kubectl -n apollo-data-lab get cluster booking-lab -o jsonpath='{.status.currentPrimary}')
kubectl -n apollo-data-lab exec "$primary" -- psql -U postgres -d booking \
  -c "INSERT INTO booking_evidence VALUES ('APOLLO-002', 'failover-drill')"
kubectl -n apollo-data-lab delete pod "$primary"
sleep 20
new=$(kubectl -n apollo-data-lab get cluster booking-lab -o jsonpath='{.status.currentPrimary}')
echo "old=$primary new=$new"
kubectl -n apollo-data-lab exec "$new" -- psql -U postgres -d booking -tAc \
  "SELECT reference FROM booking_evidence ORDER BY 1"
kubectl -n apollo-data-lab get endpointslices -l kubernetes.io/service-name=booking-lab-rw \
  -o jsonpath='{.items[0].endpoints[*].targetRef.name}{"\n"}'
```

Expected:

```text
# watch shell
booking-lab   2   1   Failing over               booking-lab-2
booking-lab   2   2   Cluster in healthy state   booking-lab-2
# first shell
old=booking-lab-1 new=booking-lab-2
APOLLO-001
APOLLO-002
booking-lab-2
```

- **What changed:** `.status.currentPrimary` and the `booking-lab-rw` endpoint both moved to `booking-lab-2`. `booking-lab-1` comes back as a standby.
- **Why `APOLLO-002` survived:** it committed and streamed to the standby before the delete. A graceful Pod delete gives the primary time to ship its WAL. A crash (node power loss) with `sync_state=async` can lose the last commits.
- **If `new` equals `old`:** the operator restarted the same instance faster than it promoted a standby. Wait, re-read `.status.currentPrimary`, and check `kubectl -n apollo-data-lab describe cluster booking-lab` events.
- **Clean up the drill row** before `verify.sh`: `kubectl -n apollo-data-lab exec "$new" -- psql -U postgres -d booking -c "DELETE FROM booking_evidence WHERE reference='APOLLO-002'"`.

### Run the verifier

Read `verify.sh`, then run it and retain the output:

```bash
bash verify.sh | tee verification.log
```

`verify.sh` verifies `APOLLO-001` exists, writes a logical dump to `backup.sql`, deletes the current primary Pod (`booking-lab-1`), waits for a **different** primary (`booking-lab-2`) to accept SQL, checks the row survived, restores `backup.sql` into a separate `booking_restore` database, verifies the restored row, and drops only the temporary `booking_restore` database:

```text
pod "booking-lab-1" deleted
Failover and row survival proved in 7s
DROP DATABASE
CREATE DATABASE
...
PASS: replicated row survived primary loss; logical backup restored separately.
```

If the verifier fails, inspect `kubectl -n apollo-data-lab describe cluster booking-lab`, `kubectl -n apollo-data-lab get events --sort-by=.lastTimestamp`, and instance logs. Keep `backup.sql`; do not delete PVCs to make the operator appear healthy.

## Explain and clean up

- Why did the writable endpoint (`booking-lab-rw`) survive a primary Pod identity change?
- Which writes could asynchronous replication (`sync_state=async`) lose during abrupt primary failure?
- Why restore `backup.sql` into a separate database (`booking_restore`) rather than overwriting `booking`?
- What would be needed to measure an actual RPO rather than checking one static seed row?

```bash
bash teardown.sh
kind get clusters
exit                 # return to the parent shell and its original directory/kubeconfig
kubectl config current-context
```

Before `exit`, require `apollo11-cloudnativepg` to be absent (`teardown.sh` deletes the cluster, `$PWD/.kubeconfig`, and `backup.sql`). After `exit`, `current-context` matches the one used before the mission (or is unset if none existed).

[CloudNativePG quickstart](https://cloudnative-pg.io/docs/current/quickstart/) explains the controller and `Cluster` resource; [backup documentation](https://cloudnative-pg.io/docs/current/backup/) covers physical WAL archiving and PITR beyond this logical-dump lab.

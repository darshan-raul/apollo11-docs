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

| Mechanism | What it proves | What it does NOT do |
|---|---|---|
| **CNPG `Cluster` + `booking-lab-rw` Service** | Operator promotes a standby on primary Pod deletion and updates `booking-lab-rw` endpoints automatically | Does **not** migrate Stage 3–7 `booking-db` or guarantee zero data loss on abrupt failure |
| **PostgreSQL async streaming replication** | Standby receives committed WAL continuously after the primary commits | Does **not** wait for standby flush before acknowledging writes (recent writes can be lost on sudden primary loss) |
| **`pg_dump` + separate `booking_restore` DB** | Logical SQL dump is readable and restorable without touching the surviving source database | Does **not** provide physical WAL archiving, Point-in-Time Recovery (PITR), or an RPO measurement; Stage 9's Velero backup/restore lab remains separate |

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

First inspect the seeded row and replication stream on the active primary:

```bash
primary=$(kubectl -n apollo-data-lab get cluster booking-lab -o jsonpath='{.status.currentPrimary}')
kubectl -n apollo-data-lab exec "$primary" -- psql -U postgres -d booking -c 'TABLE booking_evidence'
kubectl -n apollo-data-lab exec "$primary" -- psql -U postgres -c 'SELECT application_name,state,sync_state FROM pg_stat_replication'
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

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
| **`pg_dump` + separate `booking_restore` DB** | Logical SQL dump is readable and restorable without touching the surviving source database | Does **not** provide physical WAL archiving, Point-in-Time Recovery (PITR), or an RPO measurement; Velero backup/restore (planned for [Stage 9](../stage-9), not yet implemented) is separate |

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

*(`Apollo11`'s `verify.sh` uses raw `kubectl` + `exec psql`, and `mise.toml` does not install `kubectl-cnpg`. The plugin is installed and used in [Operate the cluster by hand](#operate-the-cluster-by-hand) below.)*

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

## Operate the cluster by hand

`verify.sh` proves failover and restore in one scripted run. This section covers the everyday operator work: reading status, connecting the way an application would, planned switchover, scaling, configuration changes, backups, and upgrades. Run it after `verify.sh`, in the same shell (with `KUBECONFIG="$PWD/.kubeconfig"`). After `verify.sh`, the primary is normally `booking-lab-2`, so always look it up rather than assuming.

:::caution[Unverified]
The commands in this section follow the CloudNativePG `1.30` documentation (the Helm chart `0.29.1` that `apply.sh` installs ships operator `1.30.1`). They were not run against the mission cluster for this page, and plugin output is abridged. If a field or flag differs, `kubectl explain cluster.spec.<field>` and `kubectl cnpg <command> --help` show what your version supports.
:::

### Install the `cnpg` plugin

The plugin is a `kubectl` extension (a binary named `kubectl-cnpg` on your `PATH`). It reads the same kubeconfig and only talks to the Kubernetes API: it is a convenience layer over the `Cluster` resource, not a second control plane. Install the version that matches the operator:

```bash
# Option A: krew
kubectl krew install cnpg
# Option B: the project's install script, pinned to the operator version, into a directory on your PATH
curl -sSfL https://github.com/cloudnative-pg/cloudnative-pg/raw/main/hack/install-cnpg-plugin.sh | sh -s -- -b "$HOME/.local/bin" v1.30.1
kubectl cnpg version
```

### Read state

```bash
kubectl cnpg status booking-lab -n apollo-data-lab
```

The status report shows: cluster phase, current and target primary, each instance's role, WAL LSNs and replication lag, and streaming replication state. The same facts are on the resource itself:

| What | Raw `kubectl` | Healthy |
|---|---|---|
| Overall phase | `kubectl -n apollo-data-lab get cluster booking-lab -o jsonpath='{.status.phase}'` | `Cluster in healthy state` |
| Primary now, primary wanted | `-o jsonpath='{.status.currentPrimary} {.status.targetPrimary}'` | The same name twice. Different names = switchover or failover in progress |
| Ready instances | `-o jsonpath='{.status.readyInstances}/{.spec.instances}'` | `2/2` |
| Per-instance health | `-o jsonpath='{.status.instancesStatus}'` | All names under `healthy` |
| Which Pod is primary | `kubectl -n apollo-data-lab get pods -L cnpg.io/instanceRole` | One `primary`, the rest `replica` |
| Operator's view of events | `kubectl -n cnpg-system logs deploy/cnpg-cloudnative-pg --tail=50` | Reconcile messages, no repeated errors |
| Replication from the primary | `pg_stat_replication` query in [Inspect, break, recover](#inspect-break-recover) | One row per standby, `state=streaming` |

### Connect the way an application would

`verify.sh` uses `exec … psql -U postgres` through the Pod's local socket. Applications instead connect over the network as the database owner, `booking`. The operator generated that user's credentials in the Secret `booking-lab-app` (keys `username`, `password`, `host`, `port`, `dbname`, `uri`, and others). No superuser Secret exists unless `spec.enableSuperuserAccess: true`.

```bash
kubectl -n apollo-data-lab get secret booking-lab-app -o jsonpath='{.data.uri}' | base64 -d; echo
# postgresql://booking:<generated>@booking-lab-rw.apollo-data-lab:5432/booking

PW=$(kubectl -n apollo-data-lab get secret booking-lab-app -o jsonpath='{.data.password}' | base64 -d)
client() { kubectl -n apollo-data-lab run psql-client --rm -i --restart=Never \
  --image=ghcr.io/cloudnative-pg/postgresql:17.5 --env PGPASSWORD="$PW" -- psql -U booking -d booking "$@"; }
client -h booking-lab-rw -c 'TABLE booking_evidence'
client -h booking-lab-ro -c "INSERT INTO booking_evidence VALUES ('RO-TEST', 'x')"
```

- The read through `booking-lab-rw` returns `APOLLO-001`.
- The insert through `booking-lab-ro` fails with `ERROR: cannot execute INSERT in a read-only transaction`, because `-ro` only routes to standbys. That is the point of the role-split Services: send writes to `-rw`, and read-only work to `-ro`.

### Planned switchover (promote)

A **switchover** is a planned primary change: the operator demotes the old primary cleanly, so no committed write is lost. A **failover** is what `verify.sh` caused by deleting the primary Pod: unplanned, and with async replication it can lose the last unshipped writes.

```bash
NEW=$(kubectl -n apollo-data-lab get pods -l cnpg.io/cluster=booking-lab -L cnpg.io/instanceRole --no-headers | awk '$NF=="replica"{print $1; exit}')
kubectl cnpg promote booking-lab "$NEW" -n apollo-data-lab
kubectl -n apollo-data-lab get cluster booking-lab -w     # PRIMARY column changes; STATUS passes through "Switchover in progress"
```

- What the plugin does: it writes the new name into the `Cluster`'s `status.targetPrimary`. The operator sees `targetPrimary` ≠ `currentPrimary` and runs the switchover. Watching both fields (see [Read state](#read-state)) is how you follow any primary change, planned or not.
- Writes through `booking-lab-rw` fail for a few seconds while the Service endpoint moves. Clients must reconnect.

### Scale out and back

```bash
kubectl -n apollo-data-lab patch cluster booking-lab --type merge -p '{"spec":{"instances":3}}'
kubectl -n apollo-data-lab get pods,pvc -l cnpg.io/cluster=booking-lab -w
```

- The operator creates a new PVC and a short-lived `booking-lab-3-join` Job, which clones the primary with `pg_basebackup`. Then `booking-lab-3` starts as a streaming standby.
- With two workers, the third instance shares a node with another one. CNPG's default Pod anti-affinity is *preferred*, not required (`spec.affinity.podAntiAffinityType`).
- Scale back with `instances: 2`. The operator removes a standby together with its PVC; it never removes the primary. Check which one went with `kubectl -n apollo-data-lab get pods,pvc`.

### Change PostgreSQL configuration

Postgres settings live in the `Cluster` spec, not in a file inside a Pod. The operator decides whether a change needs a reload or a restart:

```bash
kubectl -n apollo-data-lab patch cluster booking-lab --type merge \
  -p '{"spec":{"postgresql":{"parameters":{"max_connections":"150"}}}}'
kubectl -n apollo-data-lab get pods -l cnpg.io/cluster=booking-lab -w
kubectl -n apollo-data-lab exec "$(kubectl -n apollo-data-lab get cluster booking-lab -o jsonpath='{.status.currentPrimary}')" -- psql -U postgres -tAc 'SHOW max_connections'
```

- `max_connections` needs a restart, so the operator restarts standbys first and the primary last. `spec.primaryUpdateMethod` decides whether the primary is restarted in place or switched over to an updated standby first, and `spec.primaryUpdateStrategy: supervised` makes it wait for you (`kubectl cnpg promote`). Check the defaults on your version with `kubectl explain cluster.spec.primaryUpdateMethod`.
- Reload-only parameters (for example `log_min_duration_statement`) apply without restarts.
- A `kubectl exec` and edit of `postgresql.conf` is overwritten by the operator. The `Cluster` resource is the only place to change configuration.

### Backups the operator way (conceptual on kind)

This lab uses `pg_dump`, a *logical* backup. CNPG's own backups are *physical*: a base backup plus continuous WAL archiving, which enables point-in-time recovery. They need somewhere to write that kind does not provide here:

| Method | Needs | Status in this lab |
|---|---|---|
| Barman Cloud plugin (object store) | An S3-compatible bucket (S3, MinIO, GCS, Azure Blob) and the plugin installed next to the operator | Not installed |
| `volumeSnapshot` | A CSI driver with `VolumeSnapshot` support | kind's `local-path` has none |

The shape of the resources, for reading rather than applying (field names per CNPG `1.30` docs):

```yaml
apiVersion: postgresql.cnpg.io/v1
kind: ScheduledBackup
metadata: {name: booking-lab-nightly, namespace: apollo-data-lab}
spec:
  schedule: "0 0 2 * * *"          # six fields: CNPG schedules include seconds
  cluster: {name: booking-lab}
  method: plugin                   # or volumeSnapshot
  pluginConfiguration: {name: barman-cloud.cloudnative-pg.io}
---
# Recovery is a NEW Cluster bootstrapped from the backup, never an overwrite of the old one
apiVersion: postgresql.cnpg.io/v1
kind: Cluster
metadata: {name: booking-lab-restored, namespace: apollo-data-lab}
spec:
  instances: 2
  storage: {size: 1Gi}
  bootstrap:
    recovery:
      source: booking-lab-origin
      # recoveryTarget: {targetTime: "2026-12-06 01:55:00+00"}   # point-in-time recovery
  externalClusters:
    - name: booking-lab-origin
      plugin:
        name: barman-cloud.cloudnative-pg.io
        parameters: {barmanObjectName: booking-lab-store, serverName: booking-lab}
```

`kubectl cnpg backup booking-lab` creates a one-off `Backup`. In this lab it fails, because no backup method is configured. `kubectl get backups -n apollo-data-lab` is where you would watch `phase: completed`.

### Upgrades and lifecycle

| Change | How | Notes |
|---|---|---|
| Operator version | `helm upgrade cnpg cloudnative-pg --repo https://cloudnative-pg.github.io/charts --version <new> -n cnpg-system` | Read the release notes first. Instance Pods may be restarted to update the instance manager |
| PostgreSQL minor (`17.5` → `17.x`) | Change `spec.imageName` | Rolling update, standbys first, primary per `primaryUpdateMethod` |
| PostgreSQL major (`17` → `18`) | Not a rolling update | Use the documented major-upgrade path for your operator version, or a new `Cluster` with `bootstrap.initdb.import` from the old one |
| Pause the whole database (keep PVCs) | `kubectl cnpg hibernate on booking-lab -n apollo-data-lab` / `off` | Deletes the Pods and keeps the data |
| Remove the database | `kubectl delete cluster booking-lab -n apollo-data-lab` | Deletes Pods **and** PVCs. In this lab, `teardown.sh` removes the whole kind cluster anyway |

### Troubleshooting

| You see | Likely cause | First command |
|---|---|---|
| `STATUS` stuck at `Setting up primary` or `Waiting for the instances to become active` | Instance Pod `Pending` (PVC or scheduling) or crash looping | `kubectl -n apollo-data-lab get pods,pvc`; `kubectl -n apollo-data-lab describe pod <instance>` |
| A standby `Pending` after a node went away | Its local-path PVC is pinned to that node | `kubectl get pv <pv> -o jsonpath='{.spec.nodeAffinity}'`. On real clusters, `kubectl cnpg destroy booking-lab <instance>` lets the operator rebuild that standby elsewhere from the primary |
| `pg_stat_replication` empty on the primary | Standby not connected (still cloning, or failing) | `kubectl -n apollo-data-lab logs <standby> \| tail`; `kubectl cnpg status booking-lab` |
| `currentPrimary` ≠ `targetPrimary` for minutes | Switchover or failover cannot complete | Operator logs (`kubectl -n cnpg-system logs deploy/cnpg-cloudnative-pg`); `kubectl -n apollo-data-lab get events --sort-by=.lastTimestamp` |
| App `password authentication failed` | Using `postgres`/a guessed password over TCP | Use `booking-lab-app` Secret credentials |
| Write fails `read-only transaction` | Connected to `-ro` or `-r` (or to a standby Pod directly) | Use `booking-lab-rw` |

### Operator challenges

Each challenge states a goal, not the steps. Everything here lives in the disposable mission cluster; `bash teardown.sh` then `bash apply.sh` resets it completely.

**C1. Compare switchover and failover downtime.** Run a loop that inserts a timestamped row through `booking-lab-rw` once per second. Do a planned `promote`, then later delete the primary Pod. Which one had the longer write gap, and did either lose rows?

<details>
<summary>How to check / solution</summary>

- Loop (in a client Pod with the app password): `while true; do psql -h booking-lab-rw -U booking -d booking -qtAc "INSERT INTO booking_evidence VALUES ('t-'||clock_timestamp(),'loop')" || echo FAIL; sleep 1; done`.
- Count `FAIL` lines per event, and compare `SELECT count(*) FROM booking_evidence WHERE passenger='loop'` with the number of successful inserts.
- Expect: both have a short gap of failed connections. A switchover loses no acknowledged rows. A failover *can* lose the last acknowledged rows under `async` replication, though with this light load you will often see none. That is why one clean run does not measure RPO.
- Restore: `DELETE FROM booking_evidence WHERE passenger='loop';`.

</details>

**C2. Would this cluster survive losing a worker?** Without deleting anything, decide whether `booking-lab` keeps serving if the node holding the primary is destroyed, and what the operator could and could not do afterwards.

<details>
<summary>How to check / solution</summary>

- `kubectl -n apollo-data-lab get pods -o wide` shows which node each instance runs on. `kubectl get pv -o custom-columns=PV:.metadata.name,CLAIM:.spec.claimRef.name,NODE:.spec.nodeAffinity.required.nodeSelectorTerms[0].matchExpressions[0].values[0]` shows where each PVC lives.
- If the instances are on different workers: the standby is promoted, and `-rw` follows it, so the cluster serves. The lost instance's PVC is pinned to the dead node, so its Pod stays `Pending` until you remove that instance (`kubectl cnpg destroy`) and the operator clones a new standby on the surviving node.
- If both instances share a node (possible because anti-affinity is only *preferred*), losing that node loses the database. The fix is `podAntiAffinityType: required`, plus enough nodes.

</details>

**C3. Make the cluster refuse to restart the primary on its own.** Change the configuration so that a restart-requiring parameter change updates the standbys but waits for you before touching the primary. Then complete the update yourself.

<details>
<summary>How to check / solution</summary>

- Set `spec.primaryUpdateStrategy: supervised`, then change `max_connections`.
- Standbys restart; the cluster phase reports that it is waiting for the user to act on the primary.
- Finish with `kubectl cnpg promote booking-lab <updated-standby>`, or `kubectl cnpg restart booking-lab <primary>` to restart it in place. After a promote, the old primary restarts as a standby with the new setting.
- Check: `SHOW max_connections` on every instance returns the new value. Restore: set `primaryUpdateStrategy: unsupervised` and the old parameter value.

</details>

**C4. Connect a "service" without using the superuser.** Create a Deployment (any `postgres` image running `sleep`) whose environment comes **only** from `booking-lab-app`, and show that it can read `booking_evidence` through `-rw`.

<details>
<summary>How to check / solution</summary>

- `envFrom` does not fit the key names, so map them: `env: [{name: PGHOST, valueFrom: {secretKeyRef: {name: booking-lab-app, key: host}}}, …]` for `host`, `port`, `dbname`, `username` → `PGUSER`, `password` → `PGPASSWORD`. The `host` key holds `booking-lab-rw`.
- Check: `kubectl -n apollo-data-lab exec deploy/<name> -- psql -c 'TABLE booking_evidence'` with no flags.
- Restore: delete the Deployment.

</details>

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

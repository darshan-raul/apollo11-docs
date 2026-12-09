---
title: "Stage 3 — Mission Data: Persistent Storage & StatefulSets"
description: "Move Apollo's three Postgres databases and Redis from Deployments with emptyDir to StatefulSets with PersistentVolumeClaims, split schema from seed data, and understand exactly which failures the data now survives."
sidebar_label: "Stage 3: Mission Data (Storage)"
---

# Stage 3: Mission Data

:::info[Page type · stage walkthrough]
- Repo folder: [`stages/stage3`](https://github.com/darshan-raul/Apollo11/tree/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage3) at the [pinned commit](./labs/setup#prepare-the-verified-workspace). Run commands from the repo root.
- Builds on: the `kind-apollo11` cluster from [Ignition](./ignition) and the namespaces and edge from [Stage 2](./stage-2) (Envoy Gateway on MetalLB). Namespaces: `apollo-airlines-apps`, `apollo-airlines-ui`.
- Concepts behind this stage: [Volume lifetimes](./learn/storage/volume-lifetimes) · [Claims and provisioning](./learn/storage/claims-and-provisioning) · [StatefulSets and headless DNS](./learn/storage/statefulsets-and-headless-dns) · [StatefulSet storage and operations](./learn/storage/statefulset-storage-and-operations) · [Initialization and seeding](./learn/storage/initialization-and-seeding) · [Recovery boundaries](./learn/storage/recovery-boundaries)
:::

## Where we left off

- **Stage 2** gave Apollo a real front door: one Gateway IP, hostnames, TLS, and two namespaces.
- But the data layer is still Stage 1's:
  - **Data dies with the Pod.** `identity-db`, `flight-db`, `booking-db` and `redis` are Deployments with `emptyDir`. Delete `booking-db`'s Pod and every booking is gone. The ReplicaSet brings back a Pod, not the data.
  - **Setup Jobs do not follow Pod replacement.** The `init-*-db` Jobs ran `init.sql` (schema *and* data) once, after the database started. A replacement database Pod starts empty and nothing seeds it again.
  - **Database Pods have random names** (`booking-db-7d9f…`). Nothing can say "the first identity database" and mean the same Pod tomorrow.
- **Launchpad** didn't have this problem: a Compose named volume outlived its container. Stage 3 gets that back, the Kubernetes way.

## What changes in this stage

| Concern | Stage 2 | Stage 3 | Why it's better |
|---|---|---|---|
| Controller for databases and Redis | Deployment (random Pod names) | **StatefulSet** (`identity-db-0`, `flight-db-0`, `booking-db-0`, `redis-0`) | A stable member identity associated with its own storage |
| Storage | `emptyDir` (lives and dies with the Pod) | **`volumeClaimTemplates`** → one 1Gi `ReadWriteOnce` PVC per Pod | Data lifetime follows the claim, not the Pod |
| Who provides the disk | Nothing | The cluster's **default StorageClass** (kind: `rancher.io/local-path`) | Volumes are created on demand; no PV written by hand |
| DNS for databases | One ClusterIP Service | The same ClusterIP Service **plus a headless Service** (`<db>-headless`) | Each Pod also gets its own DNS name |
| Schema | Inside the `init-*-db` Job | **ConfigMap at `/docker-entrypoint-initdb.d`**, run by Postgres on first start only | Schema creation runs during first initialization; existing databases need migrations |
| Seed data | Same Job as the schema | **Separate `seed-*-db` Jobs**, `ON CONFLICT DO NOTHING` | Data load is a re-runnable one-shot, separate from the structure |
| Redis | `emptyDir`, no persistence | StatefulSet, PVC at `/data`, **AOF on** (`--appendonly yes`, `--appendfsync everysec`) | Redis reloads persisted state; every-second sync permits up to 1 s of recent write loss on crash |
| Scheduled DB dumps | None | **In-cluster `CronJob/pg-backup`** + `1Gi` `pg-backups` PVC | Compresses daily `pg_dump` `.sql.gz` backups inside the cluster (still node-local; off-cluster DR comes in Stage 9) |
| Edge | Envoy Gateway + MetalLB (substage 5) | **Same files**, in `k8s/gateway/` and `k8s/metallb/` | Nothing to relearn; Traefik and the substages are gone |
| App Deployments | Read values via `configMapKeyRef` | Values inline (`DATABASE_URL`, ports, URLs); `booking` adds `wait-for-booking-db` `initContainer` | `booking` blocks startup cleanly on separate `booking-db-0` Pod; app code unchanged |

## What's in the folder

| Path | What it is | New or replaces |
|---|---|---|
| `k8s/config/` | Two namespaces (now labelled), ConfigMaps, Secrets, **14 ServiceAccounts** (13 in `-apps` incl. `pg-backup`, 1 in `-ui`, token automount off) | Replaces Stage 2's 13 ServiceAccounts |
| `k8s/apps/<db>/<db>-sts.yaml` | StatefulSet for each Postgres DB and Redis | Replaces `k8s/infra/<db>/<db>-dep.yaml` |
| `k8s/apps/<db>/<db>-svc.yaml` | ClusterIP Service the apps use (`identity-db`, …) | Same as Stage 2 |
| `k8s/apps/<db>/<db>-svc-headless.yaml` | Headless Service (`clusterIP: None`) | New |
| `k8s/apps/<db>/<db>-init-script.yaml` | Schema SQL in a ConfigMap, mounted into Postgres | Replaces the schema half of `k8s/jobs/*-init-configmap.yaml` |
| `k8s/jobs/seed-*-db.yaml` + `*-db-seed.yaml` | Seed Jobs and their SQL ConfigMaps | Replaces `init-*-db` Jobs |
| `k8s/jobs/pg-backup-cronjob.yaml` | `pg-backups` 1Gi PVC + daily `pg-backup` `CronJob` (`0 2 * * *`) | New: in-cluster logical backups |
| `k8s/apps/<service>/` | The six app Deployments and Services (`booking` includes `wait-for-booking-db` `initContainer`) | Same as Stage 2 (values inlined) |
| `k8s/gateway/`, `k8s/metallb/` | Envoy Gateway and MetalLB | Copied from Stage 2 substages 4–5 |
| `scripts/apply.sh` | Seven phases: config → apps and StatefulSets → wait → seed (+ backup CronJob) → MetalLB → Envoy Gateway → routes | Replaces Stage 2's `--substage` script (supports `--context`) |
| `scripts/generate-certs.sh`, `verify.sh`, `verify-tls.sh`, `teardown.sh` | Certificate, checks, trusted-HTTPS workflow, clean removal (all accept `--context kind-apollo11\|kind-apollo11-dev`) | Moved out of the Traefik folder |
| `../../learner-work/stage3/` | Author-Before-Bootstrap `booking-db` StatefulSet + Headless Service lab | Offline authoring practice before bootstrapping |

## Walkthrough

### Practice before bootstrapping (`learner-work/stage3/`)

Before deploying the full Stage 3 fleet, practice converting `booking-db` from a stateless `Deployment` + `emptyDir` into a `StatefulSet` + `Headless` Service in [`learner-work/stage3/`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/learner-work/stage3/README.md) and inspect the API fields you will write:

```bash
kubectl explain statefulset.spec.volumeClaimTemplates
kubectl explain cronjob.spec.concurrencyPolicy

mkdir -p learner-work/stage3/work
cp learner-work/stage3/starter/* learner-work/stage3/work/
# Convert booking-db-dep.yaml -> booking-db-sts.yaml (with PGDATA & volumeClaimTemplates)
# and add booking-db-svc-headless.yaml in learner-work/stage3/work/
bash learner-work/stage3/check.sh
bash learner-work/stage3/check.sh --solution   # compare against the reference solution
```

### Step 1: Replace Stage 2 and apply

```bash
kubectl config current-context                # must be kind-apollo11 (or pass --context kind-apollo11-dev)
bash stages/stage2/scripts/teardown.sh        # Stage 3 is a snapshot, not a patch
bash stages/stage3/scripts/apply.sh           # add --skip-build to reuse loaded images, or --context
```

[`apply.sh`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage3/scripts/apply.sh) runs seven phases:

1. Namespaces, config, Secrets, ServiceAccounts.
2. Everything under `k8s/apps/`: four StatefulSets, their Services and schema ConfigMaps, and the six app Deployments.
3. Wait for each StatefulSet and its `-0` Pod to be Ready, then for the app Deployments.
4. Run the three `seed-*-db` Jobs, wait for `Complete`, and apply `pg-backup-cronjob.yaml`.
5. MetalLB and its IP pool.
6. Envoy Gateway (server-side apply).
7. GatewayClass, EnvoyProxy, the TLS Secret if missing, Gateway, ReferenceGrant, **six** HTTPRoutes (`02-httproute-identity.yaml` through `07-httproute-frontend.yaml`). Then wait for `Programmed`.

- **Why tear down Stage 2:** its `identity-db` Deployment and the new `identity-db` StatefulSet would both carry `app: identity-db`. The `identity-db` Service would send traffic to both an empty-dir database and the persistent one.
- **Why the order:** on a successful first initialization, the Postgres entrypoint creates the schema before starting its normal network server. The script waits for workloads before launching seed Jobs. The `pg_isready` probe checks connection status, not tables: partial initialization or an incompatible existing schema can still make a seed fail. Inspect Job logs rather than treating Ready as schema validation.
- **Compared with Stage 2:** the edge isn't "kept running" from Stage 2; this stage installs the same MetalLB and Envoy Gateway files again. The frontend is always built with `https://<svc>.apollo.local` URLs.

### Step 2: Read one StatefulSet

Open [`identity-db-sts.yaml`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage3/k8s/apps/identity-db/identity-db-sts.yaml) and [`identity-db-svc-headless.yaml`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage3/k8s/apps/identity-db/identity-db-svc-headless.yaml):

```yaml
# identity-db-sts.yaml (trimmed)
kind: StatefulSet
spec:
  serviceName: identity-db-headless       # the headless Service that gives each Pod a DNS name
  replicas: 1
  template:
    metadata:
      labels: {app: identity-db, tier: data}
    spec:
      containers:
        - name: postgres
          image: postgres:15-alpine
          env:
            - name: PGDATA
              value: /var/lib/postgresql/data/pgdata   # a subdirectory of the mounted volume
          volumeMounts:
            - {name: pg-data,     mountPath: /var/lib/postgresql/data}   # from the claim template
            - {name: init-script, mountPath: /docker-entrypoint-initdb.d} # schema SQL
      volumes:
        - name: init-script
          configMap: {name: identity-db-init-script}
  volumeClaimTemplates:                   # "give each Pod its own claim from this shape"
    - metadata: {name: pg-data}
      spec:
        accessModes: ["ReadWriteOnce"]    # one node may mount it read-write
        resources: {requests: {storage: 1Gi}}
                                          # no storageClassName: the cluster default is used
---
# identity-db-svc-headless.yaml
kind: Service
spec:
  clusterIP: None                         # "headless": DNS returns Pod IPs, no virtual IP
  selector: {app: identity-db}
  ports: [{port: 5432, targetPort: 5432}]
```

- **What a StatefulSet is:** a controller like a Deployment, but each Pod has a fixed identity: an ordinal name (`identity-db-0`), its own claim, and its own DNS name. A replacement Pod gets the *same* name and the *same* claim.
- **What a PVC is:** a PersistentVolumeClaim is a request: "1Gi, mountable read-write by one node". A **PersistentVolume** (PV) is the actual storage that satisfies it. A **StorageClass** says how to create PVs on demand.
- **Why `volumeClaimTemplates` and not a `volumes:` entry:** a `volumes:` entry would point every replica at one named claim. The template stamps out a claim per Pod, named `<template>-<statefulset>-<ordinal>`: `pg-data-identity-db-0`.
- **Why `PGDATA` is a subdirectory:** the Postgres entrypoint only initialises a database in an **empty** `PGDATA`. Pointing it at `…/data/pgdata` inside the mount keeps that check clean on a fresh volume.
- **Compared with Stage 2:** the Pod template is almost the same Postgres container. What changed is the controller, the volume source (`emptyDir: {}` → claim template), and the schema mount. The app Deployments still connect to `identity-db:5432`, so no app code changed.

### Step 3: Follow the chain down to the bytes

```bash
kubectl get sts,pods -n apollo-airlines-apps -l tier=data
kubectl get pvc -n apollo-airlines-apps
kubectl get sc
PV=$(kubectl get pvc pg-data-identity-db-0 -n apollo-airlines-apps -o jsonpath='{.spec.volumeName}')
NODE=$(kubectl get pod identity-db-0 -n apollo-airlines-apps -o jsonpath='{.spec.nodeName}')
VOLUME_PATH=$(kubectl get pv "$PV" -o jsonpath='{.spec.hostPath.path}{.spec.local.path}')
kubectl get pv "$PV" -o yaml              # nodeAffinity, reclaim policy, and backing path
docker exec "$NODE" ls "$VOLUME_PATH/pgdata" | head -5
```

- **What you see:**
  - Pods `identity-db-0`, `flight-db-0`, `booking-db-0`, `redis-0`, all `1/1`.
  - PVCs `pg-data-identity-db-0`, `pg-data-flight-db-0`, `pg-data-booking-db-0`, `redis-data-redis-0`, all `Bound`, 1Gi, RWO.
  - The default StorageClass uses provisioner `rancher.io/local-path` (named `standard` in kind).
  - The PV is a host directory under `/var/local-path-provisioner/…`, pinned to **one node** by `nodeAffinity`, with `reclaim=Delete`.
  - Inside it: `PG_VERSION`, `base`, `pg_wal`. Postgres's real files on the node's disk.
  - `1Gi` is the requested capacity; local-path does not enforce a per-directory size limit. Free space still depends on the node's filesystem.
- **The relationships:** the StatefulSet creates a PVC from its template; the StorageClass selects the provisioner; the provisioner creates a node directory and a PV; the PVC binds to that PV. The StorageClass is configuration, not a hop between the Pod and its files.
- **Why this way:** following the claim to its PV and directory distinguishes the API request from the stored files. The default class delays binding with `WaitForFirstConsumer`. Provisioning waits until scheduling identifies a suitable node, so the volume is created where the Pod can use it. Binding and mounting then complete before the container starts. A `Pending` PVC before that is normal.
- **In a UI:** in [k9s](./flight-deck/k9s), `:sts` then `Enter` lists a StatefulSet's Pods; `:pvc` then `u` (UsedBy) shows which Pod mounts a claim. In [Headlamp](./flight-deck/headlamp): Workloads → StatefulSets and Storage → Persistent Volume Claims.
- **What this does not give you:** local-path is a plain directory. No replication, no snapshot, no backup. It survives Pod replacement while the original node directory remains available. A temporary node outage makes it unavailable; destroying that directory loses the data.

### Step 4: See how schema and seed data are now split

```bash
kubectl exec -n apollo-airlines-apps identity-db-0 -- ls /docker-entrypoint-initdb.d   # init.sql
kubectl logs -n apollo-airlines-apps identity-db-0 | grep -iE "running /docker-entrypoint-initdb.d|skipping initialization"
kubectl get jobs -n apollo-airlines-apps                                              # seed-identity-db, seed-flight-db, seed-booking-db
kubectl exec -n apollo-airlines-apps identity-db-0 -- psql -U postgres -d identity -tAc "SELECT count(*) FROM users;"   # 2
```

From [`identity-db-init-script.yaml`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage3/k8s/apps/identity-db/identity-db-init-script.yaml), [`seed-identity-db.yaml`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage3/k8s/jobs/seed-identity-db.yaml), [`identity-db-seed.yaml`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage3/k8s/jobs/identity-db-seed.yaml), and [`booking-dep.yaml`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage3/k8s/apps/booking/booking-dep.yaml):

The schema ConfigMap contains the initial table definitions. The Job runs the following command inside a separate PostgreSQL client container; this excerpt is copied from `seed-identity-db.yaml`:

```yaml
# Under spec.template.spec.containers[0]
command:
  - sh
  - -c
  - |
    set -e
    until pg_isready -h identity-db -U postgres; do echo "Waiting for identity-db..."; sleep 2; done
    psql -h identity-db -U postgres -d identity -v ON_ERROR_STOP=1 -f /init/seed.sql
    echo "identity DB seeded"
```

- The Job mounts the `identity-db-seed` ConfigMap at `/init`, making its `seed.sql` available at the path above.
- `PGPASSWORD` comes from `apollo-airlines-secrets`. The SQL ends with `ON CONFLICT (id) DO NOTHING`, leaving an existing matching user unchanged.
- `ON_ERROR_STOP=1` makes a SQL error fail the command instead of being mistaken for a completed seed.

- **Schema, via the entrypoint hook:** the official Postgres image runs every file in `/docker-entrypoint-initdb.d` **only when the data directory is empty**. A fresh volume gets the tables. Every later start logs "Skipping initialization" and leaves the data alone.
- **Seed data, via a Job:** on a fresh install, two users, six airports, and 31 days of flights (186 rows). Later seed runs can add future departures as the date advances. `ON CONFLICT DO NOTHING` makes the Job safe to rerun. The booking seed is just `SELECT 1`: bookings are created at runtime.
- **Same-Pod `initContainer` deadlock vs. cross-Pod `wait-for-booking-db`:** an `initContainer` must exit `0` before the kubelet starts the main `containers[]` in the **same** Pod. Running `pg_isready -h 127.0.0.1` inside `identity-db`'s own `initContainer` deadlocks (`Init:0/1` forever) because Postgres cannot start until init exits. By contrast, `booking-dep.yaml` runs `wait-for-booking-db` (`until pg_isready -h booking-db -p 5432 -U postgres`), which succeeds because `booking-db-0` lives in a **separate** Pod and becomes Ready independently:

```bash
kubectl get pods -n apollo-airlines-apps -l app=booking \
  -o jsonpath='{range .items[*]}{.metadata.name}{" init="}{.status.initContainerStatuses[0].name}{" ready="}{.status.initContainerStatuses[0].ready}{" exit="}{.status.initContainerStatuses[0].state.terminated.exitCode}{"\n"}{end}'
```

When a Pod stalls in `Init:0/1` or `Init:CrashLoopBackOff`, or a seed Job fails, inspect the init container status, its previous logs, or the Job logs directly:

```bash
kubectl get pod <pod> -n apollo-airlines-apps -o jsonpath='{.status.initContainerStatuses}'
kubectl logs <pod> -n apollo-airlines-apps -c wait-for-booking-db --previous
kubectl logs -n apollo-airlines-apps job/seed-flight-db
```

- **Why split schema from data:** the structure belongs to every copy of the database, so it travels with the Pod's first start. The data load is an operation you choose to run, so it stays a Job.
- **Compared with Stage 2:** one `init-*-db` Job did both, once, with `restartPolicy: Never`. If its database came back empty, nothing recreated even the tables.

### Step 5: See the data survive a Pod replacement

The following Bash block writes a temporary user with a generated ID, records the current Pod UID and PV name, and replaces the database Pod. Identity requests can fail briefly while its single database member restarts.

```bash
(
  set -euo pipefail
  NS=apollo-airlines-apps
  Q() { kubectl exec -n "$NS" identity-db-0 -- \
    psql -U postgres -d identity -v ON_ERROR_STOP=1 -qAtc "$1"; }

  OLD_UID=$(kubectl get pod identity-db-0 -n "$NS" -o jsonpath='{.metadata.uid}')
  OLD_PV=$(kubectl get pvc pg-data-identity-db-0 -n "$NS" -o jsonpath='{.spec.volumeName}')
  PROBE_ID=$(Q "INSERT INTO users (email,password_hash,first_name,last_name)
    VALUES ('persistence-' || gen_random_uuid()::text || '@apollo.local',
            'not-a-login-hash','Storage','Check') RETURNING id;")
  test -n "$PROBE_ID"
  printf 'Temporary user ID: %s\n' "$PROBE_ID"

  kubectl delete pod identity-db-0 -n "$NS" --wait=true
  kubectl wait --for=create pod/identity-db-0 -n "$NS" --timeout=90s
  kubectl wait --for=condition=Ready pod/identity-db-0 -n "$NS" --timeout=90s

  NEW_UID=$(kubectl get pod identity-db-0 -n "$NS" -o jsonpath='{.metadata.uid}')
  NEW_PV=$(kubectl get pvc pg-data-identity-db-0 -n "$NS" -o jsonpath='{.spec.volumeName}')
  test "$OLD_UID" != "$NEW_UID"
  test "$OLD_PV" = "$NEW_PV"
  test "$(Q "SELECT id FROM users WHERE id='$PROBE_ID';")" = "$PROBE_ID"
  printf 'New Pod UID; same PV; same user ID.\n'

  Q "DELETE FROM users WHERE id='$PROBE_ID';"
)
```

- **What happens:** the Pod name returns as `identity-db-0`, but its UID changes. The PVC still points to the original PV, and the database returns the exact user ID inserted before replacement. All three checks must pass before the success line prints.
- **Why this way:** the generated row cannot be recreated by Apollo's seeds. Checking it separately from the PV name proves that the new Pod reopened the database contents. Waiting for creation first covers the interval when the old Pod is gone and its replacement does not yet exist.
- **Cleanup:** the final SQL statement removes only this run's temporary user. If the block stops early, use the printed ID to inspect and remove that user after the database recovers. The placeholder password hash is not a usable login credential.
- **Compared with Stage 1 and 2:** replacing a database Pod removed its `emptyDir`. Here the replacement reuses a claim whose lifetime is independent of the Pod.

What each operation does to the data (all on `identity-db`):

| Operation | Data survives? | Why |
|---|---|---|
| Delete the Pod | Yes, same PV | Replacement has the same name, so the same claim |
| Scale the StatefulSet to 0, then 1 | Yes, same PV | Apollo's default claim retention keeps the PVC `Bound` with no Pod |
| Delete the StatefulSet and re-apply it | Yes, same PV | Apollo's default claim retention keeps its PVCs |
| Delete the PVC | **No**, after deletion completes | `reclaim=Delete` removes backing storage. A subsequently created claim gets an empty volume; initialization recreates tables, and seeds can recreate only demo rows |
| Delete the namespace (`teardown.sh`) | **No** | The PVCs go with the namespace, and their PVs with them |
| Destroy the node's storage | **No** | local-path data is only on that node |

- **The boundary:** Pod replacement preserves the files when the same claim and node directory remain usable. Logical deletes and corruption are persisted too; keeping a volume does not undo them.
- **A PVC in use doesn't vanish at once:** a `kubectl delete pvc` sits in `Terminating` (the `kubernetes.io/pvc-protection` finalizer) until no Pod uses it.
- **What would keep the data after a PVC delete:** `persistentVolumeReclaimPolicy: Retain`. The PV then becomes `Released` with data intact, and an administrator must recover and rebind it before reuse. Real protection is a backup you have restored at least once: [Recovery boundaries](./learn/storage/recovery-boundaries).

**Redis AOF persistence (`redis-sts.yaml`):** [`redis-sts.yaml`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage3/k8s/apps/redis/redis-sts.yaml) passes split command arguments (`["redis-server", "--appendonly", "yes", "--appendfsync", "everysec", "--save", "60", "100"]`) backed by `redis-data-redis-0` at `/data` (note each flag and value is its own array element; passing `"--appendonly yes"` as one string makes `redis-server` reject it). Prove a key survives Pod replacement:

```bash
kubectl exec -n apollo-airlines-apps redis-0 -- redis-cli SET lab:persist ok
sleep 2
kubectl delete pod -n apollo-airlines-apps redis-0 --wait=true
kubectl wait --for=condition=Ready pod/redis-0 -n apollo-airlines-apps --timeout=60s
kubectl exec -n apollo-airlines-apps redis-0 -- redis-cli GET lab:persist   # "ok"
kubectl exec -n apollo-airlines-apps redis-0 -- redis-cli DEL lab:persist
kubectl exec -n apollo-airlines-apps redis-0 -- redis-cli INFO persistence | grep -E 'aof_enabled|aof_last_write_status'   # aof_enabled:1, aof_last_write_status:ok
```

- **What Redis holds here:** `notifications:queue`, the list `notification` pushes booking events onto. That is why `FLUSHALL` is never a safe "clear the cache" step in Apollo.
- **Why check `INFO persistence`:** a surviving key proves one write reached disk. `aof_last_write_status:ok` says Redis is still writing its log. `err` (for example, a full disk) makes Redis refuse writes.

**PVC deletion data-loss boundary & re-seed recovery:** Scaling `flight-db` to `0`, deleting `pg-data-flight-db-0`, and scaling back to `1` destroys the `Delete`-policy PV; the entrypoint hook recreates empty tables (`0` flights), and you recover seeded rows by re-running `seed-flight-db`:

```bash
kubectl scale statefulset/flight-db -n apollo-airlines-apps --replicas=0
kubectl wait --for=delete pod/flight-db-0 -n apollo-airlines-apps --timeout=90s   # claim is released only after the Pod is gone
kubectl delete pvc pg-data-flight-db-0 -n apollo-airlines-apps --wait=true
kubectl scale statefulset/flight-db -n apollo-airlines-apps --replicas=1
kubectl wait --for=create pod/flight-db-0 -n apollo-airlines-apps --timeout=60s
kubectl wait --for=condition=Ready pod/flight-db-0 -n apollo-airlines-apps --timeout=120s
kubectl exec -n apollo-airlines-apps flight-db-0 -- psql -U postgres -d flight -tAc 'SELECT count(*) FROM flights;'  # 0
kubectl delete job seed-flight-db -n apollo-airlines-apps
kubectl apply -f stages/stage3/k8s/jobs/seed-flight-db.yaml
kubectl wait --for=condition=Complete job/seed-flight-db -n apollo-airlines-apps --timeout=60s
kubectl exec -n apollo-airlines-apps flight-db-0 -- psql -U postgres -d flight -tAc 'SELECT count(*) FROM flights;'  # 186
```

- **Why the extra waits:** scaling to `0` returns before the Pod is gone. A claim deleted while still mounted sits in `Terminating`, and a new Pod created in that window cannot use it. Waiting for the Pod's deletion, then the claim's, avoids the race.
- **Re-seeding is not a restore:** it brings back the demo flights only. A real database (bookings, new users) has to come back from a backup. A plain replay of a `pg-backup` dump into a freshly initialised database fails, because `init.sql` has already created the tables. The full procedure is in [Operate PostgreSQL, Redis and PVCs, Task 3](./operate/postgres-and-pvcs.md#task-3-restore-a-lost-database-in-place).

**Scheduled logical backups (`CronJob/pg-backup`):** [`pg-backup-cronjob.yaml`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage3/k8s/jobs/pg-backup-cronjob.yaml) defines a `1Gi` `pg-backups` PVC and a daily `CronJob` (`schedule: "0 2 * * *"`, `concurrencyPolicy: Forbid`, `serviceAccountName: pg-backup`, `restartPolicy: OnFailure`) that runs `pg_dump` + `gzip` across `identity-db`, `flight-db`, and `booking-db` (pruning after `7` days / keeping the last `5` per database). Because `standard` uses `WaitForFirstConsumer`, `pvc/pg-backups` stays `Pending` until a backup Job Pod schedules. Trigger one manually and watch the PVC bind:

```bash
kubectl get pvc pg-backups -n apollo-airlines-apps            # Pending until first Job schedules
kubectl create job --from=cronjob/pg-backup pg-backup-manual -n apollo-airlines-apps
kubectl wait --for=condition=Complete job/pg-backup-manual -n apollo-airlines-apps --timeout=120s
kubectl get pvc pg-backups -n apollo-airlines-apps            # now Bound (1Gi, ReadWriteOnce)
kubectl logs job/pg-backup-manual -n apollo-airlines-apps     # identity-*.sql.gz, flight-*.sql.gz, booking-*.sql.gz
kubectl delete job pg-backup-manual -n apollo-airlines-apps
```

### PostgreSQL operations & backup/restore rehearsal

Each Stage 3 Postgres StatefulSet (`identity-db-0`, `flight-db-0`, `booking-db-0`) runs `postgres:15-alpine` with `POSTGRES_USER=postgres` and `POSTGRES_PASSWORD=postgres` from `Secret/apollo-airlines-secrets`. Local Unix-socket `kubectl exec` sessions trust `postgres` automatically; TCP connections across the Service (`-h identity-db`) require `PGPASSWORD`.

- **Interactive `psql` inspection & active sessions (`identity-db-0`):**

```bash
kubectl exec -it -n apollo-airlines-apps identity-db-0 -- psql -U postgres -d identity
# Inside psql:
# \l                                                     -- list databases (identity, postgres, ...)
# \dt                                                    -- list tables (users)
# \d users                                               -- columns, types, constraints on users
# SELECT pid, usename, datname, state FROM pg_stat_activity;
# \q
```

- **TCP authentication check + `pg_dump` → restore rehearsal (`identity_restore_test`):**

```bash
# 1) Dump over TCP using PGPASSWORD from Secret/apollo-airlines-secrets
kubectl exec -n apollo-airlines-apps identity-db-0 -- sh -c \
  'PGPASSWORD=postgres pg_dump -h identity-db -U postgres -d identity > /tmp/identity.sql'

# 2) Restore into an isolated scratch database, verify rows, and clean up
kubectl exec -n apollo-airlines-apps identity-db-0 -- sh -c '
  set -e
  export PGPASSWORD=postgres
  psql -h identity-db -U postgres -d postgres -v ON_ERROR_STOP=1 -c "CREATE DATABASE identity_restore_test;"
  psql -h identity-db -U postgres -d identity_restore_test -v ON_ERROR_STOP=1 -f /tmp/identity.sql >/dev/null
  psql -h identity-db -U postgres -d identity_restore_test -tAc "SELECT count(*) FROM users;"
  psql -h identity-db -U postgres -d postgres -v ON_ERROR_STOP=1 -c "DROP DATABASE identity_restore_test;"
  rm -f /tmp/identity.sql
'
# Expected row count output: 2
```

- **Inspect and restore a `.sql.gz` dump from `pvc/pg-backups` (`/backups`):**

Because `pvc/pg-backups` is `ReadWriteOnce`, run a short-lived Pod mounting `pg-backups` after `pg-backup-manual` finishes (so no backup Job holds the claim) to inspect `/backups` and rehearse a gzipped restore into `identity_restore_test`:

```bash
kubectl apply -f - <<'YAML'
apiVersion: v1
kind: Pod
metadata:
  name: pg-restore-rehearsal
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
      command:
        - sh
        - -c
        - |
          set -eu
          ls -lh /backups
          DUMP=$(ls -1t /backups/identity-*.sql.gz | head -n 1)
          psql -h identity-db -U postgres -d postgres -v ON_ERROR_STOP=1 -c "CREATE DATABASE identity_restore_test;"
          gunzip -c "$DUMP" | psql -h identity-db -U postgres -d identity_restore_test -v ON_ERROR_STOP=1 >/dev/null
          echo "Restored users count: $(psql -h identity-db -U postgres -d identity_restore_test -tAc 'SELECT count(*) FROM users;')"
          psql -h identity-db -U postgres -d postgres -v ON_ERROR_STOP=1 -c "DROP DATABASE identity_restore_test;"
      volumeMounts:
        - {name: backup-storage, mountPath: /backups, readOnly: true}
  volumes:
    - name: backup-storage
      persistentVolumeClaim: {claimName: pg-backups}
YAML
kubectl wait --for=jsonpath='{.status.phase}'=Succeeded pod/pg-restore-rehearsal -n apollo-airlines-apps --timeout=90s
kubectl logs -n apollo-airlines-apps pg-restore-rehearsal   # lists /backups/*.sql.gz + "Restored users count: 2"
kubectl delete pod -n apollo-airlines-apps pg-restore-rehearsal
```

- **What this proves and what it does not:** the newest dump decompresses and replays into an empty database, with the expected row count (`users`). It does not recover the live `identity` database. Restoring in place (stop writers, drop and recreate the database, replay, verify, measure lost rows) and copying dumps off the cluster are covered in [Operate PostgreSQL, Redis and PVCs](./operate/postgres-and-pvcs.md#task-3-restore-a-lost-database-in-place). The same runbook covers scaling a StatefulSet, resizing a claim, and Redis backups.

### Step 6: See the two DNS names

```bash
NS=apollo-airlines-apps
R() { kubectl exec -n "$NS" deploy/identity -- getent hosts "$@"; }
kubectl get pod identity-db-0 -n $NS -o jsonpath='{.status.podIP}{"\n"}'
R identity-db                           # the ClusterIP (10.96.x.x)
R identity-db-headless                  # the Pod IP
R identity-db-0.identity-db-headless    # the Pod IP, by Pod name
```

- **What you see:** the normal Service returns its virtual IP. Headless lookups return the ready Pod's IP; compare it with the Pod output. After replacement, the Pod IP can change while the Service IP stays the same. DNS answers may briefly lag because of caching, and an unready Pod is normally omitted.
- **Why this way:** a normal Service load-balances, which is right for clients that don't care which replica answers. A headless Service publishes one record per Pod, so `identity-db-0.identity-db-headless` always means that one Pod. That is what replication and database operators need.
- **What Apollo uses:** the apps connect to `identity-db` (the normal Service), exactly as in Stage 2. The headless Service is there because the StatefulSet's `serviceName` needs it, and for future replicas.
- **Why `getent`:** the identity image (`python:3.12-slim`) has no `nslookup`. Apollo's identity image includes `getent hosts`; other minimal images may need a different DNS tool.
- **Not a replicated database:** scaling to `replicas: 2` would give `identity-db-1` its own claim and its own separate database (tables from the init script, none of `-0`'s rows). A StatefulSet gives identity and storage, not replication.

### Step 7: See that the volume also pins the Pod to a node

```bash
NODE=$(kubectl get pod identity-db-0 -n apollo-airlines-apps -o jsonpath='{.spec.nodeName}')
PV=$(kubectl get pvc pg-data-identity-db-0 -n apollo-airlines-apps -o jsonpath='{.spec.volumeName}')
kubectl get pv "$PV" -o jsonpath='{.spec.nodeAffinity}{"\n"}'

# Prove node pinning on multi-worker kind-apollo11 (skip on single-node kind-apollo11-dev):
kubectl cordon "$NODE"
kubectl delete pod identity-db-0 -n apollo-airlines-apps --wait=true
kubectl get pod identity-db-0 -n apollo-airlines-apps            # Pending
kubectl describe pod identity-db-0 -n apollo-airlines-apps | tail -n 15   # Unschedulable: node unschedulable / volume affinity conflict
kubectl uncordon "$NODE"
kubectl wait --for=condition=Ready pod/identity-db-0 -n apollo-airlines-apps --timeout=60s
```

- **What it means:** a local-path PV can only be used on its node, so the scheduler must put `identity-db-0` there, every time.
- **Why this way:** node affinity keeps the replacement attached to its existing files. When `$NODE` is cordoned, `identity-db-0` stays `Pending` (`Unschedulable`) rather than moving to the second worker because the second worker cannot satisfy `PV.spec.nodeAffinity`. Uncordoning restores scheduling onto `$NODE`. (On single-node `kind-apollo11-dev`, there is no second worker to fail over against, so `verify.sh` skips this `cordon` drill there.)
- **Compared with Stage 2:** an `emptyDir` database could start on any node, because it started empty anyway. Persistence on node-local disk trades freedom of placement for data that stays. Network-attached volumes (EBS, Persistent Disk) can move between nodes; that is a cloud topic for [Stage 9](./stage-9).

### Step 8: Check the edge and the full workflow

```bash
GW=$(kubectl get service -n envoy-gateway-system \
  -l gateway.envoyproxy.io/owning-gateway-name=apollo-gateway \
  -o jsonpath='{.items[0].status.loadBalancer.ingress[0].ip}')
kubectl get secret apollo-tls-secret -n apollo-airlines-apps \
  -o jsonpath='{.data.tls\.crt}' | base64 -d > /tmp/apollo-ca.crt
curl --fail-with-body --show-error --silent --max-time 15 \
  --cacert /tmp/apollo-ca.crt --resolve "identity.apollo.local:443:$GW" \
  -o /dev/null -w 'identity readyz=%{http_code}\n' \
  https://identity.apollo.local/readyz
bash stages/stage3/scripts/verify-tls.sh --context kind-apollo11
bash stages/stage3/scripts/verify.sh --context kind-apollo11
```

- **What you see:** `identity readyz=200` for a successful HTTPS request. `verify-tls.sh` checks trusted HTTPS, hostname rejection, login, populated search, booking, and cancellation. `verify.sh` runs **85 checks** on multi-worker `kind-apollo11` (**83** on single-worker `kind-apollo11-dev`), validating StatefulSets, PVCs, PV `nodeAffinity`, headless DNS, seed counts, booking survival across `booking-db-0` deletion, Redis AOF survival, `wait-for-booking-db` init status, `CronJob/pg-backup` execution, the multi-worker `cordon` proof, and `verify-tls.sh`.
- **Why this way:** `--resolve` directs the hostname to MetalLB's current IP while preserving TLS hostname verification. (On Docker Desktop for macOS/Windows where MetalLB IPs are not host-routable, refer to [Local Gateway and browser access](./labs/local-access) for port-forwarding or containerized verification.) The certificate is read from this installation's Secret, since teardown and reapply can replace it. An HTTP redirect alone would not prove the HTTPS route works.
- **Compared with Stage 2:** the access mechanism is the same, but the verifier now checks storage and a record surviving replacement. The built-in readiness endpoint alone does not prove data survival.
- **Verification scope:** the verifier replaces `booking-db-0`, causing another brief database outage. Its booking check covers Pod replacement with the original volume; it does not prove backup restoration. See [Recovery boundaries](./learn/storage/recovery-boundaries).

## When something looks wrong

| You see | Likely cause | First command |
|---|---|---|
| PVC `Pending`, event "waiting for first consumer" | Normal with `WaitForFirstConsumer` until a Pod uses it | `kubectl describe pvc <name> -n apollo-airlines-apps` |
| PVC `Pending`, `storageclass … not found` / `ProvisioningFailed` | Missing class or provisioning failure; inspect before changing a claim holding data | `kubectl describe pvc <name> -n apollo-airlines-apps`; `kubectl get sc` |
| DB Pod `Pending`, "volume node affinity conflict" | The PV's node is cordoned, drained or gone | `kubectl describe pod <db>-0 -n apollo-airlines-apps` → Events; `kubectl get nodes` |
| PVC stuck `Terminating` | A Pod still mounts it (`pvc-protection`) | `kubectl get pods -n apollo-airlines-apps -l app=<db>` |
| Login fails, `users` table empty | Fresh volume got schema but seed Job didn't rerun | `kubectl get jobs -n apollo-airlines-apps`; `kubectl logs -n apollo-airlines-apps job/seed-identity-db` |
| Pod stuck in `Init:0/1` or `Init:CrashLoopBackOff` | Dependency (`booking-db`) unready or init command failing | `kubectl get pod <pod> -n apollo-airlines-apps -o jsonpath='{.status.initContainerStatuses}'`; `kubectl logs <pod> -n apollo-airlines-apps -c wait-for-booking-db --previous` |
| `seed-*` Job `Failed` or `BackoffLimitExceeded` | Target DB unreachable or SQL error (`ON_ERROR_STOP=1`) | `kubectl get pods -n apollo-airlines-apps -l job-name=seed-flight-db`; `kubectl logs -n apollo-airlines-apps job/seed-flight-db` |
| A new column or table in the init ConfigMap never appears | Init scripts only run on an empty data directory | `kubectl logs -n apollo-airlines-apps <db>-0`; existing DBs need a migration |
| Service `identity-db` has two endpoints | Stage 2's Deployment is still running next to the StatefulSet | `kubectl get deploy,sts -n apollo-airlines-apps` |
| StatefulSet stuck `0/1` | Postgres not starting; check logs before probes | `kubectl logs -n apollo-airlines-apps <db>-0`; `kubectl describe pod -n apollo-airlines-apps <db>-0` |
| Restoring a dump stops at `relation "…" already exists` | The new volume ran `init.sql`; plain dump has no `--clean` | Drop and recreate the database first (or use `pg_restore --clean --if-exists` for `-Fc` dumps): [restore runbook](./operate/postgres-and-pvcs.md#task-3-restore-a-lost-database-in-place) |
| `kubectl patch pvc … storage` → `Forbidden: only dynamically provisioned pvc can be resized…` | kind's `standard` class has `allowVolumeExpansion: false` | [Resize runbook](./operate/postgres-and-pvcs.md#task-7-resize-a-volume) |
| Postgres `No space left on device`, or Redis `aof_last_write_status:err` | The node filesystem is full (local-path does not enforce the 1Gi request) | `kubectl exec -n apollo-airlines-apps <db>-0 -- df -h /var/lib/postgresql/data`; `docker exec <node> df -h /var/local-path-provisioner` |
| `redis-0` `CrashLoopBackOff`, log says `Bad file format reading the append only file` | Corrupt AOF | `kubectl logs -n apollo-airlines-apps redis-0 --previous`, then [repair with `redis-check-aof`](./operate/postgres-and-pvcs.md#repair-a-corrupt-redis-aof) |
| `pg-backup` Job `Failed` and `kubectl logs job/…` finds no Pod | At `BackoffLimitExceeded` the job controller deletes the failed Pod | `kubectl describe job <name> -n apollo-airlines-apps`; re-run with `kubectl logs -f` |

The [troubleshooting page](./troubleshooting) has more. Health queries, capacity checks and repair procedures are in [Operate PostgreSQL, Redis and PVCs](./operate/postgres-and-pvcs.md).

## What this stage does not solve yet

| Limitation you can see now | Why it hurts | Fixed in |
|---|---|---|
| Probes are basic; a slow first start and a hung process look alike | The kubelet can't tell "starting" from "stuck" | [Stage 4](./stage-4): startup, liveness and readiness probes |
| No resource requests or limits; no PodDisruptionBudgets | Placement lacks resource reservations; voluntary disruptions can interrupt service | [Stage 4](./stage-4): requests/limits, PDBs |
| Data lives on one node's disk, one copy | Destruction of that node's storage loses the files | [Stage 9](./stage-9) (planned): cloud volumes |
| No off-cluster backup or verified restore | `pg-backup` `CronJob` writes `.sql.gz` dumps to a node-local `1Gi` PVC, so node loss destroys both DBs and backups | [Stage 9](./stage-9) (planned): Velero |
| Schema changes need a manual migration | Init scripts don't rerun on existing data | Not covered in the verified stages (a hand-written migration Job is practised in the [runbook](./operate/postgres-and-pvcs.md#add-a-column-to-a-live-database)) |
| Dozens of YAML files applied by a script | Repeated values; no environments; no release history | [Stage 5](./stage-5): Helm, Kustomize, Argo CD |
| Any Pod can reach any database | No network rules between namespaces or tiers | Stage 8 (planned): NetworkPolicies |

## The journey so far

| Concern | Launchpad | Ignition | Stage 1 | Stage 2 | **Stage 3** |
|---|---|---|---|---|---|
| Runs on | One Docker host | Three-node kind cluster | Same cluster | Same cluster | Same cluster |
| Unit of deployment | Compose service | Bare Pod | Deployment | Deployment | **Deployment (apps) + StatefulSet (data)** |
| Recovery | `restart:` on one host | None | ReplicaSet replaces Pods | Same | **Same Pod name, same volume** |
| Namespaces | — | `default` | `apollo-airlines` | `apollo-airlines-apps` / `-ui` | Same |
| Service discovery | Docker DNS | Pod IP only | Service + cluster DNS | Cross-namespace DNS names | **+ headless per-Pod names** |
| External access | `ports:` | `kubectl port-forward` | `ClusterIP` + `port-forward` | Envoy Gateway on a MetalLB IP | Same |
| TLS | None | None | None | Wildcard cert at the Gateway | Same |
| Config / secrets | `environment:` | Inline in `pod.yaml` | ConfigMap / Secret | One copy per namespace | Same |
| Data | Named volume | — | `emptyDir` (ephemeral) | `emptyDir` (ephemeral) | **PVC per Pod (local-path, 1Gi)** |
| Schema and seed | `init.sql` mount | — | One Job per DB | One Job per DB | **Entrypoint hook + seed Job + `pg-backup` CronJob** |

The teardown now also audits and removes owned Gateway API, Envoy Gateway and MetalLB cluster resources. If custom resources outside this stage still use those CRDs, it retains the shared definitions and exits with a list of those resources. Inspect that list before continuing; namespace deletion alone is not proof of a clean teardown.

## Clean up

Teardown deletes every database and every dump in `pg-backups`. To keep data, copy it to your laptop first, for example `kubectl exec -n apollo-airlines-apps booking-db-0 -- pg_dump -U postgres -Fc -d booking > booking.dump` (restoring it is covered in the [runbook](./operate/postgres-and-pvcs.md#cronjob-day-to-day-controls-and-off-cluster-copies)).

```bash
bash stages/stage3/scripts/teardown.sh --context kind-apollo11     # deletes the namespaces; PVCs and their PVs go too
kubectl get ns apollo-airlines-apps apollo-airlines-ui envoy-gateway-system metallb-system   # all NotFound
kubectl get pv                             # no apollo claims left
```

Teardown deletes the data. That is intended: the next stage starts from its own snapshot. The kind cluster stays.

## You should now be able to explain

- Why `identity-db-0` comes back with its data when Stage 2's database did not.
- How a StatefulSet's claim template becomes a PVC, a PV and a directory on one node.
- Which operations retain the claim under Apollo's defaults, and why deleting a claim or destroying its backing storage loses files.
- Why the schema runs from `/docker-entrypoint-initdb.d` and the seed runs as a Job, and why a same-Pod `initContainer` waiting on `127.0.0.1` deadlocks whereas `booking`'s `wait-for-booking-db` `initContainer` succeeds against `booking-db-0`.
- Why `pvc/pg-backups` stays `Pending` under `WaitForFirstConsumer` until the `pg-backup` `CronJob` schedules a Job Pod, and why in-cluster node-local backups still do not replace off-cluster DR.
- What a headless Service returns, and why the apps still use the normal one.
- Why node-local storage pins a database Pod to one node when you `cordon` it.

**Next:** [Stage 4: Flight Control briefing](./missions/flight-control) teaches the kubelet to tell "starting" from "stuck" and explains resource reservations and disruption controls. The databases still have one member and node-local storage.

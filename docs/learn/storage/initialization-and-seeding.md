---
title: "Initialization and seeding"
description: "Separate first-start schema creation, repeatable demo data loads, and changes to an existing database."
---

# Initialization and seeding

*Stage 3 · Mission Data*

:::info[What you will learn]
- Separate three distinct database lifecycle operations: **bootstrap** (initial schema), **seed** (baseline dataset), and **migration** (evolving an existing schema safely).
- Explain the exact Kubernetes Pod startup lifecycle that makes a database-bootstrap **initContainer deadlock**, and contrast it with Apollo's working `wait-for-booking-db` initContainer in `booking-dep.yaml`.
- Trace how `postgres:15-alpine`'s `docker-entrypoint.sh` treats an empty `PGDATA` versus a populated `PGDATA`.
- Inspect how Apollo's Stage 3 seed Jobs enforce **strict error handling** (`-v ON_ERROR_STOP=1`, bounded retries) and **SQL idempotency** (`ON CONFLICT ... DO NOTHING`).
- Verify experimentally that editing an init ConfigMap does **not** mutate an already-initialized database.

**Prerequisites:** [StatefulSet storage and operations](./statefulset-storage-and-operations).
:::

## Separating schema bootstrap, baseline seeding, and schema migrations

With persistent volumes attached, a replacement `identity-db-0` Pod reopens its existing tables and rows cleanly. The **very first** `identity-db-0` Pod on a brand-new `1Gi` PVC has the opposite problem: `PGDATA` is completely empty. Before `identity`, `flight`, or `booking` can handle a single HTTP request, the database needs its tables (`users`, `airports`, `flights`, `bookings`) and baseline demo records.

In Stages 1 and 2, a single Init Job created both the schema and the demo rows over the network after the ephemeral database started. Stage 3 separates those responsibilities because **schema creation** belongs to the database's first-boot initialization on a fresh volume, while **baseline seeding** is an external, repeatable, idempotent client operation — and **schema evolution (migrations)** is a third, separate discipline entirely.

| Operation | Trigger | Purpose | Apollo Stage 3 mechanism |
|---|---|---|---|
| **Bootstrap** | Empty `PGDATA` on first boot | Create initial extensions and tables (`users`, `airports`, `flights`, `bookings`) | ConfigMap mounted at `/docker-entrypoint-initdb.d` inside each Postgres StatefulSet |
| **Seed** | Explicit deployment/setup step | Load repeatable demo accounts, 6 airports, and 31 days of flights | Decoupled Kubernetes `Job` (`seed-identity-db`, `seed-flight-db`, `seed-booking-db`) |
| **Migration** | Application/schema version upgrade | Alter existing tables (add columns, indexes, constraints) without losing live rows | Dedicated migration tool (e.g., Flyway, Liquibase, Goose, Alembic) — **not** init scripts |

## Why a self-polling initContainer deadlocks—and when initContainers work

A common first instinct in Kubernetes is to put a `psql` schema-loader in an `initContainer` inside `identity-db-sts.yaml`. That design **always deadlocks** because kubelet runs all `initContainers` sequentially to completion (`exit 0`) *before* starting any regular `containers[]` in the same Pod:

<ComparisonView
  title="Self-Seeding Database vs. initContainer Wait Pattern"
  subtitle="Putting schema-seeding inside a database Pod's own initContainer deadlocks; let Postgres initialize its data directory, while app Pods wait on the Service."
  left={{
    title: "Anti-pattern: initContainer Inside DB Pod",
    badge: "DEADLOCK",
    tone: "danger",
    summary: "initContainers always run to exit 0 strictly before any main container in the same Pod can start.",
    points: [
      {label: "initContainer: load-schema", value: "Polls 127.0.0.1:5432 waiting for Postgres to listen"},
      {label: "main container: postgres", value: "Blocked in PodScheduled/Init waiting for load-schema to exit 0"},
      {label: "Result", value: "Circular wait forever — Pod stays stuck at Init:0/1"},
    ],
    verdict: "An initContainer can never talk to its own Pod's main application container.",
  }}
  right={{
    title: "Apollo Stage 3 Pattern: Split Lifecycle",
    badge: "WORKS CLEANLY",
    tone: "workload",
    summary: "Database Pods initialize on first empty boot; application Pods gate startup on the external Service.",
    points: [
      {label: "booking-db-0 Pod", value: "docker-entrypoint.sh checks PGDATA; if empty runs initdb + temp postgres + /docker-entrypoint-initdb.d/*.sql -> exec postgres :5432"},
      {label: "booking App Pod initContainer", value: "wait-for-booking-db runs pg_isready -h booking-db:5432 across the Service"},
      {label: "booking Main Container", value: "Starts cleanly after wait-for-booking-db exits 0"},
    ],
    verdict: "Clean dependency ordering across Pods without coupling app and DB inside one Pod.",
  }}
/>

Notice the critical distinction demonstrated in Stage 3:
- An `initContainer` **inside `booking-db-0`** waiting on `127.0.0.1:5432` deadlocks against its own main container.
- An `initContainer` **inside the `booking` application Pod** (`wait-for-booking-db` in `stages/stage3/k8s/apps/booking/booking-dep.yaml`) polling the **external** `booking-db:5432` Service works cleanly — it delays starting the Go API binary until the separate database Pod accepts connections.

### How `postgres:15-alpine`'s `docker-entrypoint.sh` bootstraps a fresh volume

The official PostgreSQL image avoids the deadlock inside the single `postgres` container:

1. **Inspect `PGDATA`:** On container startup, `docker-entrypoint.sh` checks whether `$PGDATA/PG_VERSION` already exists.
2. **Fresh volume path:** If `PGDATA` is empty, the script runs `initdb`, starts a temporary local-only PostgreSQL server (listening on Unix socket only — not accepting remote TCP traffic yet), executes every `.sql` and `.sh` file in `/docker-entrypoint-initdb.d/` in lexicographical order, shuts down the temporary server, and `exec`s the real network-listening `postgres` process.
3. **Existing volume path:** On every subsequent Pod restart or replacement against the populated PVC, the script logs:
   ```text
   PostgreSQL database directory appears to contain a database; Skipping initialization
   ```
   and immediately `exec`s `postgres`. Files in `/docker-entrypoint-initdb.d/` are completely ignored.

Because `/docker-entrypoint-initdb.d/` never runs again on a populated PVC, **updating `identity-db-init-script` and restarting `identity-db-0` will never add a column or alter a table**. Existing databases must be evolved with versioned schema migrations tracked in a metadata table.

## What /docker-entrypoint-initdb.d, initContainers, and seed Jobs do NOT do

| Mechanism | What it does | What it does **NOT** do |
|---|---|---|
| **`/docker-entrypoint-initdb.d/` ConfigMap** | Runs `.sql`/`.sh` files once during `initdb` when `$PGDATA/PG_VERSION` does not exist yet | Does **not** re-run on Pod restarts against a populated PVC, and does **not** perform schema migrations |
| **`pg_isready`** | Verifies PostgreSQL is accepting TCP connections (`exit 0`) | Does **not** prove tables exist, rows are seeded, or migrations succeeded |
| **`initContainers` (`wait-for-booking-db`)** | Runs sequentially to completion (`exit 0`) before kubelet starts main `containers[]` | Does **not** run concurrently with the Pod's own main container (polling `127.0.0.1:5432` inside the DB Pod deadlocks) |
| **Kubernetes `Job` (`seed-*-db`)** | Runs a bounded, retryable pod-to-completion (`backoffLimit: 3`, `restartPolicy: OnFailure`) | Does **not** make SQL idempotent on its own—idempotency requires `ON CONFLICT ... DO NOTHING` in SQL |

## Walking through Apollo's ConfigMaps, seed Jobs, and wait-for-booking-db

Inspect the `initContainers` and `Job` schema fields directly against the cluster API and preview `seed-identity-db.yaml` with `--dry-run=client`:

```bash
kubectl explain pod.spec.initContainers
kubectl explain job.spec.backoffLimit
kubectl explain job.spec.template.spec.restartPolicy
kubectl apply --dry-run=client -f stages/stage3/k8s/jobs/seed-identity-db.yaml -o yaml | head -n 25
```

### 1. Schema bootstrap ConfigMap and mount (`identity-db`)

```yaml
# Excerpt from stages/stage3/k8s/apps/identity-db/identity-db-init-script.yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: identity-db-init-script
  namespace: apollo-airlines-apps
data:
  init.sql: |
    CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

    CREATE TABLE IF NOT EXISTS users (
        id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        email            VARCHAR(255) UNIQUE NOT NULL,
        password_hash    VARCHAR(255) NOT NULL,
        first_name       VARCHAR(100),
        last_name        VARCHAR(100),
        passport_number  VARCHAR(50),
        loyalty_tier     VARCHAR(20) DEFAULT 'STANDARD',
        role             VARCHAR(20) DEFAULT 'PASSENGER',
        is_active        BOOLEAN DEFAULT TRUE,
        created_at       TIMESTAMP DEFAULT NOW(),
        updated_at       TIMESTAMP DEFAULT NOW()
    );
```

In `identity-db-sts.yaml`, this ConfigMap is mounted read-only at `/docker-entrypoint-initdb.d`, while `pg-data` is mounted at `/var/lib/postgresql/data` with `PGDATA=/var/lib/postgresql/data/pgdata`. To practice wiring `PGDATA` and mounting `booking-db-init-script` at `/docker-entrypoint-initdb.d` before deploying Stage 3, see `learner-work/stage3/` (`bash learner-work/stage3/check.sh`).

### 2. Bounded, strict, idempotent seed Job (`seed-identity-db.yaml`)

```yaml
# stages/stage3/k8s/jobs/seed-identity-db.yaml
apiVersion: batch/v1
kind: Job
metadata:
  name: seed-identity-db
  namespace: apollo-airlines-apps
spec:
  # Cap retries so a broken SQL script fails visibly instead of looping forever
  backoffLimit: 3
  template:
    metadata:
      labels:
        app: seed-identity-db
    spec:
      serviceAccountName: init-identity-db
      restartPolicy: OnFailure
      containers:
        - name: seed
          image: postgres:15-alpine
          command:
            - sh
            - -c
            - |
              set -eu
              attempt=0
              # Bounded readiness wait (30 * 2s = 60s max) against the DB Service
              until pg_isready -h identity-db -U postgres; do
                attempt=$((attempt + 1))
                if [ "${attempt}" -ge 30 ]; then
                  echo "identity-db did not become ready" >&2
                  exit 1
                fi
                echo "Waiting for identity-db... (${attempt}/30)"
                sleep 2
              done
              # ON_ERROR_STOP=1 forces psql to exit non-zero on ANY SQL error
              psql -h identity-db -U postgres -d identity -v ON_ERROR_STOP=1 -f /init/seed.sql
              echo "identity DB seeded"
          env:
            - name: PGPASSWORD
              valueFrom:
                secretKeyRef:
                  name: apollo-airlines-secrets
                  key: POSTGRES_PASSWORD
          volumeMounts:
            - name: seed-script
              mountPath: /init
      volumes:
        - name: seed-script
          configMap:
            name: identity-db-seed
```

### 3. Conflict keys that make Apollo's seeds idempotent

A Kubernetes `Job` does **not** make SQL idempotent — the SQL itself must declare how to handle existing keys:

| Seed Job | Database | Conflict clause | Behavior on re-run |
|---|---|---|---|
| `seed-identity-db` | `identity-db` | `ON CONFLICT (id) DO NOTHING` | Preserves existing admin/passenger rows without error |
| `seed-flight-db` | `flight-db` | `ON CONFLICT (code) DO NOTHING` (airports) & `ON CONFLICT (flight_number, departure_time) DO NOTHING` (flights) | Preserves existing 6 airports & scheduled flights; inserts newly rolling `CURRENT_DATE + 0..30` days (186 rows) |
| `seed-booking-db` | `booking-db` | None (`SELECT 1;`) | Uniform smoke check; bookings are strictly runtime passenger data |

*(Note on `stages/stage3/k8s/jobs/flight-db-seed.yaml`: PostgreSQL 15.18's `psql` rejects `TIME f.dep_time` with `syntax error at or near "f"`, so the seed query uses explicit `f.dep_time::time` and `f.arr_time::time` casts—documented in `stages/stage3/README.md`.)*

### 4. Contrasting working `initContainer` (`booking-dep.yaml`)

```yaml
# Excerpt from stages/stage3/k8s/apps/booking/booking-dep.yaml
      initContainers:
        - name: wait-for-booking-db
          image: postgres:15-alpine
          imagePullPolicy: IfNotPresent
          command:
            - sh
            - -c
            - |
              # Polls the EXTERNAL booking-db Service — no deadlock
              until pg_isready -h booking-db -p 5432 -U postgres; do
                echo "Waiting for booking-db:5432..."
                sleep 2
              done
```

## Lab: prove initdb skips existing data while seed Jobs stay idempotent

### 1. Inspect entrypoint logs, tables, seed Jobs, and `booking` initContainer

```bash
kubectl get jobs -n apollo-airlines-apps
kubectl exec -n apollo-airlines-apps identity-db-0 -- psql -U postgres -d identity -c '\dt'
kubectl exec -n apollo-airlines-apps flight-db-0 -- psql -U postgres -d flight -tAc "SELECT count(*) FROM flights;"
kubectl get pods -n apollo-airlines-apps -l app=booking \
  -o custom-columns=POD:.metadata.name,INIT:.status.initContainerStatuses[0].name,EXIT:.status.initContainerStatuses[0].state.terminated.exitCode
```

Expected output:

```text
NAME               STATUS     COMPLETIONS   DURATION   AGE
seed-booking-db    Complete   1/1           4s         12m
seed-flight-db     Complete   1/1           5s         12m
seed-identity-db   Complete   1/1           4s         12m

         List of relations
 Schema | Name  | Type  |  Owner
--------+-------+-------+----------
 public | users | table | postgres
(1 row)

186

POD                        INIT                  EXIT
booking-6c8f7d9b4a-k2p9x   wait-for-booking-db   0
booking-6c8f7d9b4a-m4q7z   wait-for-booking-db   0
```

### 2. Break / Experiment: prove `/docker-entrypoint-initdb.d` skips on populated `PGDATA` and seed Jobs are idempotent

First, delete `identity-db-0` and inspect its startup logs to prove PostgreSQL skips `/docker-entrypoint-initdb.d/`:

```bash
kubectl delete pod identity-db-0 -n apollo-airlines-apps
kubectl wait --for=condition=Ready pod/identity-db-0 -n apollo-airlines-apps --timeout=60s
kubectl logs identity-db-0 -n apollo-airlines-apps | grep -i "Skipping initialization"
```

Expected output:

```text
PostgreSQL database directory appears to contain a database; Skipping initialization
```

Second, re-run `seed-identity-db` and verify that the user count stays at `2` with exit status `Complete 1/1`:

```bash
kubectl delete job seed-identity-db -n apollo-airlines-apps
kubectl apply -f stages/stage3/k8s/jobs/seed-identity-db.yaml
kubectl wait --for=condition=Complete job/seed-identity-db -n apollo-airlines-apps --timeout=60s
kubectl exec -n apollo-airlines-apps identity-db-0 -- psql -U postgres -d identity -tAc "SELECT count(*) FROM users;"
```

Expected output:

```text
job.batch/seed-identity-db created
job.batch/seed-identity-db condition met
2
```

### 3. Recover / Verify clean state

Because both experiments are non-destructive and idempotent, all 3 seed Jobs remain `Complete 1/1` and `users` retains its exact 2 rows without duplicates.

## Diagnosing Init:0/1 deadlocks and silent seed failures

| Symptom | Root cause | Diagnostic command | Fix |
|---|---|---|---|
| DB Pod stuck in `Init:0/1` forever | Someone added an `initContainer` inside the DB Pod polling `127.0.0.1:5432` | `kubectl describe pod <db>-0 -n apollo-airlines-apps` & `kubectl logs <db>-0 -n apollo-airlines-apps -c <init>` | Remove self-polling initContainer; use `/docker-entrypoint-initdb.d` for first-boot schema |
| Seed Job reports `Complete 1/1` despite broken SQL syntax | `psql` invoked without `-v ON_ERROR_STOP=1` (default `psql` continues past errors and exits `0`) | `kubectl logs job/seed-<name> -n apollo-airlines-apps` | Always pass `-v ON_ERROR_STOP=1` to `psql` in automation Jobs |
| Edited `identity-db-init-script` ConfigMap, restarted Pod, new column missing | `PGDATA` is already populated, so `docker-entrypoint.sh` skipped `/docker-entrypoint-initdb.d/` | `kubectl logs identity-db-0 -n apollo-airlines-apps \| grep Skipping` | Apply an explicit SQL migration (`ALTER TABLE ...`) via a migration tool; never rely on init scripts for existing DBs |
| Seed Job fails with `relation "users" does not exist` | `pg_isready` returned `0` while database was reachable, or wrong `POSTGRES_DB` / unmounted init ConfigMap | `kubectl exec -n apollo-airlines-apps identity-db-0 -- psql -U postgres -d identity -c '\dt'` | Verify `init-script` ConfigMap mount and `POSTGRES_DB` match the seed Job's `-d` flag |

## Initialization and migration misconceptions

- **“`pg_isready` returning Ready proves the schema and seed data exist.”** False. `pg_isready` only checks whether PostgreSQL is accepting TCP connections. It does not check whether `users` or `bookings` tables exist.
- **“Updating the `identity-db-init-script` ConfigMap migrates existing databases on the next Pod restart.”** False. `docker-entrypoint.sh` runs `/docker-entrypoint-initdb.d/` **only** when `PGDATA` is empty.
- **“Seeing the 2 demo users and 186 flights after an incident proves data recovery worked.”** False. Those rows can be regenerated by `seed-identity-db` and `seed-flight-db` on a brand-new blank volume. Only runtime data (such as a passenger booking in `booking-db`) proves persistence or recovery.

## Check your understanding

<details>
<summary>1. Why does `wait-for-booking-db` succeed as an `initContainer` in `booking-dep.yaml`, whereas a similar `initContainer` inside `booking-db-sts.yaml` deadlocks?</summary>

In `booking-dep.yaml`, `wait-for-booking-db` polls the separate `booking-db:5432` Service backed by another Pod (`booking-db-0`), which starts independently. Inside `booking-db-sts.yaml`, an `initContainer` polling `127.0.0.1:5432` waits for the `postgres` main container in the **same** Pod, while kubelet refuses to start `postgres` until the `initContainer` exits `0` — a circular deadlock.

</details>

<details>
<summary>2. You add a `phone_number` column to `identity-db-init-script.yaml`, run `kubectl apply`, and restart `identity-db-0`. Why does `SELECT phone_number FROM users;` fail with `column "phone_number" does not exist`?</summary>

Because `pg-data-identity-db-0` already contains an initialized `PGDATA` directory. On restart, `docker-entrypoint.sh` logs `Skipping initialization` and never re-runs `/docker-entrypoint-initdb.d/init.sql`. Modifying an existing schema requires a dedicated schema migration.

</details>

<details>
<summary>3. If someone changes `admin@apolloairlines.com`'s loyalty tier from `PLATINUM` to `GOLD` at runtime and `seed-identity-db` is re-run later, does the seed Job overwrite it back to `PLATINUM`?</summary>

No. `identity-db-seed.yaml` uses `ON CONFLICT (id) DO NOTHING`. When the primary key `id` already exists, PostgreSQL skips the insert entirely, preserving the runtime modification.

</details>

## Next

[Recovery boundaries](./recovery-boundaries) draws the hard line between Pod-replacement persistence, cluster availability, replication, and real backups — and walks through Stage 3's `pg-backup` CronJob and a safe `pg_dump` restore rehearsal.

## References

- [Official PostgreSQL Docker Image: Initialization Scripts](https://hub.docker.com/_/postgres)
- [PostgreSQL 15 `pg_isready` Documentation](https://www.postgresql.org/docs/15/app-pg-isready.html)
- [Kubernetes Init Containers](https://kubernetes.io/docs/concepts/workloads/pods/init-containers/)

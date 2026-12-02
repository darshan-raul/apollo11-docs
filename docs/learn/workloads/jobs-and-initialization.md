---
title: "Jobs and initialization"
description: "Why schema and seed work run as Jobs, how flight-init-configmap seeds 186 rows, and why idempotency is required."
---

# Jobs and initialization

*Stage 1 · Liftoff*

:::info[What you will learn]
By the end of this chapter, you will be able to:
- Explain why database schema creation and seeding belong in a **`batch/v1` Job** rather than inside an application Deployment's startup path.
- Contrast `Deployment` reconciliation (keep N replicas running forever) with `Job` reconciliation (reach `completions` successful exits within `backoffLimit` retries).
- Design **idempotent**, **strict** initialization scripts (`ON_ERROR_STOP=1`, `CREATE TABLE IF NOT EXISTS`, `ON CONFLICT DO NOTHING`) that survive retries and re-runs without corrupting data.
- Inspect Job schema fields with `kubectl explain`, scaffold Jobs with `--dry-run=client -o yaml`, verify Stage 1's **186** seeded flight rows, and trigger `BackoffLimitExceeded`.
:::

## Why schema migrations fail inside a Deployment

A newly started `booking-db` PostgreSQL container has an empty `booking` database with zero tables. Before `booking` can insert a passenger reservation, the `bookings` table must exist; before `search` can list routes, `flight-db` needs its `airports` and `flights` tables and 186 seed rows.

If you embed `CREATE TABLE` and seed `INSERT` statements inside `booking`'s startup code, three operational failures appear immediately:

1. **Concurrent race conditions:** `booking` runs `replicas: 2`. Both Pods start simultaneously and race to execute DDL/seed statements against `booking-db`, causing lock contention or duplicate-key crashes.
2. **Conflated failure signals:** A SQL syntax bug or permission error manifests as a `CrashLoopBackOff` on the HTTP API Deployment instead of an explicit migration failure.
3. **Wrong lifecycle semantics:** A `Deployment` requires `restartPolicy: Always`—it expects processes to run forever. If a container exits `0`, the kubelet treats that exit as an unexpected termination and restarts it in an infinite loop.

Finite, one-shot work requires a workload controller whose goal is **completion**, not perpetual uptime: the Kubernetes **`Job`**.

---

## How `batch/v1` Jobs reconcile to completion

A `Job` controller creates one or more Pods and tracks their exit codes until `spec.completions` (default `1`) Pods terminate with exit code `0`.

| Property | `apps/v1` Deployment | `batch/v1` Job |
|---|---|---|
| Reconciliation goal | Maintain `spec.replicas` running Pods indefinitely | Reach `spec.completions` Pods with exit code `0` |
| Allowed `restartPolicy` | `Always` only | `OnFailure` or `Never` |
| Container exits `0` | Treated as abnormal; kubelet restarts container | Counted as a success; Job transitions to `Complete` |
| Container exits non-zero | Restarted forever with exponential backoff | Retried up to `spec.backoffLimit` (Stage 1 uses `3`), then Job transitions to `Failed` (`BackoffLimitExceeded`) |
| Template mutability | Mutable (triggers rolling update) | **Immutable**—to re-run a Job, you must delete and recreate it |

<FlowStepper
  title="Kubernetes Job Finite Lifecycle (completions=1, backoffLimit=3)"
  subtitle="Unlike Deployments that restart exited containers forever, Jobs run finite tasks to Complete—or stop at Failed after backoffLimit retries."
  viewBox="0 0 900 310"
  nodes={[
    {id: "active", label: "Job Active", sublabel: "completions=1 · backoffLimit=3", x: 24, y: 120, width: 196, height: 58, tone: "control"},
    {id: "pod", label: "Pod Running", sublabel: "psql -v ON_ERROR_STOP=1", x: 280, y: 120, width: 196, height: 58, tone: "workload"},
    {id: "retry", label: "Retry Check", sublabel: "Exponential backoff (10s, 20s...)", x: 280, y: 224, width: 196, height: 54, tone: "warn"},
    {id: "done", label: "Job Complete", sublabel: "Exit 0 · condition=Complete", x: 588, y: 66, width: 246, height: 58, tone: "data"},
    {id: "fail", label: "Job Failed", sublabel: "BackoffLimitExceeded (>3)", x: 588, y: 204, width: 246, height: 58, tone: "danger"}
  ]}
  edges={[
    {id: "e1", from: "active", to: "pod", label: "Creates Pod"},
    {id: "e2", from: "pod", to: "done", label: "Exit 0"},
    {id: "e3", from: "pod", to: "retry", label: "Exit != 0"},
    {id: "e4", from: "retry", to: "pod", label: "<= backoffLimit", dashed: true},
    {id: "e5", from: "retry", to: "fail", label: "> backoffLimit"}
  ]}
  steps={[
    {
      badge: "Step 1 · Create Pod",
      title: "Job controller marks Job Active and creates one init Pod",
      description: "Stage 1's init-booking-db Job sets completions=1, backoffLimit=3, and restartPolicy=Never, preserving failed Pod logs.",
      activeNodes: ["active", "pod"],
      activeEdges: ["e1"]
    },
    {
      badge: "Step 2 · Success Path",
      title: "Container exits 0 → Job transitions to Complete",
      description: "Once psql -v ON_ERROR_STOP=1 seeds the schema cleanly and exits 0, the Pod becomes Succeeded and the Job stops forever.",
      activeNodes: ["pod", "done"],
      activeEdges: ["e2"]
    },
    {
      badge: "Step 3 · Bounded Retry",
      title: "Non-zero exit triggers exponential backoff retry",
      description: "If Postgres isn't ready yet and the Job exits non-zero, the controller waits with exponential backoff and schedules a fresh retry Pod (up to backoffLimit=3).",
      activeNodes: ["pod", "retry"],
      activeEdges: ["e3", "e4"]
    },
    {
      badge: "Step 4 · Hard Stop",
      title: "Exceeding backoffLimit marks Job Failed (BackoffLimitExceeded)",
      description: "After 3 failed retries, the Job gives up instead of burning CPU in an infinite CrashLoopBackOff—requiring manual delete + reapply to rerun.",
      activeNodes: ["retry", "fail"],
      activeEdges: ["e5"]
    }
  ]}
/>

### `restartPolicy: Never` vs. `restartPolicy: OnFailure`

Stage 1's `init-booking-db`, `init-flight-db`, and `init-identity-db` Jobs all set `restartPolicy: Never`:
- With **`Never`**, each failed attempt leaves its terminated Pod behind (until cleaned up) and the Job controller schedules a fresh Pod for the next retry. This preserves logs from every failed attempt (`kubectl logs <failed-pod>`) and lets the scheduler place the retry on a different node if a node-level issue caused the failure.
- With **`OnFailure`**, the kubelet restarts the container in-place inside the same Pod, keeping the Pod count lower but overwriting earlier container logs after two attempts.

---

## Sequencing without `depends_on`: `apply.sh`, `pg_isready`, and `ON_ERROR_STOP`

Docker Compose lets you write `depends_on: [booking-db]`. Kubernetes intentionally has no cross-workload `depends_on`: controllers reconcile independently toward desired state.

- For **long-running Deployments** (`booking`), simultaneous startup works fine: `booking` fails `/readyz` until `booking-db` answers, keeping unready Pods out of the `EndpointSlice` ([Services and readiness](./services-and-readiness)).
- For **finite Jobs** (`init-booking-db`), starting before `booking-db` is listening can burn through `backoffLimit: 3` and permanently mark the Job `Failed`.

Apollo11 layers ordering only where necessary:

| Layer | Ordering mechanism in Apollo11 |
|---|---|
| **Stage 1–4 `apply.sh`** | Applies config → applies infra Deployments → waits for `rollout status` → deletes/applies init Jobs → waits for `condition=Complete` → applies app Deployments |
| **Inside each init Job** | Bounded `pg_isready` loop (`attempt < 30`, `sleep 2`) waits up to 60 seconds before running `psql` |
| **Inside `psql`** | `-v ON_ERROR_STOP=1` forces `psql` to exit non-zero on the first SQL error instead of printing a warning and exiting `0` |
| **Inside app Pods** | `readinessProbe` (`/readyz`) withholds traffic until downstream databases are reachable |

:::warning[A Job never blocks a Deployment]
Applying `init-booking-db.yaml` and `booking-dep.yaml` together does **not** make Kubernetes hold `booking` until `init-booking-db` completes. Your orchestration script (`apply.sh`) or CD pipeline must explicitly wait for `kubectl wait --for=condition=Complete job/init-booking-db`.
:::

---

## What a `Complete` Job does NOT guarantee

| Mechanism | What it DOES | What it does NOT do |
|---|---|---|
| **`Job` status `Complete`** | Records that `spec.completions` Pods exited with code `0` when the Job ran | Does **not** guarantee tables still exist later if `booking-db` replaces its `emptyDir` Pod, and does **not** re-run automatically when ConfigMaps change |
| **Applying a `Job` manifest** | Submits a run-to-completion controller object to `kube-apiserver` | Does **not** block `Deployment` manifests applied in the same directory or batch |
| **`psql -f /init/init.sql`** | Executes SQL statements in order | Does **not** fail on SQL errors unless `-v ON_ERROR_STOP=1` is passed (without it, broken SQL can exit `0` and mark the Job `Complete`) |
| **`Job.spec.template`** | Defines the Pod template for Job attempts | Does **not** allow in-place edits via `kubectl apply` (it is immutable; delete and recreate the Job to rerun) |

### Idempotency across retries and reruns

Because a Job can be retried after a transient network blip—or re-executed manually after a database restart—every initialization script must be **idempotent**: executing it $N$ times produces the exact same database state as executing it once.

| SQL Operation | Non-idempotent (breaks on retry) | Idempotent (Stage 1 pattern) |
|---|---|---|
| Table creation | `CREATE TABLE bookings (...);` | `CREATE TABLE IF NOT EXISTS bookings (...);` |
| Extension setup | `CREATE EXTENSION "uuid-ossp";` | `CREATE EXTENSION IF NOT EXISTS "uuid-ossp";` |
| Seed inserts (`flight-db`) | `INSERT INTO airports VALUES (...);` | `INSERT INTO airports (...) VALUES (...) ON CONFLICT (code) DO NOTHING;` |
| Uniqueness guard (`flight-db`) | No unique constraint (duplicates rows on rerun) | `UNIQUE (flight_number, departure_time)` + `ON CONFLICT DO NOTHING` |

---

## Reading `init-booking-db.yaml`, `flight-init-configmap.yaml`, and Job fields

### `stages/stage1/k8s/jobs/init-booking-db.yaml`

```yaml
apiVersion: batch/v1
kind: Job
metadata:
  name: init-booking-db
  namespace: apollo-airlines
spec:
  backoffLimit: 3                      # Retry at most 3 times before marking Job Failed
  template:
    metadata:
      labels:
        app: init-booking-db
    spec:
      serviceAccountName: init-booking-db   # Dedicated SA with automountServiceAccountToken: false
      containers:
        - name: init
          image: postgres:15-alpine
          command:
            - sh
            - -c
            - |
              set -eu                  # Fail fast on any command error or unset variable
              attempt=0
              until pg_isready -h booking-db -U postgres; do
                attempt=$((attempt + 1))
                if [ "${attempt}" -ge 30 ]; then
                  echo "booking-db did not become ready" >&2
                  exit 1               # Bounded wait: fail after ~60s instead of hanging forever
                fi
                echo "Waiting for booking-db... (${attempt}/30)"
                sleep 2
              done
              # ON_ERROR_STOP=1 ensures any SQL error exits non-zero instead of silently passing
              psql -v ON_ERROR_STOP=1 -h booking-db -U postgres -d booking -f /init/init.sql
              echo "booking DB init done"
          env:
            - name: PGPASSWORD
              valueFrom:
                secretKeyRef:
                  name: apollo-airlines-secrets
                  key: POSTGRES_PASSWORD
          volumeMounts:
            - name: init-script        # Mounts init.sql from ConfigMap booking-init-script
              mountPath: /init
      volumes:
        - name: init-script
          configMap:
            name: booking-init-script
      restartPolicy: Never             # Preserve failed Pods/logs; create new Pod per retry
```

### `stages/stage1/k8s/jobs/init-flight-db.yaml` & `flight-init-configmap.yaml`

`init-flight-db.yaml` uses the exact same bounded `pg_isready` + `ON_ERROR_STOP=1` wrapper against `flight-db` (`-d flight`), mounting `ConfigMap/flight-init-script`. Notice how `flight-init-configmap.yaml` seeds 6 airports and **186** scheduled flights (6 routes × 31 days via `generate_series(0, 30)`) idempotently:

```yaml
# stages/stage1/k8s/jobs/flight-init-configmap.yaml (lines 18-63, excerpt)
    CREATE TABLE IF NOT EXISTS flights (
        id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        flight_number    VARCHAR(20) NOT NULL,
        origin           VARCHAR(5) REFERENCES airports(code),
        destination      VARCHAR(5) REFERENCES airports(code),
        departure_time   TIMESTAMP NOT NULL,
        arrival_time     TIMESTAMP NOT NULL,
        total_capacity   INT NOT NULL,
        available_seats  INT NOT NULL,
        status           VARCHAR(20) DEFAULT 'SCHEDULED',
        created_at       TIMESTAMP DEFAULT NOW(),
        updated_at       TIMESTAMP DEFAULT NOW(),
        UNIQUE (flight_number, departure_time)
    );
    ...
    FROM (VALUES
        ('AA101', 'BOM', 'SIN', '08:00:00'::time, '14:30:00'::time, 180),
        ('AA102', 'SIN', 'BOM', '20:00:00'::time, '23:30:00'::time, 180),
        ('AA201', 'DEL', 'DXB', '09:30:00'::time, '13:00:00'::time, 220),
        ('AA202', 'DXB', 'DEL', '22:00:00'::time, '02:30:00'::time, 220),
        ('AA301', 'BOM', 'LHR', '01:00:00'::time, '10:00:00'::time, 300),
        ('AA401', 'DEL', 'JFK', '02:00:00'::time, '14:00:00'::time, 280)
    ) AS f(flight_number, origin, destination, dep_time, arr_time, total_capacity)
    CROSS JOIN generate_series(0, 30) AS n
    ON CONFLICT (flight_number, departure_time) DO NOTHING;
```

### Schema discovery and scaffolding with `kubectl explain`

```bash
kubectl explain job.spec.backoffLimit
kubectl explain job.spec.template.spec.restartPolicy
kubectl create job demo --image=postgres:15-alpine --dry-run=client -o yaml -- echo ok
```

Realistic output (excerpt):

```text
GROUP:      batch
KIND:       Job
VERSION:    v1
FIELD:      backoffLimit <integer>
DESCRIPTION:
    Specifies the number of retries before marking this job failed. Defaults to 6

apiVersion: batch/v1
kind: Job
metadata:
  name: demo
spec:
  template:
    spec:
      containers:
      - command:
        - echo
        - ok
        image: postgres:15-alpine
        name: demo
      restartPolicy: Never
```

---

## Lab: inspect 186 seeded flights, trigger `BackoffLimitExceeded`, and prove idempotent rerun

### 1. Inspect the completed Jobs, logs, and seeded database rows

Verify three independent pieces of evidence: Job status, Pod logs, and the actual Postgres rows:

```bash
# 1. Check Job completion status
kubectl get jobs -n apollo-airlines

# 2. Read the init-booking-db Pod logs
kubectl logs -n apollo-airlines -l app=init-booking-db

# 3. Verify booking-db table and flight-db seeded row count (6 routes x 31 days = 186)
kubectl exec -n apollo-airlines deploy/booking-db -- \
  psql -U postgres -d booking -c '\dt'
kubectl exec -n apollo-airlines deploy/flight-db -- \
  psql -U postgres -d flight -tAc 'SELECT count(*) FROM flights;'
```

Expected output:

```text
NAME               STATUS     COMPLETIONS   DURATION   AGE
init-booking-db    Complete   1/1           4s         15m
init-flight-db     Complete   1/1           5s         15m
init-identity-db   Complete   1/1           4s         15m

booking-db:5432 - accepting connections
CREATE EXTENSION
CREATE TABLE
booking DB init done

             List of relations
 Schema |   Name   | Type  |  Owner
--------+----------+-------+----------
 public | bookings | table | postgres
(1 row)

186
```

### 2. Break: observe `BackoffLimitExceeded` with a failing Job

Create a temporary Job with `backoffLimit: 1` that tries to run invalid SQL with `ON_ERROR_STOP=1` (no existing Apollo resources are touched):

```bash
kubectl apply -n apollo-airlines -f - <<'EOF'
apiVersion: batch/v1
kind: Job
metadata:
  name: bad-migration-demo
spec:
  backoffLimit: 1
  template:
    spec:
      serviceAccountName: init-booking-db
      restartPolicy: Never
      containers:
        - name: bad-sql
          image: postgres:15-alpine
          env:
            - name: PGPASSWORD
              valueFrom:
                secretKeyRef:
                  name: apollo-airlines-secrets
                  key: POSTGRES_PASSWORD
          command:
            - sh
            - -c
            - psql -v ON_ERROR_STOP=1 -h booking-db -U postgres -d booking -c "SELECT * FROM nonexistent_table;"
EOF
```

Wait ~15 seconds, then inspect the Job and its Pods:

```bash
kubectl get job bad-migration-demo -n apollo-airlines
kubectl get pods -n apollo-airlines -l job-name=bad-migration-demo
kubectl describe job bad-migration-demo -n apollo-airlines | tail -n 10
```

Expected output:

```text
NAME                 STATUS   COMPLETIONS   DURATION   AGE
bad-migration-demo   Failed   0/1           14s        22s

NAME                       READY   STATUS   RESTARTS   AGE
bad-migration-demo-4n8xz   0/1     Error    0          22s
bad-migration-demo-9p2kq   0/1     Error    0          12s

Events:
  Type     Reason                Age   From            Message
  ----     ------                ----  ----            -------
  Normal   SuccessfulCreate      22s   job-controller  Created pod: bad-migration-demo-4n8xz
  Normal   SuccessfulCreate      12s   job-controller  Created pod: bad-migration-demo-9p2kq
  Warning  BackoffLimitExceeded  8s    job-controller  Job has reached the specified backoff limit
```

Because `restartPolicy: Never` was set, both failed Pods remain inspectable (`kubectl logs bad-migration-demo-4n8xz -n apollo-airlines`), and the Job stopped after 2 total attempts (initial attempt + 1 retry).

### 3. Recover: clean up and prove idempotent re-execution of `init-flight-db`

Delete the demo Job, then delete and re-apply `init-flight-db` to prove it is safe to run a second time without duplicating any of the 186 flight rows:

```bash
kubectl delete job bad-migration-demo -n apollo-airlines

# Re-run init-flight-db (Job spec is immutable, so delete first)
kubectl delete job init-flight-db -n apollo-airlines
kubectl apply -f stages/stage1/k8s/jobs/init-flight-db.yaml
kubectl wait --for=condition=Complete job/init-flight-db -n apollo-airlines --timeout=60s

# Prove count remains exactly 186
kubectl exec -n apollo-airlines deploy/flight-db -- \
  psql -U postgres -d flight -tAc 'SELECT count(*) FROM flights;'
```

Expected output:

```text
job.batch "bad-migration-demo" deleted
job.batch "init-flight-db" deleted
job.batch/init-flight-db created
job.batch/init-flight-db condition met
186
```

---

## Diagnosing stuck, silently-passing, and immutable Jobs

| Symptom | Root cause | Diagnostic command | Fix |
|---|---|---|---|
| `kubectl apply` rejects updated Job with `spec.template: Invalid value: field is immutable` | Job Pod templates cannot be edited in place | `kubectl get job init-booking-db -n apollo-airlines` | Delete the old Job (`kubectl delete job ...`) before re-applying |
| Job stays `Running` for minutes, never finishes | Database Service is down or unreachable, or script lacks a retry ceiling | `kubectl logs -n apollo-airlines -l app=init-booking-db` | Check `booking-db` readiness and ensure `pg_isready` loop has a max attempt limit |
| Job shows `Complete (1/1)` but tables are missing | `psql` ran without `-v ON_ERROR_STOP=1` and exited `0` despite SQL errors | `kubectl logs -n apollo-airlines -l app=init-booking-db` | Pass `-v ON_ERROR_STOP=1` to `psql` and `set -eu` to `sh` |
| Job fails with `BackoffLimitExceeded` on second run | SQL script is not idempotent (e.g., `CREATE TABLE` without `IF NOT EXISTS` or duplicate seed inserts) | `kubectl logs <failed-pod> -n apollo-airlines` | Add `IF NOT EXISTS`, `UNIQUE`, and `ON CONFLICT DO NOTHING` |

---

## Check your understanding

<details>
<summary>1. Why does <code>stages/stage1/scripts/apply.sh</code> run <code>kubectl delete jobs init-identity-db init-flight-db init-booking-db --ignore-not-found</code> before applying the Job manifests?</summary>

Two reasons: (1) A completed Job never runs again on its own, even if the underlying database was recreated or the ConfigMap SQL changed; (2) `Job.spec.template` is immutable, so `kubectl apply` would either do nothing (if unchanged) or fail with an immutability error (if changed). Deleting and recreating forces a fresh, deterministic execution.
</details>

<details>
<summary>2. What happens if you omit <code>-v ON_ERROR_STOP=1</code> from <code>psql</code> in <code>init-booking-db.yaml</code> and a typo breaks the <code>CREATE TABLE bookings</code> statement?</summary>

By default, `psql -f` prints the syntax error to stderr, continues to the end of the file, and exits with code `0`. The Job controller sees exit code `0`, marks `init-booking-db` as `Complete`, and `apply.sh` proceeds to deploy `booking` against a missing table.
</details>

<details>
<summary>3. When would you choose <code>restartPolicy: Never</code> vs. <code>restartPolicy: OnFailure</code> on a Kubernetes Job?</summary>

Choose `Never` when you want each failed attempt preserved as a separate Pod for debugging logs or rescheduled onto a different node on retry (as in Stage 1's init Jobs). Choose `OnFailure` when you want the kubelet to restart the container in-place inside the same Pod to avoid accumulating terminated Pods and repeating image pulls or volume mounts.
</details>

---

## Where this leads

With Services, configuration, and initialization in place, all 10 Apollo Airlines components are running. Next, you need to ship new versions of `booking` without dropping passenger traffic—and understand exactly what `kubectl rollout undo` can and cannot restore. Next: [Rollouts and rollback](./rollouts-and-rollback).

In Stage 3, you will compare Jobs against PostgreSQL's built-in `/docker-entrypoint-initdb.d/` hook in [Initialization and seeding](../storage/initialization-and-seeding).

### Official references
- [Kubernetes Documentation: Jobs](https://kubernetes.io/docs/concepts/workloads/controllers/job/)
- [Kubernetes Documentation: Pod Lifecycle and Restart Policy](https://kubernetes.io/docs/concepts/workloads/pods/pod-lifecycle/#restart-policy)

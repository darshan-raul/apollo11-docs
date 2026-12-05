---
title: "Initialization and seeding"
description: "Separate one-time schema bootstrap from idempotent seed Jobs, see why init.sql is not a migration tool, and check booking's wait-for-booking-db initContainer."
---

# Initialization and seeding

*Stage 3 · Mission Data*

:::info[What you will build and learn]
- Separate three jobs that often get mashed together: **first-start schema bootstrap**, **idempotent seeding**, and **schema migrations**.
- See how Stage 3 uses `/docker-entrypoint-initdb.d/` for schema and separate `seed-*-db` `Job`s (`ON CONFLICT DO NOTHING`) for sample data.
- Inspect `booking`'s `wait-for-booking-db` `initContainer`—and avoid the same-Pod `initContainer` deadlock trap.
:::

## Three separate database tasks

| Task | When it runs | How Stage 3 does it | What it does NOT do |
|---|---|---|---|
| **1. Schema bootstrap** | Once, only when `PGDATA` is brand-new/empty | `ConfigMap` mounted at `/docker-entrypoint-initdb.d/` | **Never runs again** on an existing PVC; **not** a schema migration tool |
| **2. Sample seeding** | On deploy or rerun | Separate `seed-*-db` `Job`s (`ON CONFLICT DO NOTHING`, `-v ON_ERROR_STOP=1`) | Does not overwrite existing user rows or bookings |
| **3. Schema migrations** | Every app release (`ALTER TABLE`) | Versioned migration tool (e.g., Flyway/golang-migrate — not used in Stage 3) | Editing `init.sql` will **not** alter existing tables! |

Inspect both in your live Stage 3 cluster:

```bash
kubectl logs -n apollo-airlines-apps identity-db-0 | grep -iE "running /docker-entrypoint-initdb.d|skipping initialization"
kubectl get jobs -n apollo-airlines-apps
kubectl logs job/seed-flight-db -n apollo-airlines-apps
```

On first start, Postgres runs `/docker-entrypoint-initdb.d/init.sql`. After `booking-db-0` or `identity-db-0` restarts onto its existing PVC, Postgres logs `skipping initialization` and leaves all your tables and passenger bookings untouched.

## Gating startup with `initContainer` (and the deadlock trap)

Look at `stages/stage3/k8s/apps/booking/booking-dep.yaml`:

```yaml
      initContainers:
        - name: wait-for-booking-db
          image: postgres:15-alpine
          command: ["sh", "-c", "until pg_isready -h booking-db -p 5432 -U postgres; do sleep 2; done"]
```

Verify that `wait-for-booking-db` exited `0` before `booking` started:

```bash
kubectl get pods -n apollo-airlines-apps -l app=booking \
  -o jsonpath='{range .items[*]}{.metadata.name}{" init="}{.status.initContainerStatuses[0].name}{" exit="}{.status.initContainerStatuses[0].state.terminated.exitCode}{"\n"}{end}'
```

**Avoid the same-Pod deadlock:** An `initContainer` must exit `0` *before* `kubelet` starts any main `containers[]` in that same Pod. Putting `pg_isready -h 127.0.0.1` inside `booking-db`'s own `initContainer` deadlocks (`Init:0/1` forever) because Postgres can't start until the init container finishes. It works on `booking` because `booking-db-0` lives in a **separate Pod**.

## Debugging `Init:0/1`, `Init:CrashLoopBackOff`, failing `seed-*` Jobs, and partial `PGDATA`

| Failure | Inspection commands | What to look for / recovery |
|---|---|---|
| Pod stuck in `Init:0/1` or `Init:CrashLoopBackOff` | `kubectl get pod <pod> -n apollo-airlines-apps -o jsonpath='{.status.initContainerStatuses}'`<br />`kubectl logs <pod> -n apollo-airlines-apps -c <init-name> --previous` | Distinguishes a loop waiting on `booking-db` (`Init:0/1`) from a syntax/auth error inside the init container (`--previous` prints the last failing exit). |
| `seed-*` Job failed (`0/1`, `BackoffLimitExceeded`) | `kubectl get pods -n apollo-airlines-apps -l job-name=seed-flight-db`<br />`kubectl logs -n apollo-airlines-apps job/seed-flight-db` | Check whether the DB Service is unreachable or SQL hit `-v ON_ERROR_STOP=1`. Fix the schema/DB, then delete and re-apply the Job (`kubectl delete job seed-flight-db -n apollo-airlines-apps && kubectl apply -f stages/stage3/k8s/jobs/seed-flight-db.yaml`). |
| Postgres fails after an interrupted first-boot `initdb` | `kubectl logs -n apollo-airlines-apps <db>-0` | If `PGDATA` (`/var/lib/postgresql/data/pgdata`) was partially written before a crash, Postgres skips `/docker-entrypoint-initdb.d/` on restart and fails to boot. On a **new/empty** database (no live data to keep), scale the StatefulSet to `0`, wipe or delete the PVC (`kubectl delete pvc pg-data-<db>-0 -n apollo-airlines-apps`), scale back to `1`, and re-run the `seed-*` Job. |

## Check your understanding

<KnowledgeCheck
  title="Check your understanding: initialization and seeding"
  questions={[
    {
      question: "You add a new column to stages/stage3/k8s/apps/booking-db/booking-db-init-script.yaml and restart booking-db-0 on its existing PVC. Why didn't the column appear?",
      options: [
        "Postgres only executes /docker-entrypoint-initdb.d/ scripts when PGDATA is empty; existing databases need explicit ALTER TABLE migrations.",
        "ConfigMaps cannot hold SQL.",
        "StatefulSets block init scripts."
      ],
      answer: 0,
      explanation: "Entrypoint init hooks run once on a blank database volume. Evolving schemas on live PVCs requires proper migrations."
    },
    {
      question: "Why does Apollo separate seed-flight-db (a Job using ON CONFLICT DO NOTHING) from schema creation?",
      options: [
        "So seed Jobs can be safely re-run idempotently (e.g., to add future flight dates) without wiping or breaking existing reservations.",
        "Because Postgres entrypoint scripts cannot run INSERTs.",
        "Because Jobs bypass PVC storage."
      ],
      answer: 0,
      explanation: "Separating schema bootstrap from idempotent seed Jobs lets you re-run seeding safely without touching existing user data."
    },
    {
      question: "Why does wait-for-booking-db work inside booking's Pod, yet deadlock if placed inside booking-db's own Pod?",
      options: [
        "An initContainer blocks its own Pod's main containers until it exits 0—so checking localhost inside booking-db waits for a Postgres process that hasn't started yet.",
        "Postgres rejects connections from initContainers.",
        "booking-db has no network interface."
      ],
      answer: 0,
      explanation: "initContainers run strictly before main containers in the same Pod; waiting on a separate Pod (booking-db-0) succeeds cleanly."
    }
  ]}
/>

Next: [Recovery boundaries](./recovery-boundaries) finishes Stage 3 by checking what `pg-backup` actually protects—and what still puts your data at risk.

---
title: "Jobs and initialization"
description: "Contrast finite Jobs with always-on Deployments, inspect Stage 1's init-*-db Jobs, and trigger a bounded BackoffLimitExceeded failure."
---

# Jobs and initialization

*Stage 1 · Liftoff*

:::info[What you will build and learn]
- Know why database schema creation and seeding belong in a **`Job`** rather than a `Deployment`.
- Read Stage 1's `init-booking-db` Job (`pg_isready` loop, `psql -v ON_ERROR_STOP=1`, idempotent SQL).
- Inspect the 3 completed init Jobs in `apollo-airlines`, run a failing Job to watch `backoffLimit` stop retries cleanly, then write your own Job from an empty file.
:::

## Deployment (run forever) vs. Job (run once and finish)

If you put `CREATE TABLE` and seed `INSERT`s inside `booking`'s startup code, two problems hit right away: `booking` runs `replicas: 2` (two Pods race to run the SQL at once), and a `Deployment` expects containers to stay running forever—so if a setup script exits `0`, `kubelet` restarts it in an endless loop.

A **`batch/v1` `Job`** flips that rule: when its container exits `0`, the Job marks itself **`Complete`** and stops.

<ComparisonView
  title="Deployment vs. Job: what each controller does with an exit code"
  subtitle="Both create Pods from a template. They disagree about what a finished process means."
  left={{
    title: "Deployment",
    badge: "Run forever",
    tone: "workload",
    summary: "Keeps spec.replicas Pods running. A container that stops is a failure to repair.",
    points: [
      {label: "Goal", value: "spec.replicas Pods always Ready"},
      {label: "Container exits 0", value: "Restarted (restartPolicy: Always is the only allowed value)"},
      {label: "Container exits non-zero", value: "Restarted with growing back-off → CrashLoopBackOff"},
      {label: "Template edit", value: "New ReplicaSet, rolling update"}
    ],
    verdict: "For servers: booking, flight, booking-db."
  }}
  right={{
    title: "Job",
    badge: "Run to completion",
    tone: "control",
    summary: "Counts successful exits until spec.completions (default 1) is reached, then stops.",
    points: [
      {label: "Goal", value: "spec.completions successful exits"},
      {label: "Container exits 0", value: "Counted as success → condition Complete"},
      {label: "Container exits non-zero", value: "Retried up to backoffLimit, then condition Failed"},
      {label: "Template edit", value: "Rejected: spec.template is immutable. Delete and recreate"}
    ],
    verdict: "For one-shot work: schema creation, seeding, migrations."
  }}
/>

## How Apollo seeds databases (`init-booking-db.yaml`)

Inspect the completed init Jobs and logs in `apollo-airlines`:

```bash
kubectl get jobs -n apollo-airlines
kubectl logs job/init-booking-db -n apollo-airlines
```

Look at the key settings in `stages/stage1/k8s/jobs/init-booking-db.yaml`:
1. **Wait for Postgres first:** Kubernetes has no cross-object `depends_on`, so the init script loops on `pg_isready` (up to 30 tries, 2 seconds apart) and exits `1` if the database never answers.
2. **Fail loudly (`-v ON_ERROR_STOP=1`):** Without `ON_ERROR_STOP=1`, `psql` logs SQL errors and still exits `0`—tricking the Job into reporting `Complete` on an empty database!
3. **Idempotent SQL:** Stage 1's SQL uses `CREATE TABLE IF NOT EXISTS` and `ON CONFLICT DO NOTHING` so retrying or re-running a Job never breaks or duplicates Apollo's 186 seeded flight rows.
4. **Preserve failed logs (`restartPolicy: Never`, `backoffLimit: 3`):** Each failed attempt leaves its Pod behind so you can run `kubectl logs` on it.
5. **Credentials from the Secret:** `psql` reads the password from the `PGPASSWORD` environment variable, filled from `apollo-airlines-secrets`.

```yaml
# stages/stage1/k8s/jobs/init-booking-db.yaml (trimmed)
apiVersion: batch/v1
kind: Job
metadata: {name: init-booking-db, namespace: apollo-airlines}
spec:
  backoffLimit: 3
  template:
    spec:
      serviceAccountName: init-booking-db
      restartPolicy: Never
      containers:
        - name: init
          image: postgres:15-alpine
          command:
            - sh
            - -c
            - |
              set -eu
              attempt=0
              until pg_isready -h booking-db -U postgres; do
                attempt=$((attempt + 1))
                if [ "${attempt}" -ge 30 ]; then
                  echo "booking-db did not become ready" >&2
                  exit 1
                fi
                sleep 2
              done
              psql -v ON_ERROR_STOP=1 -h booking-db -U postgres -d booking -f /init/init.sql
          env:
            - name: PGPASSWORD            # psql reads its password from this variable
              valueFrom: {secretKeyRef: {name: apollo-airlines-secrets, key: POSTGRES_PASSWORD}}
          volumeMounts: [{name: init-script, mountPath: /init}]
      volumes:
        - {name: init-script, configMap: {name: booking-init-script}}
```

:::warning[A Job never blocks a Deployment]
Applying `init-booking-db.yaml` and `booking-dep.yaml` at the same time does **not** make Kubernetes wait for the Job before starting `booking`. `stages/stage1/scripts/apply.sh` explicitly runs `kubectl wait --for=condition=Complete job/init-*-db` before applying the app Deployments.
:::

<TimelineViz
  title="Stage 1 Init Job Lifecycle: Success vs. Bounded Failure"
  subtitle="Follow how init-booking-db waits for Postgres, enforces strict SQL exit codes, and caps retries with backoffLimit."
  stages={[
    {
      id: "wait",
      time: "Phase 1 · Readiness Wait",
      title: "Loop on pg_isready -h booking-db (up to 30 tries)",
      badge: "No native depends_on",
      tone: "control",
      description: "Because Kubernetes starts objects asynchronously, the Job polls booking-db over ClusterIP DNS until PostgreSQL accepts connections.",
      metrics: [
        {label: "Job status", value: "Running · 0/1 completions", tone: "control"},
        {label: "pg_isready", value: "Retry every 2 s, give up after 30", tone: "warn"}
      ]
    },
    {
      id: "sql",
      time: "Phase 2 · Strict SQL Run",
      title: "Run psql -v ON_ERROR_STOP=1 -f /init/init.sql",
      badge: "Fail loudly",
      tone: "warn",
      description: "SQL mounted from ConfigMap/booking-init-script uses IF NOT EXISTS and ON CONFLICT DO NOTHING so retries are safe, while ON_ERROR_STOP=1 forces non-zero exit on SQL errors.",
      metrics: [
        {label: "Re-run safety", value: "IF NOT EXISTS · ON CONFLICT DO NOTHING", tone: "data"},
        {label: "Any SQL error", value: "psql exits 3 → attempt fails", tone: "warn"}
      ]
    },
    {
      id: "complete",
      time: "Phase 3a · Exit 0",
      title: "Job marks Complete (1/1) and stops — never loops",
      badge: "Complete",
      tone: "data",
      description: "Unlike a Deployment that restarts exited containers forever, a Job counts exit code 0 as success, stops creating Pods, and satisfies apply.sh's kubectl wait gate.",
      metrics: [
        {label: "Completions", value: "1 / 1", percent: 100, tone: "data"},
        {label: "Pod phase", value: "Succeeded (kept until the Job is deleted)", tone: "data"}
      ]
    },
    {
      id: "failed",
      time: "Phase 3b · Non-Zero Exit",
      title: "Retries up to backoffLimit, then stops as Failed",
      badge: "BackoffLimitExceeded",
      tone: "danger",
      description: "Shown with the backoffLimit: 2 demo below (the real init Jobs use 3): 1 initial attempt + 2 retries, with growing delays between them, then the Job stops as Failed.",
      metrics: [
        {label: "Failed Pods", value: "3 kept for kubectl logs", percent: 100, tone: "danger"},
        {label: "Condition", value: "Failed · BackoffLimitExceeded", tone: "danger"}
      ]
    }
  ]}
/>

## Hands-on experiment: watch `backoffLimit` stop a failing Job

Run a small broken Job with `backoffLimit: 2` and `restartPolicy: Never` so you can watch Kubernetes retry and then stop cleanly:

```bash
kubectl apply -f - <<'YAML'
apiVersion: batch/v1
kind: Job
metadata:
  name: fail-demo
  namespace: apollo-airlines
spec:
  backoffLimit: 2
  template:
    spec:
      restartPolicy: Never
      containers:
        - name: fail
          image: busybox:1.36.1
          imagePullPolicy: IfNotPresent
          command: ["sh", "-c", "echo attempt-failed && exit 1"]
YAML
kubectl wait --for=condition=Failed job/fail-demo -n apollo-airlines --timeout=90s
kubectl get pods -n apollo-airlines -l job-name=fail-demo
kubectl describe job fail-demo -n apollo-airlines | tail -n 10
```

You will see **3 failed Pods** (1 initial run + 2 retries = `backoffLimit: 2`) and `BackoffLimitExceeded` in Events, after which the Job stops creating Pods.

Clean up the test Job:

```bash
kubectl delete job fail-demo -n apollo-airlines
```

## Try it yourself: author a Job that reads the seeded data

So far you have only read Jobs. Write one from an empty file: a Job named `count-flights` that connects to `flight-db` and prints how many rows the `flights` table holds. Requirements:

- `postgres:15-alpine` with `imagePullPolicy: IfNotPresent` (already on the nodes), `restartPolicy: Never`, `backoffLimit: 1`.
- Run as the existing `init-flight-db` ServiceAccount.
- Password from `apollo-airlines-secrets` key `POSTGRES_PASSWORD`, in the variable `psql` reads.
- `ttlSecondsAfterFinished: 600`, so Kubernetes deletes the finished Job for you.

Apply it, wait for `Complete`, read the logs. You should see `186`.

<details>
<summary>One solution</summary>

```yaml
apiVersion: batch/v1
kind: Job
metadata:
  name: count-flights
  namespace: apollo-airlines
spec:
  backoffLimit: 1
  ttlSecondsAfterFinished: 600
  template:
    spec:
      serviceAccountName: init-flight-db
      restartPolicy: Never
      containers:
        - name: count
          image: postgres:15-alpine
          imagePullPolicy: IfNotPresent
          env:
            - name: PGPASSWORD
              valueFrom:
                secretKeyRef: {name: apollo-airlines-secrets, key: POSTGRES_PASSWORD}
          command: ["psql", "-v", "ON_ERROR_STOP=1", "-h", "flight-db", "-U", "postgres", "-d", "flight",
                    "-tAc", "SELECT count(*) FROM flights"]
```

```bash
kubectl apply -f count-flights.yaml
kubectl wait --for=condition=Complete job/count-flights -n apollo-airlines --timeout=90s
kubectl logs job/count-flights -n apollo-airlines      # 186
kubectl delete job count-flights -n apollo-airlines     # or let the TTL remove it
```

Recorded on `kind-apollo11` (Kubernetes v1.37.0) on 2026-12-11: the Job completed and printed `186`. `-tAc` makes `psql` print only the value (tuples only, unaligned, run one command). To see the controller retry, change the table name to `flight` and re-apply under a new name.
</details>

## Quick troubleshooting & common traps

| Symptom / Trap | Cause | Fix |
|---|---|---|
| `Job` marked `Complete`, yet tables are missing | `psql` ran without `-v ON_ERROR_STOP=1` and exited `0` after a SQL error | Always pass `-v ON_ERROR_STOP=1` to `psql` |
| `kubectl apply` rejects editing a `Job`'s command | `Job.spec.template` is immutable once created | Delete the Job first (`kubectl delete job <name>`) and re-apply |
| Job hits `BackoffLimitExceeded` during startup | Database wasn't ready before retries ran out, or SQL isn't idempotent | Fix DB readiness / `ON CONFLICT DO NOTHING`, delete, and recreate |

## Under the hood (optional)

<details>
<summary>Under the hood (optional): restartPolicy OnFailure vs Never and Job cleanup</summary>

- **`restartPolicy: Never` vs. `OnFailure`:** `Never` creates a new Pod per retry (preserving logs from every attempt and allowing rescheduling onto another node). `OnFailure` restarts the container in place inside the same Pod.
- **Auto-cleaning old Jobs:** In clusters with many CronJobs or migrations (Stage 3), `ttlSecondsAfterFinished` tells Kubernetes to garbage-collect finished Job objects automatically after N seconds, and `activeDeadlineSeconds` caps total runtime.

</details>

## Check your understanding

<KnowledgeCheck
  title="Check your understanding: Jobs and initialization"
  questions={[
    {
      question: "Why does Apollo run init-flight-db as a Job instead of inside flight's Deployment?",
      options: [
        "Jobs run finite work to exit 0 (Complete) without racing across multiple app replicas or looping forever.",
        "Deployments cannot connect to PostgreSQL.",
        "Jobs run faster on worker2."
      ],
      answer: 0,
      explanation: "A Deployment restarts containers that exit 0; a Job marks exit 0 as Complete and stops."
    },
    {
      question: "Why do Stage 1's init Jobs pass -v ON_ERROR_STOP=1 to psql?",
      options: [
        "To speed up INSERT statements.",
        "Without it, psql can hit a SQL syntax error and still exit 0—falsely marking the Job Complete.",
        "PostgreSQL requires it inside Kubernetes."
      ],
      answer: 1,
      explanation: "ON_ERROR_STOP=1 ensures any SQL failure returns a non-zero exit code so the Job controller catches the error."
    },
    {
      question: "You edit the command inside an existing Job YAML and run kubectl apply. What happens?",
      options: [
        "Kubernetes rolls out a new Pod automatically.",
        "kube-apiserver rejects the update because a Job's spec.template is immutable—you must delete and recreate it.",
        "It runs again at midnight."
      ],
      answer: 1,
      explanation: "Unlike Deployments, Jobs cannot update their template in place; delete the finished Job and re-apply."
    }
  ]}
/>

To write a Job and a CronJob from empty files, run a CronJob on demand with `kubectl create job --from=cronjob/…` and suspend it, see [Write and change workloads with kubectl, Task 3](../../operate/kubectl-from-blank.md#task-3-a-job-and-a-cronjob-from-scratch).

Next: [DaemonSets, CronJobs, and native sidecars](./daemonsets-cronjobs-and-sidecars) covers node-level agents, scheduled Jobs, and `initContainers` with `restartPolicy: Always`.

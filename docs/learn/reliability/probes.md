---
title: "Probes: startup, liveness, and readiness"
description: "Deploy Stage 4, separate startupProbe, readinessProbe, and livenessProbe across Apollo's apps and StatefulSets, and know what each failure triggers."
---

# Probes: startup, liveness, and readiness

*Stage 4 · Flight Control*

:::info[What you will build and learn]
- Deploy Stage 4 onto `kind-apollo11` so all reliability controls are live.
- Separate the three Kubernetes probes: **`startupProbe`** (slow boot budget), **`readinessProbe`** (traffic gate), and **`livenessProbe`** (restart wedged processes).
- Understand why Stage 4 narrows `booking`'s `/healthz/ready` to check only its **own** database—not downstream services.
- Contrast HTTP probes (apps) with `exec` probes (`pg_isready`, `redis-cli ping`) on StatefulSets.
:::

## Step 1: Deploy Stage 4 onto `kind-apollo11`

*(Want to practice upgrading `booking`'s Deployment and PDB first? Complete the offline Author-Before-Bootstrap exercise in `learner-work/stage4/`—see [Practice before bootstrapping (`learner-work/stage4/`)](../../stage-4#practice-before-bootstrapping-learner-workstage4)—before running `apply.sh`.)*

If Stage 3 is still running, clean it up first and apply Stage 4 from `Apollo11/`:

```bash
bash stages/stage3/scripts/teardown.sh
bash stages/stage4/scripts/apply.sh
kubectl get pods -n apollo-airlines-apps
```

## Three questions, three distinct reactions

<ProbeLifecycleViz />

| Probe | Question it asks | Endpoint in Stage 4 | Action on failure |
|---|---|---|---|
| **`startupProbe`** | *"Has the process finished booting?"* | `/healthz/startup` (`6 × 5s = 30s`) | Holds off liveness/readiness; restarts container if budget expires |
| **`readinessProbe`** | *"Can this Pod serve requests right now?"* | `/healthz/ready` (own DB/Redis only) | **Removes Pod from `EndpointSlice`** (no restart!) |
| **`livenessProbe`** | *"Is the process wedged/deadlocked?"* | `/healthz/live` (process alive) | **Restarts container** (`RESTARTS` increments) |

Look at `stages/stage4/k8s/apps/booking/booking-dep.yaml`:

```yaml
          startupProbe:
            httpGet: {path: /healthz/startup, port: 8082}
            periodSeconds: 5
            failureThreshold: 6      # 30s total startup budget
          livenessProbe:
            httpGet: {path: /healthz/live, port: 8082}
            initialDelaySeconds: 15
            periodSeconds: 10
            failureThreshold: 3      # 3 failures -> kubelet restarts container
          readinessProbe:
            httpGet: {path: /healthz/ready, port: 8082}
            periodSeconds: 5
            failureThreshold: 3      # 3 failures -> dropped from Service endpoints
```

**Why Stage 4 narrows `/healthz/ready` to `booking-db` only:** In Stage 3, `booking`'s `/readyz` checked `booking-db`, `identity`, `flight`, *and* `notification`. Whenever `notification` or Redis had a brief blip, `booking` failed readiness and went down too—even though bookings still worked! In Stage 4, each service checks only its own database or Redis.

**How StatefulSets probe:** `booking-db`, `flight-db`, `identity-db`, and `redis` use `exec` probes (`pg_isready` and `redis-cli ping`) with no `startupProbe`. That is enough for Apollo's small demo databases, but it is not a start-up check:
- During first-time initialization, the Postgres image runs a temporary server on the Unix socket only. `pg_isready` without `-h` connects through that socket, so readiness can pass before Postgres accepts TCP connections. `pg_isready -h 127.0.0.1` tests the real listener.
- Without a `startupProbe`, liveness (`10s` delay, `10s × 3`) restarts a Postgres whose crash recovery takes longer than about 40 s. Large production databases add a `startupProbe` with a long budget.

```yaml
# stages/stage4/k8s/apps/booking-db/booking-db-sts.yaml (container, trimmed)
livenessProbe:
  exec:
    command: ["pg_isready", "-U", "postgres", "-d", "booking"]   # exit code 0 = success
  initialDelaySeconds: 10
  periodSeconds: 10
readinessProbe:
  exec:
    command: ["pg_isready", "-U", "postgres", "-d", "booking"]
  initialDelaySeconds: 5
  periodSeconds: 5
```

## Probe fields you will tune

Every probe has one **handler** and the same timing fields. Fields left out take the defaults below, which is why `booking`'s YAML stays short.

| Field | Default | What it controls |
|---|---|---|
| `httpGet` / `exec` / `tcpSocket` / `grpc` | — | Handler: HTTP status 200–399, command exit 0, TCP connect succeeds, gRPC health `SERVING` |
| `initialDelaySeconds` | `0` | Wait after container start before the first probe |
| `periodSeconds` | `10` | Interval between probes |
| `timeoutSeconds` | `1` | How long one probe may take before it counts as a failure |
| `failureThreshold` | `3` | Consecutive failures before the action (restart / unready) |
| `successThreshold` | `1` | Consecutive successes to recover. Must be `1` for liveness and startup |

- **`timeoutSeconds: 1` and CPU limits:** a Guaranteed Pod throttled at its CPU limit (see [Requests, limits and pressure](./requests-limits-and-pressure)) can take longer than 1 s to answer even a trivial `/healthz/live`. Liveness then restarts a process that was merely busy. If probes fail only under load, check `nr_throttled` before raising thresholds.
- **`tcpSocket`** proves only that something accepts connections on the port. Use it for services with no health endpoint (for example `tcpSocket: {port: 6379}` for Redis), not as a readiness check for an app with dependencies.

To write probes for a new service: start from how long it takes to start (startup budget = `periodSeconds × failureThreshold`), point liveness at a handler that checks only the process, and point readiness at the dependencies without which it cannot answer at all.

## Inspect probes live

```bash
kubectl describe pod -n apollo-airlines-apps -l app=booking | grep -E 'Startup:|Liveness:|Readiness:'
kubectl get endpointslices -n apollo-airlines-apps -l kubernetes.io/service-name=booking
```

Check a live container probe endpoint directly from inside the Pod—noting that Go services (`booking`, `flight`, `search`, `notification`) and `frontend` include `wget`, whereas Python `identity` (`python:3.12-slim`) has `python3` instead:

```bash
# Go / NGINX containers:
kubectl exec -n apollo-airlines-apps deploy/booking -- wget -qO- http://127.0.0.1:8082/healthz/ready
# Python identity container (no wget installed):
kubectl exec -n apollo-airlines-apps deploy/identity -- python3 -c "import urllib.request; print(urllib.request.urlopen('http://127.0.0.1:8080/healthz/ready').read().decode())"
```

When readiness fails, `EndpointSlice` drops the Pod IP from `ready: true` endpoints while `RESTARTS` stays `0`.

*(You will run the full `kubectl scale sts/booking-db --replicas=0` drill—watching `booking` flip to `0/1 Running, RESTARTS 0` and return HTTP `503` without restart-looping—in Step 3 of the [Stage 4 walkthrough](../../stage-4).)*

## Try it: write probes for `notification`

Without looking at the repo, write the three probes for `notification` (Go, port `8084`, same `/healthz/{startup,live,ready}` handlers as `booking`; its readiness checks Redis). Then compare.

<details>
<summary>How to check / solution</summary>

`stages/stage4/k8s/apps/notification/notification-dep.yaml` uses the same shape as `booking`: startup `periodSeconds: 5`, `failureThreshold: 6`; liveness `initialDelaySeconds: 15`, `periodSeconds: 10`, `failureThreshold: 3`; readiness `initialDelaySeconds: 5`, `periodSeconds: 5`, `failureThreshold: 3`, all `httpGet` on port `8084`. Confirm the live values with `kubectl describe pod -n apollo-airlines-apps -l app=notification | grep -E 'Startup:|Liveness:|Readiness:'` (the `describe` line also shows the defaulted `timeout=1s` and `success=1`). Prove readiness only gates traffic: `kubectl scale sts/redis -n apollo-airlines-apps --replicas=0` turns `notification` `0/1` with `RESTARTS 0`; scale back to `1`. For a blind version, `bash stages/stage4/scripts/fault-drill.sh --inject-id bad-readiness-path`.
</details>

## Under the hood (optional)

<details>
<summary>Under the hood (optional): probe timing math and never checking DBs in liveness</summary>

1. **Why liveness must NEVER check a database:** Restarting `booking` cannot fix a downed `booking-db`. Putting `db.Ping()` inside `livenessProbe` causes `CrashLoopBackOff` across all app replicas during any DB restart.
2. **Failure window math:** Time to detect a failure = `periodSeconds × failureThreshold` (plus `timeoutSeconds`). `readinessProbe` (`5s × 3 = 15s`) pulls a bad Pod out of Service traffic before `livenessProbe` (`10s × 3 = 30s`) restarts a wedged process.

</details>

## Check your understanding

<KnowledgeCheck
  title="Check your understanding: probes"
  questions={[
    {
      question: "booking-db scales to 0 in Stage 4. What happens to booking Pods?",
      options: [
        "They enter CrashLoopBackOff immediately.",
        "readinessProbe (/healthz/ready) fails so they stay 0/1 Running (RESTARTS 0) and are removed from Service endpoints, while livenessProbe stays green.",
        "startupProbe restarts them every 5 seconds."
      ],
      answer: 1,
      explanation: "Decoupling readiness (DB check) from liveness (process check) pulls unready Pods out of traffic without useless restart loops."
    },
    {
      question: "What happens while startupProbe is still running on a slow-booting container?",
      options: [
        "livenessProbe and readinessProbe are disabled until startupProbe succeeds once.",
        "livenessProbe kills the container after 10 seconds anyway.",
        "Traffic is sent to the Pod immediately."
      ],
      answer: 0,
      explanation: "startupProbe protects slow initialization by holding back liveness and readiness checks until startup completes."
    },
    {
      question: "Why did Stage 4 stop having booking's readinessProbe check notification?",
      options: [
        "notification was removed from Apollo.",
        "So a notification/Redis blip doesn't unnecessarily pull healthy booking Pods out of Service traffic.",
        "HTTP probes cannot call other Services."
      ],
      answer: 1,
      explanation: "Checking optional/async neighbors in readiness causes cascading outages; each service should probe only its own hard dependencies."
    }
  ]}
/>

To practise a startup-probe failure and compare its events with liveness and readiness failures, see [Operate drains, disruptions and probe failures, Task 4](../../operate/drains-and-disruptions.md#task-4-diagnose-a-startup-probe-failure).

Next: [Termination and draining](./termination-and-draining) shows how `preStop` and `SIGTERM` eliminate dropped requests during rolling updates.

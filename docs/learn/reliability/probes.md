---
title: "Probes: startup, liveness, and readiness"
description: "What each probe asks, what the kubelet does on failure, and how thresholds turn samples into actions."
---

# Probes: startup, liveness, and readiness

*Stage 4 · Flight Control*

:::info[What you will learn]
- Distinguish the exact control-plane and kubelet actions triggered by `startupProbe`, `livenessProbe`, and `readinessProbe`.
- Calculate a startup probe budget (`initialDelaySeconds + periodSeconds × failureThreshold`) so slow cold starts never trigger `CrashLoopBackOff`.
- Design dependency-aware readiness endpoints without introducing cascading restart storms into liveness endpoints.
- Inspect, break, and verify probe behavior live on Apollo Airlines' `booking` Deployment and `booking-db` StatefulSet.
:::

## Why Running containers still fail requests

Container process status (`Running`) only proves that PID 1 has not exited. In Apollo Airlines, three distinct failure states occur while PID 1 is still alive:

1. **Cold-start latency:** When `booking` boots, `initDB()` in `stages/stage4/code/booking/main.go` opens a PostgreSQL connection pool and retries `db.PingContext()` inside a 15-second timeout loop before binding port `8082`. If the kubelet starts killing the container after 10 seconds because port `8082` is not listening yet, the Pod enters `CrashLoopBackOff` even though the binary is healthy.
2. **Process deadlock / livelock:** A Go or Python worker can remain in the kernel process table while its event loop is blocked or deadlocked. No exit code is produced, so the container runtime never restarts it on its own.
3. **Downstream dependency outage:** If `booking-db` restarts or becomes unreachable, the `booking` process itself is healthy, but any `POST /api/bookings` request routed to it will fail. Restarting `booking` will not fix `booking-db`—and if all replicas restart simultaneously, the cluster experiences a restart storm.

Kubernetes solves these three problems with three separate probe loops executed directly by the **kubelet** on the node hosting the Pod.

## How the kubelet executes startup, liveness, and readiness loops

No control-plane controller executes probes. When the kubelet starts a container, it spawns independent probe worker goroutines for each configured probe (`startupProbe`, `livenessProbe`, `readinessProbe`). Each worker invokes one of four handlers:

- `httpGet` — opens a TCP connection from the node to the Pod IP and container port; status codes `200–399` succeed, anything else or a timeout fails.
- `exec` — runs a command inside the container's namespaces via the container runtime (CRI `ExecSync`); exit code `0` succeeds.
- `tcpSocket` — attempts a TCP 3-way handshake; an accepted connection succeeds.
- `grpc` — calls the standard gRPC Health Checking Protocol (`grpc.health.v1.Health/Check`).

<FlowStepper
  title="Kubernetes Container Probe State Machine"
  subtitle="Follow how startupProbe gates liveness and readiness—and why failing readiness never restarts a healthy process."
  viewBox="0 0 900 320"
  zones={[
    {id: "boot", label: "Startup Phase", x: 18, y: 20, width: 224, height: 280, tone: "control"},
    {id: "live", label: "Active Probing Loop", x: 268, y: 20, width: 390, height: 280, tone: "worker"},
    {id: "fail", label: "Container Restart", x: 684, y: 20, width: 198, height: 280, tone: "edge"}
  ]}
  nodes={[
    {id: "start", label: "Container Starting", sublabel: "startupProbe active", x: 38, y: 132, width: 184, height: 58, tone: "control"},
    {id: "notready", label: "NotReady (0/1)", sublabel: "Excluded from EndpointSlice", x: 300, y: 66, width: 326, height: 56, tone: "warn"},
    {id: "ready", label: "Ready (1/1)", sublabel: "Receives Service traffic", x: 300, y: 202, width: 326, height: 56, tone: "data"},
    {id: "restart", label: "kubelet Restarts", sublabel: "SIGKILL + RESTARTS++", x: 702, y: 132, width: 162, height: 58, tone: "danger"}
  ]}
  edges={[
    {id: "e1", from: "start", to: "notready", label: "startupProbe OK"},
    {id: "e2", from: "notready", to: "ready", label: "readinessProbe OK"},
    {id: "e3", from: "ready", to: "notready", label: "readiness fails", dashed: true},
    {id: "e4", from: "ready", to: "restart", label: "liveness fails"},
    {id: "e5", from: "start", to: "restart", label: "startup exhausted", dashed: true}
  ]}
  steps={[
    {
      badge: "Step 1 · Startup Gate",
      title: "startupProbe runs first and suppresses liveness + readiness",
      description: "On boot, kubelet runs only /healthz/startup. Slow cold starts won't be killed prematurely unless initialDelay + (period × failureThreshold) expires.",
      activeNodes: ["start"],
      activeEdges: ["e1"]
    },
    {
      badge: "Step 2 · Handover",
      title: "startupProbe passes once → enters NotReady probing state",
      description: "As soon as startupProbe succeeds once, it disables itself and hands off to periodic readinessProbe and livenessProbe loops.",
      activeNodes: ["start", "notready"],
      activeEdges: ["e1"]
    },
    {
      badge: "Step 3 · Traffic Gate",
      title: "readinessProbe passes → Pod enters EndpointSlice (1/1 Ready)",
      description: "Once /healthz/ready returns 200 (booking-db reachable), the Pod becomes Ready=True and kube-proxy/Envoy start routing traffic.",
      activeNodes: ["notready", "ready"],
      activeEdges: ["e2"]
    },
    {
      badge: "Step 4 · Soft Drain",
      title: "readinessProbe fails → Pod returns to NotReady (0 restarts)",
      description: "If booking-db drops briefly, /healthz/ready returns 503. kubelet removes traffic without restarting the healthy Go process.",
      activeNodes: ["ready", "notready"],
      activeEdges: ["e3"]
    },
    {
      badge: "Step 5 · Hard Recovery",
      title: "livenessProbe (or startupProbe) failure triggers container restart",
      description: "Only if /healthz/live fails failureThreshold consecutive times does kubelet terminate and restart the container (incrementing RESTARTS).",
      activeNodes: ["ready", "restart"],
      activeEdges: ["e4", "e5"]
    }
  ]}
/>

### Action matrix

| Probe | Question asked | Kubelet action on consecutive failure | Effect on `RESTARTS` | Effect on Service traffic | Apollo path / command |
|---|---|---|---|---|---|
| `startupProbe` | Has the process finished initializing? | Kills and restarts the container. **Suppresses** liveness and readiness until it passes once. | Increments | Pod stays `NotReady` until startup passes and readiness passes | `GET /healthz/startup` |
| `livenessProbe` | Is the process stuck in an unrecoverable state? | Sends termination signal (`preStop` + `SIGTERM`, then `SIGKILL`) and restarts the container. | Increments | Pod is removed while restarting | `GET /healthz/live` |
| `readinessProbe` | Can this container serve requests right now? | Flips Pod condition `Ready=False`; EndpointSlice controller marks the endpoint unready. **No restart.** | Stays `0` | kube-proxy / Envoy Gateway stop routing new traffic to this Pod IP | `GET /healthz/ready` |

### Probe timing and budget math

A single transient failure does not trigger action. The kubelet evaluates consecutive results using five parameters:

| Field | Default | Engineering meaning |
|---|---|---|
| `initialDelaySeconds` | `0` | Seconds after container start before the first probe sample is attempted. |
| `periodSeconds` | `10` | Interval between probe attempts. |
| `timeoutSeconds` | `1` | Per-attempt deadline. A slow handler that exceeds this counts as a failure. |
| `failureThreshold` | `3` | Consecutive failures required to transition from success to failure (or trigger a restart). |
| `successThreshold` | `1` | Consecutive successes required to transition back from failure to success (must be `1` for liveness and startup). |

The **startup probe budget** is:

```text
startup budget = initialDelaySeconds + (periodSeconds × failureThreshold)
```

For `booking` in Stage 4: `0 + (5s × 6) = 30s`. That 30-second budget safely exceeds `initDB()`'s 15-second database retry timeout plus HTTP server initialization.

:::warning[Liveness vs. readiness: never put external dependencies in liveness]
If `livenessProbe` queries `booking-db` and `booking-db` drops for 35 seconds, every `booking` replica fails liveness and restarts in lockstep. When `booking-db` recovers, it is immediately hammered by a cold-start connection storm from restarting Pods. Keep `livenessProbe` strictly process-local (`/healthz/live`) and put dependency checks in `readinessProbe` (`/healthz/ready`).
:::

### What each probe does NOT do

| Probe | What it does | What it does NOT do |
|---|---|---|
| `startupProbe` | Gates liveness and readiness checks during container boot and restarts the container if `failureThreshold` is exceeded. | Does **not** keep running once it succeeds once; does **not** mark the Pod `Ready` on its own. |
| `livenessProbe` | Restarts a wedged container via CRI kill (`preStop` + `SIGTERM`, then `SIGKILL`) after consecutive failures. | Does **not** fix upstream database or network outages—probing external dependencies here causes synchronized restart storms. |
| `readinessProbe` | Toggles `Ready=False` so the EndpointSlice controller removes the Pod IP from Service routing. | Does **not** restart the container, and does **not** terminate already-established long-lived connections by itself. |

## Stage 4 manifests and handlers: booking vs. booking-db

### 1. Application HTTP probes (`booking`)

*Source: `stages/stage4/k8s/apps/booking/booking-dep.yaml`*

```yaml
          ports:
            - containerPort: 8082
          startupProbe:
            httpGet:
              path: /healthz/startup
              port: 8082
            initialDelaySeconds: 0   # Start polling immediately on container boot
            periodSeconds: 5         # Poll every 5s
            failureThreshold: 6      # 5s * 6 = 30s worst-case startup budget
          livenessProbe:
            httpGet:
              path: /healthz/live
              port: 8082
            initialDelaySeconds: 15  # Only starts counting after startupProbe passes
            periodSeconds: 10
            failureThreshold: 3      # 3 consecutive failures (~30s) before container kill
          readinessProbe:
            httpGet:
              path: /healthz/ready
              port: 8082
            initialDelaySeconds: 5
            periodSeconds: 5
            failureThreshold: 3      # 3 consecutive failures (~15s) -> Ready=False
```

In `stages/stage4/code/booking/main.go`, the three paths are intentionally decoupled:

```go
// /healthz/startup and /healthz/live only verify the HTTP server loop responds.
r.GET("/healthz/startup", func(c *gin.Context) {
    c.JSON(http.StatusOK, gin.H{"status": "starting"})
})

r.GET("/healthz/live", func(c *gin.Context) {
    c.JSON(http.StatusOK, gin.H{"status": "alive"})
})

// /healthz/ready verifies the direct database dependency, returning 503 if down.
r.GET("/healthz/ready", func(c *gin.Context) {
    if db == nil {
        c.JSON(http.StatusServiceUnavailable, gin.H{"status": "error", "detail": "DB not initialized"})
        return
    }
    if err := db.Ping(); err != nil {
        c.JSON(http.StatusServiceUnavailable, gin.H{"status": "error", "detail": "DB not reachable"})
        return
    }
    c.JSON(http.StatusOK, gin.H{"status": "ready"})
})
```

Notice how Stage 4 evolved from Stage 1–3: in `stages/stage3/code/booking/main.go`, `/readyz` probed downstream `identity`, `flight`, and `notification` in addition to `booking-db`, which could pull `booking` out of rotation even for read-only endpoints when an unrelated downstream service blipped. In Stage 4 (`stages/stage4/code/booking/main.go`), both `/healthz/ready` and its `/readyz` backward-compatibility alias were narrowed to direct dependencies only—`booking-db` for `booking`, `identity-db` for `identity`, `flight-db` for `flight`, `redis` for `notification`, and unconditional `200` on `search` and `frontend` (`stages/stage4/k8s/apps/frontend/frontend-dep.yaml`).

### 2. Stateful infrastructure `exec` probes (`booking-db` and `redis`)

Databases do not speak HTTP. Stage 4 uses `exec` probes in `stages/stage4/k8s/apps/booking-db/booking-db-sts.yaml` and `stages/stage4/k8s/apps/redis/redis-sts.yaml`:

```yaml
# stages/stage4/k8s/apps/booking-db/booking-db-sts.yaml
          livenessProbe:
            exec:
              command: ["pg_isready", "-U", "postgres", "-d", "booking"]
            initialDelaySeconds: 10
            periodSeconds: 10
          readinessProbe:
            exec:
              command: ["pg_isready", "-U", "postgres", "-d", "booking"]
            initialDelaySeconds: 5
            periodSeconds: 5
```

Redis uses `command: ["redis-cli", "ping"]` (`initialDelaySeconds: 5` for liveness, `3` for readiness).

### 3. Discover probe schemas with `kubectl explain` and `--dry-run`

Before writing or editing probes in `learner-work/stage4/work/booking-dep.yaml`, inspect the cluster's OpenAPI schema directly and validate your manifest server-side:

```bash
kubectl explain pod.spec.containers.startupProbe
kubectl explain pod.spec.containers.livenessProbe.httpGet
kubectl explain pod.spec.containers.readinessProbe
kubectl apply -f stages/stage4/k8s/apps/booking/booking-dep.yaml --dry-run=server
```

## Lab: decouple readiness from liveness on booking

<LabCard
  title="Decouple Readiness from Liveness & Run Offline Probe Lab"
  badge="STAGE 4 LAB"
  directory="Apollo11"
  command="bash learner-work/stage4/check.sh && kubectl scale statefulset booking-db -n apollo-airlines-apps --replicas=0"
  environment="kind-apollo11 (namespace: apollo-airlines-apps)"
  duration="15 min"
  verify="booking Pods drop to 0/1 Running (RESTARTS=0, EndpointSlice empty) and recover cleanly when booking-db returns."
  walkthroughTo="/docs/stage-4"
  walkthroughLabel="Open Stage 4 walkthrough →"
/>

### 1. Inspect active probe definitions and ready endpoints

<TerminalOutput
  title="Inspect booking startup, liveness, and readiness probes"
  command={`kubectl describe pod -n apollo-airlines-apps -l app=booking | grep -E 'Name:|Liveness:|Readiness:|Startup:|Restart Count:'
kubectl get endpointslices -n apollo-airlines-apps -l kubernetes.io/service-name=booking`}
  output={`Name:             booking-6d8f9c7b4-k2p9x
    Restart Count:  0
    Liveness:       http-get http://:8082/healthz/live delay=15s timeout=1s period=10s #success=1 #failure=3
    Readiness:      http-get http://:8082/healthz/ready delay=5s timeout=1s period=5s #success=1 #failure=3
    Startup:        http-get http://:8082/healthz/startup delay=0s timeout=1s period=5s #success=1 #failure=6
...
NAME            ADDRESSTYPE   PORTS   ENDPOINTS                 AGE
booking-9x4k2   IPv4          8082    10.244.1.14,10.244.2.19   12m`}
/>

### 2. Break: stop `booking-db` and observe readiness vs. liveness

Scale `booking-db` to `0` so `booking`'s `/healthz/ready` begins returning HTTP `503`, while `/healthz/live` keeps returning `200`:

```bash
kubectl scale statefulset booking-db -n apollo-airlines-apps --replicas=0
# Wait ~20 seconds (3 readiness failures × 5s period)
kubectl get pods -n apollo-airlines-apps -l app=booking
kubectl get endpointslices -n apollo-airlines-apps -l kubernetes.io/service-name=booking
```

Expected output:

```text
NAME                       READY   STATUS    RESTARTS   AGE
booking-6d8f9c7b4-k2p9x    0/1     Running   0          14m
booking-6d8f9c7b4-m8q3z    0/1     Running   0          14m

NAME            ADDRESSTYPE   PORTS   ENDPOINTS   AGE
booking-9x4k2   IPv4          8082    <none>      14m
```

Verify the kubelet recorded `Unhealthy` events for readiness without restarting the containers:

```bash
kubectl get events -n apollo-airlines-apps --field-selector reason=Unhealthy --sort-by='.lastTimestamp' | tail -n 4
```

```text
12s   Warning   Unhealthy   pod/booking-6d8f9c7b4-k2p9x   Readiness probe failed: HTTP probe failed with statuscode: 503
```

### 3. Recover: restore `booking-db` and confirm zero-restart healing

```bash
kubectl scale statefulset booking-db -n apollo-airlines-apps --replicas=1
kubectl rollout status statefulset/booking-db -n apollo-airlines-apps
kubectl get pods -n apollo-airlines-apps -l app=booking
```

Expected output:

```text
NAME                       READY   STATUS    RESTARTS   AGE
booking-6d8f9c7b4-k2p9x    1/1     Running   0          16m
booking-6d8f9c7b4-m8q3z    1/1     Running   0          16m
```

Both Pods return to `1/1 Running` with `RESTARTS: 0`, and their IPs reappear in the `booking` EndpointSlice automatically.

To practice writing these probes before bootstrapping, upgrade `learner-work/stage4/starter/booking-dep.yaml` in `learner-work/stage4/` and verify with `bash learner-work/stage4/check.sh`. For live automated and blind drills, see `stages/stage4/scripts/verify.sh` (section 17 `stage4-probe-lab`) and `./stages/stage4/scripts/fault-drill.sh --inject-id bad-readiness-path` (plus `bad-liveness-path` and `missing-redis-url`).

## Diagnosing probe failures and CrashLoopBackOff

| Symptom | Root cause | Diagnostic command | Fix |
|---|---|---|---|
| Pod cycles in `CrashLoopBackOff` right after deploy | App initialization exceeds `startupProbe` budget, or no `startupProbe` is configured and `livenessProbe` kills it early | `kubectl describe pod <pod> -n apollo-airlines-apps` (look for `Startup probe failed` or `Liveness probe failed`) | Increase `startupProbe.failureThreshold` or `periodSeconds` so the budget exceeds worst-case boot time |
| Pod stays `0/1 Running` with `RESTARTS: 0` | `readinessProbe` is failing (e.g., DB unreachable, wrong port, or `503` response) | `kubectl describe pod <pod>` and `kubectl exec <pod> -- wget -qO- http://127.0.0.1:8082/healthz/ready` (note: `wget` works on Go/Alpine containers like `booking`, whereas `python:3.12-slim` containers like `identity` lack `wget` and use `python3 -c "import urllib.request; print(urllib.request.urlopen('http://127.0.0.1:8080/healthz/ready').read().decode())"` as in `verify.sh`) | Restore the failing dependency or fix the readiness endpoint/port |
| All replicas restart simultaneously during a DB blip | `livenessProbe` checks the database instead of local process health | `kubectl get deploy <name> -o yaml` (inspect `livenessProbe.httpGet.path`) | Point `livenessProbe` at a process-local endpoint (`/healthz/live`) |
| Intermittent probe timeouts under CPU load | Default `timeoutSeconds: 1` is too tight when container hits its CPU limit (CFS throttling) | `kubectl get events --field-selector reason=Unhealthy` (`context deadline exceeded`) | Raise `timeoutSeconds` (e.g., `3–5s`) or increase CPU limit |

## When probes mislead: four operational traps

- **"A failing readiness probe restarts the container."** False. Only `livenessProbe` and an exhausted `startupProbe` trigger container restarts. `readinessProbe` solely controls the `Ready` Pod condition and Service EndpointSlice membership.
- **"A single failed probe immediately pulls the Pod or kills it."** False. Action occurs only after `failureThreshold` **consecutive** failures. A single success resets the failure counter to zero.
- **"`initialDelaySeconds` on `livenessProbe` counts from container start even when `startupProbe` exists."** False. Kubelet holds liveness and readiness probes completely idle until `startupProbe` succeeds at least once.
- **"A passing `/healthz/ready` guarantees every downstream API call will succeed."** False. It only proves the specific check inside `/healthz/ready` succeeded at the last sample timestamp (`periodSeconds` ago).

## Check your understanding

<KnowledgeCheck
  title="Check your understanding: Kubernetes probes"
  questions={[
    {
      question: "A service takes 45 seconds to warm caches on cold start. Its startupProbe has initialDelaySeconds: 0, periodSeconds: 5, failureThreshold: 6. What happens on boot?",
      options: [
        "Kubelet waits 45 seconds automatically.",
        "Startup budget is 30s (5 x 6), so kubelet kills and restarts the container before initialization finishes (CrashLoopBackOff).",
        "Readiness marks the Pod ready while startup keeps running."
      ],
      answer: 1,
      explanation: "Raise failureThreshold (e.g., 12 for a 60s budget) so startupProbe covers worst-case initialization time."
    },
    {
      question: "During a 2-minute booking-db restart, booking Pods show 0/1 Running and RESTARTS: 0. Is Kubernetes failing to self-heal?",
      options: [
        "No—/healthz/ready removed booking from the EndpointSlice while /healthz/live stayed 200 so healthy processes were not restarted.",
        "Yes—readinessProbe should restart the Pods.",
        "Yes—EndpointSlice only updates after liveness fails."
      ],
      answer: 0,
      explanation: "Decoupling readiness from liveness prevents cascading restarts during transient downstream outages."
    },
    {
      question: "Why does booking-db use exec: ['pg_isready', ...] instead of tcpSocket on port 5432?",
      options: [
        "tcpSocket cannot connect to port 5432.",
        "tcpSocket succeeds as soon as the kernel accepts TCP, even if Postgres is still in crash recovery; pg_isready confirms SQL readiness.",
        "exec probes use less memory than HTTP probes."
      ],
      answer: 1,
      explanation: "pg_isready verifies that the PostgreSQL postmaster is genuinely accepting database connections."
    }
  ]}
/>

## Where this leads

Probes govern startup, liveness, and traffic eligibility while a Pod is alive. Next, [Termination and draining](./termination-and-draining) examines what happens in parallel across the API server, EndpointSlice controller, kube-proxy/Envoy, and kubelet when a Pod is deleted or replaced. To run the full Stage 4 verification suite, see the [Stage 4 lab guide](../../stage-4).

### References

- [Kubernetes Docs: Configure Liveness, Readiness and Startup Probes](https://kubernetes.io/docs/tasks/configure-pod-container/configure-liveness-readiness-startup-probes/)
- [Kubernetes Docs: Pod Lifecycle — Container Probes](https://kubernetes.io/docs/concepts/workloads/pods/pod-lifecycle/#container-probes)

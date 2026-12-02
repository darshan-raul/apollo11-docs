---
title: "Termination and draining"
description: "The shutdown sequence, the routing race, and what preStop and SIGTERM handling each contribute."
---

# Termination and draining

*Stage 4 · Flight Control*

:::info[What you will learn]
- Trace the exact parallel sequence executed by the API server, EndpointSlice controller, data-plane proxies, and kubelet when a Pod enters `Terminating`.
- Explain why endpoint removal and Pod shutdown race each other, and how `preStop` narrows that race window.
- Calculate how `preStop` interacts with `terminationGracePeriodSeconds` (it runs *inside* the grace period, not in addition to it).
- Verify graceful `SIGTERM` draining in Apollo Airlines' `booking` service and diagnose `Exit Code 137` (`SIGKILL`) failures.
:::

## Why rolling updates drop requests even when containers exit 0

Every `kubectl rollout restart`, Deployment upgrade, HPA scale-in, or node drain terminates running Pods. In Apollo Airlines, a `POST /api/bookings` request executes synchronous calls to `identity`, `flight`, and `booking-db` before returning HTTP `201`. Two failure modes drop passenger bookings during termination:

1. **Abrupt in-flight drop:** If the `booking` process exits immediately upon receiving `SIGTERM` (or gets killed by `SIGKILL`), open TCP connections are reset (`RST`) mid-transaction.
2. **The distributed routing race:** Even when `booking` drains in-flight requests cleanly, Kubernetes removes the Pod IP from Service routing **asynchronously** across every node's `kube-proxy` and every Envoy Gateway data-plane proxy. For 1–5 seconds after deletion begins, Envoy or a peer service can still open a brand-new HTTP request to the terminating Pod's IP. If the Go server already closed its listening socket, that new request fails with `502 Bad Gateway` or `connection refused`.

Zero-drop shutdown requires coordinating Kubernetes lifecycle hooks with application-level signal handling.

## What happens in parallel when a Pod enters Terminating

When a Pod is deleted (by a Deployment rollout, node drain, or `kubectl delete pod`), the API server does not immediately destroy the object. It writes `metadata.deletionTimestamp` and transitions the Pod phase to `Terminating`. From that exact instant, **two independent control loops run in parallel**:

<FlowStepper
  title="Parallel Graceful Termination: Network Deregistration vs. Pod Shutdown"
  subtitle="Deletion triggers two independent paths simultaneously—preStop gives kube-proxy and Envoy time to drain before SIGTERM hits PID 1."
  viewBox="0 0 900 350"
  zones={[
    {id: "net", label: "Track A · Async Network Deregistration", x: 210, y: 16, width: 672, height: 148, tone: "edge"},
    {id: "pod", label: "Track B · Node Shutdown (30s terminationGracePeriodSeconds)", x: 210, y: 180, width: 672, height: 152, tone: "worker"}
  ]}
  nodes={[
    {id: "api", label: "kube-apiserver", sublabel: "sets deletionTimestamp", x: 18, y: 144, width: 166, height: 58, tone: "control"},
    {id: "ep", label: "EndpointSlice Ctrl", sublabel: "ready=false, terminating", x: 238, y: 64, width: 188, height: 56, tone: "control"},
    {id: "dp", label: "kube-proxy / Envoy", sublabel: "updates iptables / EDS", x: 472, y: 64, width: 188, height: 56, tone: "warn"},
    {id: "drained", label: "Zero New Traffic", sublabel: "Pod IP removed", x: 702, y: 64, width: 162, height: 56, tone: "data"},
    {id: "kl", label: "kubelet", sublabel: "runs preStop: sleep 5", x: 238, y: 230, width: 188, height: 56, tone: "workload"},
    {id: "app", label: "booking PID 1", sublabel: "SIGTERM -> srv.Shutdown()", x: 472, y: 230, width: 188, height: 56, tone: "workload"},
    {id: "exit", label: "Clean Exit 0", sublabel: "(or SIGKILL 137 at 30s)", x: 702, y: 230, width: 162, height: 56, tone: "data"}
  ]}
  edges={[
    {id: "a1", from: "api", to: "ep", label: "Pod Terminating"},
    {id: "a2", from: "ep", to: "dp", label: "Watch / EDS"},
    {id: "a3", from: "dp", to: "drained", label: "Drop IP"},
    {id: "b1", from: "api", to: "kl", label: "Pod Terminating"},
    {id: "b2", from: "kl", to: "app", label: "5s later: SIGTERM"},
    {id: "b3", from: "app", to: "exit", label: "In-flight drained"}
  ]}
  steps={[
    {
      badge: "t = 0s · Trigger",
      title: "API server marks Pod Terminating (deletionTimestamp set)",
      description: "Both the EndpointSlice controller and the node's kubelet receive the Watch event in parallel—neither waits for the other.",
      activeNodes: ["api", "ep", "kl"],
      activeEdges: ["a1", "b1"]
    },
    {
      badge: "t = 0–5s · Race Window",
      title: "preStop sleeps 5s while Track A removes Pod IP",
      description: "kubelet runs preStop: sleep 5 inside the 30s grace timer. Meanwhile, EndpointSlice marks the Pod unready and kube-proxy/Envoy begin removing its IP.",
      activeNodes: ["ep", "dp", "kl"],
      activeEdges: ["a2", "a3"]
    },
    {
      badge: "t = ~2s · Network Clear",
      title: "kube-proxy and Envoy stop sending new requests",
      description: "Because preStop kept booking listening on :8082 during propagation, late-arriving requests still succeeded with zero 502/503 resets.",
      activeNodes: ["dp", "drained", "kl"],
      activeEdges: ["a3"]
    },
    {
      badge: "t = 5s · SIGTERM",
      title: "kubelet sends SIGTERM to PID 1",
      description: "After preStop exits, kubelet delivers SIGTERM. booking stops accepting new sockets and lets active HTTP handlers and DB calls finish.",
      activeNodes: ["kl", "app"],
      activeEdges: ["b2"]
    },
    {
      badge: "t < 30s · Clean Exit",
      title: "Process exits 0 within remaining 25s budget",
      description: "srv.Shutdown() closes cleanly and exits 0. If an app ignores SIGTERM (e.g., shell-form CMD), kubelet waits until t = 30s and sends SIGKILL (exit 137).",
      activeNodes: ["app", "exit"],
      activeEdges: ["b3"]
    }
  ]}
/>

### The three mechanisms and their exact boundaries

| Mechanism | Scope | What it actually does | What it does NOT do |
|---|---|---|---|
| `lifecycle.preStop` (`sleep 5`) | Kubelet → container | Delays `SIGTERM` by 5 seconds while the container remains alive and continues serving requests that arrive during EndpointSlice/Envoy propagation. (K8s 1.30+ also supports a native `sleep` action so distroless images need no `/bin/sh`.) | **Does not extend** `terminationGracePeriodSeconds` (a 5s `preStop` inside 30s leaves **25s** for `SIGTERM`), and **does not** trigger EndpointSlice removal—it runs in parallel with async propagation. |
| `SIGTERM` handler (`srv.Shutdown` / `uvicorn`) | Application (PID 1) | Stops accepting new connections, lets in-flight HTTP handlers complete, closes DB connections, and exits `0`. | Does not stop Envoy or `kube-proxy` from routing new packets to the Pod IP before EndpointSlice updates arrive. |
| `terminationGracePeriodSeconds` | Kubelet hard timer | Starts ticking the moment `preStop` begins (or `SIGTERM` if no `preStop`). If the container is still running when it expires, kubelet sends `SIGKILL` (`Exit Code 137`). | Does not guarantee the application finished draining; it is strictly a kill deadline. |

:::warning[The Linux PID 1 signal trap]
In Linux, PID 1 inside a PID namespace ignores `SIGTERM` and `SIGINT` unless the process explicitly registers a signal handler. If a container uses shell form (`CMD my-app` → `/bin/sh -c my-app`), `/bin/sh` is PID 1 and often does not forward `SIGTERM` to the child binary. The kubelet then waits the full `terminationGracePeriodSeconds` (30s) and sends `SIGKILL`. Always use exec form—such as `CMD ["/app/booking-service"]` in `stages/stage4/code/booking/Dockerfile` and `CMD ["python", "main.py"]` in `stages/stage4/code/identity/Dockerfile`—and register an explicit `SIGTERM` handler in application code.
:::

### Why StatefulSets get a longer grace period

In Stage 4, all 6 stateless app Deployments set `terminationGracePeriodSeconds: 30` with `preStop: sleep 5`. By contrast, `booking-db`, `flight-db`, `identity-db`, and `redis` StatefulSets set `terminationGracePeriodSeconds: 60` without a `preStop` sleep:

- PostgreSQL needs time to finish active transactions and write a clean shutdown checkpoint to its PVC so startup does not require lengthy WAL crash recovery.
- Redis (`--appendonly yes`) may need extra seconds to complete an AOF rewrite and final `fsync` to `/data` on a busy node.

## How Stage 4 coordinates preStop, Go srv.Shutdown, and Python uvicorn

### 1. Pod lifecycle configuration (`booking`)

*Source: `stages/stage4/k8s/apps/booking/booking-dep.yaml`*

```yaml
    spec:
      priorityClassName: apollo-airlines-app-critical
      serviceAccountName: booking
      terminationGracePeriodSeconds: 30  # Total budget for preStop (5s) + SIGTERM drain (25s)
      containers:
        - name: booking
          image: apollo11/booking:latest
          lifecycle:
            preStop:
              exec:
                command: ["/bin/sh", "-c", "sleep 5"]  # Hold SIGTERM while Envoy/kube-proxy drop Pod IP
```

### 2. Graceful `SIGTERM` drain in Go (`booking`)

*Source: `stages/stage4/code/booking/main.go`*

```go
	srv := &http.Server{Addr: ":" + port, Handler: r}

	go func() {
		logJSON("INFO", "booking-service", fmt.Sprintf("Starting on :%s", port), "", "")
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			logJSON("ERROR", "booking-service", fmt.Sprintf("Server error: %v", err), "", "")
		}
	}()

	// Register explicit signal handler for PID 1
	quit := make(chan os.Signal, 1)
	signal.Notify(quit, syscall.SIGTERM, syscall.SIGINT)
	<-quit
	logJSON("INFO", "booking-service", "Received SIGTERM, shutting down gracefully", "", "")

	// Drain in-flight HTTP requests before closing the DB pool
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if err := srv.Shutdown(shutdownCtx); err != nil {
		logJSON("ERROR", "booking-service", fmt.Sprintf("Shutdown error: %v", err), "", "")
	}

	if db != nil {
		if err := db.Close(); err != nil {
			logJSON("ERROR", "booking-service", fmt.Sprintf("DB close error: %v", err), "", "")
		}
	}
	logJSON("INFO", "booking-service", "Server stopped", "", "")
```

:::note[Subtle timing detail in `main.go`]
Notice `shutdownCtx` uses a 30-second timeout while `terminationGracePeriodSeconds` is `30` and `preStop` consumes `5` seconds. That means the kubelet's hard `SIGKILL` deadline arrives at `t = 30s` (25 seconds after `SIGTERM`). For normal HTTP requests (which complete in milliseconds), `srv.Shutdown()` returns almost immediately; for long-running handlers, sizing the application's internal shutdown context slightly *below* `terminationGracePeriodSeconds - preStopSeconds` (e.g., `20s`) ensures `db.Close()` always runs before `SIGKILL`.
:::

### 3. Graceful `SIGTERM` drain in Python (`identity`)

*Source: `stages/stage4/code/identity/main.py` and `stages/stage4/code/identity/Dockerfile`*

```python
if __name__ == "__main__":
    import uvicorn

    class LoggingServer(uvicorn.Server):
        def handle_exit(self, sig, frame):
            log_json("INFO", "identity-service", "Received SIGTERM, shutting down gracefully", trace_id="")
            super().handle_exit(sig, frame)

    port = int(os.getenv("PORT", "8080"))
    LoggingServer(uvicorn.Config(
        app,
        host="0.0.0.0",
        port=port,
        timeout_graceful_shutdown=30,
        access_log=False,
    )).run()
```

Two Python-specific details matter here:
1. **`uvicorn.Server.handle_exit` vs. `signal.signal(SIGTERM, ...)`:** Uvicorn registers its own `SIGTERM` handler that invokes `Server.handle_exit` to stop accepting new connections and wait up to `timeout_graceful_shutdown=30` seconds for in-flight FastAPI requests. Overriding the signal directly with `signal.signal()` would log the message and suppress uvicorn's exit sequence, leaving the process hung until `SIGKILL`.
2. **`CMD ["python", "main.py"]` vs. `uvicorn main:app`:** `stages/stage4/code/identity/Dockerfile` launches `CMD ["python", "main.py"]` specifically so the `if __name__ == "__main__":` block executes `LoggingServer`. Running `uvicorn main:app` from the CLI would bypass `__main__` and skip both `LoggingServer` and `timeout_graceful_shutdown=30`.

### 4. Discover lifecycle and grace-period fields with `kubectl explain`

```bash
kubectl explain pod.spec.terminationGracePeriodSeconds
kubectl explain pod.spec.containers.lifecycle.preStop
kubectl explain pod.spec.containers.lifecycle.preStop.sleep
kubectl apply -f stages/stage4/k8s/apps/booking/booking-dep.yaml --dry-run=server
```

## Lab: trace preStop + SIGTERM draining vs. an ignored SIGTERM

### 1. Inspect graceful shutdown across a rolling restart

Open two terminals. In Terminal 1, stream logs from one running `booking` Pod with timestamps:

```bash
POD=$(kubectl get pod -n apollo-airlines-apps -l app=booking -o jsonpath='{.items[0].metadata.name}')
kubectl logs -n apollo-airlines-apps "$POD" -f --timestamps
```

In Terminal 2, trigger a rolling restart of `booking`:

```bash
kubectl rollout restart deployment/booking -n apollo-airlines-apps
kubectl rollout status deployment/booking -n apollo-airlines-apps
```

Expected output in Terminal 1 (~5 seconds after the Pod enters `Terminating`):

```text
2026-10-24T10:15:05.112Z {"level":"INFO","message":"Received SIGTERM, shutting down gracefully","service":"booking-service","span_id":"","timestamp":"2026-10-24T10:15:05Z","trace_id":""}
2026-10-24T10:15:05.115Z {"level":"INFO","message":"Server stopped","service":"booking-service","span_id":"","timestamp":"2026-10-24T10:15:05Z","trace_id":""}
```

Confirm the `preStop` delay: the Pod stays in `Terminating` for ~5 seconds (during `sleep 5`), then logs `Received SIGTERM` and exits cleanly with status `0` in milliseconds.

### 2. Break: observe what happens when PID 1 ignores `SIGTERM`

Run a disposable Pod whose PID 1 traps and ignores `SIGTERM`, with a short 8-second grace period so you do not wait 30 seconds (the `apollo-airlines-limits` `LimitRange` automatically injects default CPU/memory requests and limits at admission time):

```bash
kubectl run sigterm-ignore-lab -n apollo-airlines-apps \
  --image=busybox:1.36 \
  --restart=Never \
  --overrides='{"spec":{"terminationGracePeriodSeconds":8}}' \
  -- sh -c 'trap "" TERM; echo "PID 1 ignoring SIGTERM"; sleep 300'

kubectl wait --for=condition=Ready pod/sigterm-ignore-lab -n apollo-airlines-apps --timeout=30s
time kubectl delete pod sigterm-ignore-lab -n apollo-airlines-apps
```

Expected output:

```text
pod "sigterm-ignore-lab" deleted
real    0m8.412s
```

Instead of exiting in under 1 second, deletion blocked for the entire 8-second `terminationGracePeriodSeconds` until the kubelet sent `SIGKILL` (`128 + 9 = Exit Code 137`).

### 3. Recover: verify clean cluster state

The disposable Pod is already deleted. Confirm both `booking` replicas are healthy and serving:

```bash
kubectl get pods -n apollo-airlines-apps -l app=booking
```

```text
NAME                       READY   STATUS    RESTARTS   AGE
booking-7c9d8f6b5-4x8lp    1/1     Running   0          2m
booking-7c9d8f6b5-9v2kt    1/1     Running   0          1m
```

To verify zero dropped requests end-to-end through Envoy Gateway during a live rolling restart, see `stages/stage4/scripts/verify.sh` (section 19). You can also practice authoring `preStop` and `terminationGracePeriodSeconds` on `booking-dep.yaml` in `learner-work/stage4/` (`bash learner-work/stage4/check.sh`).

## Diagnosing 502s, 30-second hangs, and Exit Code 137

| Symptom | Root cause | Diagnostic command | Fix |
|---|---|---|---|
| Every rolling restart produces brief `502 Bad Gateway` / `connection reset` errors | Missing `preStop` delay; app closes socket before Envoy Gateway / `kube-proxy` removes the Pod IP | Run a continuous `curl` loop against `booking.apollo.local` during `kubectl rollout restart` | Add `lifecycle.preStop` (`sleep 5`) so the Pod keeps serving during EndpointSlice propagation |
| Pods take exactly `30s` (full grace period) to terminate every time | PID 1 ignores `SIGTERM` (no signal handler, or shell wrapper not forwarding signals) | `kubectl logs <pod> --timestamps` (no shutdown log before termination) | Use exec-form `CMD` or `ENTRYPOINT` (like `CMD ["/app/booking-service"]`) and register a `SIGTERM` handler in the app |
| Container exits with `Exit Code 137` during shutdown | In-flight drain + `preStop` exceeded `terminationGracePeriodSeconds`, causing `SIGKILL` (or an OOMKill) | `kubectl describe pod <pod>` (check `Reason: OOMKilled` vs `Killing` event timing) | Increase `terminationGracePeriodSeconds` or bound request/drain timeouts below `gracePeriod - preStop` |
| `preStop` hook fails with `FailedPreStopHook` event | Distroless/scratch image lacks `/bin/sh` or `sleep` binary | `kubectl describe pod <pod>` (look for `FailedPreStopHook`) | Use an `httpGet` `preStop` hook, a `sleep` native action (`lifecycle.preStop.sleep.seconds`, K8s 1.30+), or include a static binary |

## Misconceptions about grace periods and signal handling

- **"`preStop` adds extra time on top of `terminationGracePeriodSeconds`."** False. `preStop` runs *inside* `terminationGracePeriodSeconds`. If `preStop` is `25s` and `terminationGracePeriodSeconds` is `30s`, your app only has `5s` left after `SIGTERM` before `SIGKILL`. (Kubernetes grants only a 2-second buffer if `preStop` itself exceeds the grace period.)
- **"Handling `SIGTERM` in Go or Python guarantees zero dropped requests."** False. Application signal handling does not control how fast EndpointSlices propagate to `kube-proxy` or Envoy Gateway. Without `preStop`, new requests still hit a closed socket during the propagation window.
- **"`kubectl logs --previous` shows logs from a deleted Pod."** False. `--previous` reads the previous container instance inside the *same* Pod (after a restart). Once a Pod object is deleted, its container logs are garbage-collected unless shipped to a log backend such as Loki (Stage 6).
- **"A fast exit (0.1s) is always better during a rollout."** False. Exiting before `preStop` finishes or before in-flight HTTP/DB transactions complete actively drops passenger traffic.

## Check your understanding

<details>
<summary>1. A Deployment has <code>terminationGracePeriodSeconds: 30</code> and a <code>preStop</code> hook of <code>sleep 10</code>. How many seconds does the application have to drain after receiving <code>SIGTERM</code>?</summary>

20 seconds. The 30-second grace timer begins when the Pod enters `Terminating` and `preStop` starts. After `sleep 10` completes, the kubelet sends `SIGTERM` with 20 seconds remaining before `SIGKILL`.
</details>

<details>
<summary>2. Why does Stage 4 configure <code>preStop: sleep 5</code> on <code>booking</code> when <code>stages/stage4/code/booking/main.go</code> already calls <code>srv.Shutdown()</code> on <code>SIGTERM</code>?</summary>

`srv.Shutdown()` immediately closes the listening socket and stops accepting new connections. Because EndpointSlice removal and Envoy/kube-proxy reprogramming happen asynchronously in parallel, new requests can still be routed to the Pod IP for a few seconds. `sleep 5` keeps the listener open during that propagation window before `SIGTERM` triggers `srv.Shutdown()`.
</details>

<details>
<summary>3. Your `booking` logs show <code>"Received SIGTERM, shutting down gracefully"</code> and <code>"Server stopped"</code> during a rollout. Does that prove zero client requests failed?</summary>

No. It only proves PID 1 caught `SIGTERM` and ran `srv.Shutdown()`. Proving zero dropped requests requires an external client sending traffic through Envoy Gateway across the entire rollout window and observing zero `5xx` or connection-reset errors.
</details>

<details>
<summary>4. Why do <code>booking-db</code> and <code>redis</code> use <code>terminationGracePeriodSeconds: 60</code> instead of <code>30</code>?</summary>

Stateful databases flush dirty buffers, finish active transactions, and write checkpoints (PostgreSQL) or AOF/RDB snapshots (Redis) on `SIGTERM`. Killing them at 30 seconds with `SIGKILL` risks unclean shutdowns, slow WAL crash recovery on restart, or truncated in-flight writes.
</details>

## Where this leads

Now that Pods start cleanly and drain without dropping traffic, the next chapter—[Requests, limits, and pressure](./requests-limits-and-pressure)—explains how Kubernetes allocates CPU and memory across nodes, enforces cgroup boundaries, and decides which Pods get evicted when a node runs out of resources. For the full Stage 4 lab, see [Stage 4](../../stage-4).

### References

- [Kubernetes Docs: Pod Lifecycle — Termination of Pods](https://kubernetes.io/docs/concepts/workloads/pods/pod-lifecycle/#pod-termination)
- [Kubernetes Docs: Container Lifecycle Hooks](https://kubernetes.io/docs/concepts/containers/container-lifecycle-hooks/)

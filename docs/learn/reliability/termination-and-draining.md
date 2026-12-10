---
title: "Termination and draining"
description: "Fix the async Pod termination race with preStop: sleep 5, terminationGracePeriodSeconds, and graceful Go/Python SIGTERM shutdown."
---

# Termination and draining

*Stage 4 · Flight Control*

:::info[What you will build and learn]
- See why deleting a Pod during live traffic drops requests without **`preStop`** and **`SIGTERM`** handling.
- Understand how `preStop: sleep 5`, `SIGTERM` draining (`srv.Shutdown` / `uvicorn`), and `terminationGracePeriodSeconds` (`30s`) fit together.
- Avoid the Linux `PID 1` shell-form `SIGTERM` trap in Dockerfiles.
- Trace a live graceful shutdown on `booking` in `apollo-airlines-apps`.
:::

## The race when a Pod terminates

<GracefulShutdownViz />

When Kubernetes deletes a Pod (for a rolling update or scale-down), **two things happen in parallel**:
1. The control plane removes the Pod's IP from `EndpointSlice`, and `kube-proxy`/Envoy update routing rules across nodes (**takes a second or two**).
2. `kubelet` starts shutting down the container on the worker node.

If `kubelet` sends `SIGTERM` immediately and the app quits on the spot, packets still arriving during that 1–2 second routing lag hit a closed socket and fail!

Stage 4 fixes this in two steps:
1. **`preStop: sleep 5`:** Holds the container open and serving for 5 seconds while Envoy and `kube-proxy` finish removing its IP.
2. **Graceful `SIGTERM` handler:** Stops accepting new connections, drains active in-flight HTTP requests (`srv.Shutdown` in Go; `LoggingServer.handle_exit` with `timeout_graceful_shutdown=30` in Python `identity`), closes DB connections, and exits `0`.

```yaml
# stages/stage4/k8s/apps/booking/booking-dep.yaml (excerpt)
      terminationGracePeriodSeconds: 30    # Total clock for preStop (5s) + SIGTERM drain (25s)
      containers:
        - name: booking
          lifecycle:
            preStop:
              exec:
                command: ["/bin/sh", "-c", "sleep 5"]
```

**Key timing rule:** `preStop` runs **inside** `terminationGracePeriodSeconds`—it does *not* add 5 extra seconds! Apollo's apps set their own drain timeout to 30 s (`srv.Shutdown` context, `timeout_graceful_shutdown=30`), which is longer than the ~25 s left after `preStop`. A drain still running at that point is cut off by `SIGKILL`; keep the app timeout at or below grace period minus `preStop`. If a container hasn't exited when the 30s clock runs out, `kubelet` sends `SIGKILL` (`Exit 137`). Databases (`booking-db`, `redis`) use `60s` with no `preStop` so Postgres/Redis can flush cleanly to disk.

:::warning[The PID 1 shell-form trap]
Using shell form (`CMD my-app` → `/bin/sh -c my-app`) in a Dockerfile makes `/bin/sh` PID 1, which often swallows `SIGTERM` so your app never drains and gets `SIGKILL`ed 30s later. Always use exec form (`CMD ["/app/booking-service"]`, `CMD ["python", "main.py"]`).
:::

- **Distroless-safe `preStop`:** Calling `/bin/sh -c "sleep 5"` fails on shell-less distroless images (see [Debugging distroless Pods](./distroless-debugging)). Use Kubernetes' native `preStop: {sleep: {seconds: 5}}` hook (GA in K8s 1.32) or an `httpGet` hook instead.
- **Rolling updates do not consult PDBs:** Deployment `strategy.rollingUpdate` fields (`maxSurge`, `maxUnavailable`, `minReadySeconds`) govern normal deploy pacing—only the **Eviction API** (`kubectl drain`, node upgrades, VPA evictions) checks `PodDisruptionBudget`s.

## Watch a live graceful drain on `booking`

```bash
NS=apollo-airlines-apps
P=$(kubectl get pod -n $NS -l app=booking -o jsonpath='{.items[0].metadata.name}')
kubectl logs -n $NS "$P" -f --timestamps &
LOG_PID=$!
kubectl delete pod -n $NS "$P" --wait=false
sleep 12
kill "$LOG_PID" 2>/dev/null || true
```

Look for `"Received SIGTERM, shutting down gracefully"` ~5 seconds after `delete`, followed by clean exit `0`.

The log proves the order of events, not that no request failed. To measure the effect, send continuous requests through the Gateway during `kubectl rollout restart deploy/booking`, count the status codes, then repeat with the `preStop` hook removed. That reversible exercise is Task 7 in [Operate drains, disruptions and probe failures](../../operate/drains-and-disruptions.md#task-7-measure-what-prestop-buys-during-a-rollout). Expect the difference to be small and machine-dependent: `preStop` narrows a race, it does not guarantee zero errors.

## Debugging Pods stuck in `Terminating`

| What you see | How to check | Meaning & safe action |
|---|---|---|
| `preStop` / grace countdown still running | `kubectl describe pod <pod> -n apollo-airlines-apps` → Events (`Killing`) | Normal during the first `30s` (`60s` for DBs); wait for `preStop` (`5s`) + drain to finish. |
| Exits only at exact `terminationGracePeriodSeconds` (`Exit 137`) | `kubectl logs <pod> -n apollo-airlines-apps --previous` | Process ignored `SIGTERM` (missing handler or shell-form `PID 1`); fix Dockerfile `CMD [...]` / signal handler. |
| Still `Terminating` well past grace period | `kubectl get pod <pod> -n apollo-airlines-apps -o jsonpath='{.metadata.finalizers}{"\n"}'` | A finalizer or node/kubelet loss is holding deletion. **Never** run `--force --grace-period=0` on a **StatefulSet** Pod (`booking-db-0`) unless the old node is confirmed dead—force-deleting can leave a second Pod mounting the same RWO volume simultaneously and corrupting `PGDATA`. |

## Check your understanding

<KnowledgeCheck
  title="Check your understanding: termination and draining"
  questions={[
    {
      question: "A Pod has terminationGracePeriodSeconds: 30 and preStop: sleep 5. How long does the app have to drain after receiving SIGTERM?",
      options: [
        "35 seconds (preStop adds to the grace period).",
        "25 seconds (preStop runs inside the 30-second grace period before SIGTERM is sent).",
        "5 seconds total."
      ],
      answer: 1,
      explanation: "The terminationGracePeriodSeconds timer starts as soon as preStop begins—leaving 30 - 5 = 25 seconds for graceful shutdown."
    },
    {
      question: "Why does Stage 4 add preStop: sleep 5 before sending SIGTERM to booking?",
      options: [
        "To let EndpointSlice, kube-proxy, and Envoy remove the Pod IP before booking closes its listening port.",
        "To pause database writes for 5 seconds.",
        "Because Go cannot handle SIGTERM immediately."
      ],
      answer: 0,
      explanation: "Endpoint removal propagates asynchronously; preStop gives routing rules time to stop sending new traffic to the terminating Pod."
    },
    {
      question: "Why must Dockerfiles use exec form (CMD [\"/app/booking-service\"]) instead of shell form for graceful SIGTERM shutdown?",
      options: [
        "Shell form runs /bin/sh as PID 1, which often does not forward SIGTERM to the child process.",
        "Exec form disables SIGKILL.",
        "Shell form deletes environment variables."
      ],
      answer: 0,
      explanation: "Without exec form, the application never receives SIGTERM and hangs until kubelet forces SIGKILL at terminationGracePeriodSeconds."
    }
  ]}
/>

Next: [Requests, limits and pressure](./requests-limits-and-pressure) covers CPU throttling vs. memory OOMKills, `Guaranteed` QoS, and namespace quotas.

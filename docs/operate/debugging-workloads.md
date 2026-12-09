---
title: "Debug broken workloads"
description: "A systematic method for Pending, ImagePullBackOff, CrashLoopBackOff, CreateContainerConfigError, OOMKilled and not-Ready Pods, practised on six hidden faults injected into the running Stage 1 airline by learner-work/stage1/mystery-faults.sh."
---

# Debug broken workloads

*Runbook · Stage 1 (`apollo-airlines`), works on any later stage*

The Ignition and Stage 1 walkthroughs break things on purpose and name the cause in advance. This page goes the other way. A script breaks the airline without telling you how, and you find the cause with the same five rungs of evidence.

**You will be able to:**

- Name the component responsible for a failure from one `kubectl get pod -o wide` line.
- Climb the evidence ladder and stop at the first rung that explains the symptom.
- Diagnose and fix a crash loop, a readiness cascade, a missing config key, a Service port mismatch, a stale credential and a missing image, without being told which one it is.

:::caution[Unverified]
The six faults are implemented in `Apollo11/learner-work/stage1/mystery-faults.sh` against the Stage 1 manifests and service code at the pinned commit. The script and the expected output below have not yet been run on a live cluster. Event wording varies between Kubernetes versions.
:::

## Before you start

- **Cluster:** `kind-apollo11` (or `kind-apollo11-dev`) with Stage 1 applied and `bash stages/stage1/scripts/verify.sh` passing.
- **Run commands from:** the `Apollo11` repo root.
- **Namespace on the context** saves typing (undo it with `--namespace=default` when you leave Stage 1):

```bash
kubectl config set-context --current --namespace=apollo-airlines
```

## The method

### The evidence ladder

| Rung | Command | Question it answers |
|---|---|---|
| 1. Snapshot | `kubectl get deploy,rs,pods,svc -o wide` | Which object is unhealthy? Which phase or reason? Is a node assigned? |
| 2. Events | `kubectl events --for pod/<pod>` · `kubectl events --types=Warning` | What did the scheduler, kubelet or a controller decide, in order? |
| 3. Spec and conditions | `kubectl describe pod/<pod>` (or `svc/`, `deploy/`) | Which image, env sources, probes, ports and conditions? |
| 4. Logs | `kubectl logs <pod>` · `kubectl logs <pod> --previous` | What did the process say before it failed? |
| 5. Behaviour | `kubectl port-forward …` + `curl` | Does a real request get the right answer? |

- **Stop at the first rung that explains the symptom.** A `Pending` Pod has no logs, so rung 4 is useless there. Read rung 2.
- **Never skip rung 5 after a fix.** `Running` only means the process exists.

### Read the snapshot line first

| `STATUS` / `READY` | `NODE` | Who acted last | Go to |
|---|---|---|---|
| `Pending` | `<none>` | Scheduler: no node fits | Rung 2, `FailedScheduling` |
| `ErrImagePull` / `ImagePullBackOff` | set | Kubelet: cannot get the image | Rung 2, `Failed to pull image` |
| `CreateContainerConfigError` | set | Kubelet: a ConfigMap, Secret or key is missing | Rung 2. There are no logs; the container never started |
| `CrashLoopBackOff`, `RESTARTS` rising | set | Your process exits, or a liveness probe kills it | Rung 2 (probe events), then rung 4 `--previous` |
| `OOMKilled` in `Last State` | set | Kernel: memory limit exceeded (exit 137) | Rung 3, `Last State: Terminated, Reason: OOMKilled` |
| `Running`, `0/1`, `RESTARTS 0` | set | Readiness probe fails; the Pod gets no Service traffic | Rung 3 probe failure, then call the probe yourself |
| `Running`, `1/1`, callers still fail | set | Not the Pod: Service selector or `targetPort` | `describe svc`, EndpointSlice ports |

### Know what a stalled rollout looks like

Stage 1 Deployments run 2 replicas with the default `maxSurge`/`maxUnavailable` of 25%, which rounds to 1 extra Pod and 0 unavailable. A broken template therefore produces **one** bad new Pod while both old Pods keep serving:

```bash
kubectl get rs -l app=<name>                     # new RS 1 desired / 0 ready, old RS 2/2
kubectl rollout status deploy/<name> --timeout=30s   # times out
```

The failing Pod is always in the **newest** ReplicaSet. Pick it with:

```bash
kubectl get pods -l app=<name> --sort-by=.metadata.creationTimestamp | tail -n 1
```

## Task 1: Run one mystery fault

```bash
bash learner-work/stage1/mystery-faults.sh inject          # random; or: inject 4
```

Expected (the symptom line depends on the fault):

```text
=== Stage 1 mystery fault injected on kind-apollo11 (namespace apollo-airlines) ===
Symptom: booking Pods are 2/2 Running and Ready, but requests through Service/booking fail.
...
Stuck? learner-work/stage1/mystery-faults.sh hint  ·  Give up? ... answer
```

1. Wait about a minute. Some faults (probe failures, crash loops) need time to show.
2. Climb the ladder. Write down the rung and the exact line that proved the cause, using `learner-work/EVIDENCE_TEMPLATE.md`.
3. Fix it with `kubectl` only. Prefer the smallest change that returns the cluster to the files in `stages/stage1/k8s`.
4. Prove it:

```bash
bash learner-work/stage1/mystery-faults.sh verify
```

```text
[PASS] deploy/identity-db 1/1 ready and updated
...
[PASS] svc/booking targetPort 8082
[PASS] booking /readyz through Service returns 200 (DB, identity, flight, notification all reachable)
Recovered: Stage 1 is healthy.
```

5. Compare with `mystery-faults.sh answer`, then `mystery-faults.sh reset` before the next fault. Work through all six.

| If it fails | Cause | Fix |
|---|---|---|
| `Refusing context …` | Current context is not an Apollo kind cluster | `--context kind-apollo11` |
| `Stage 1 is not running` | `apollo-airlines` was torn down | `bash stages/stage1/scripts/apply.sh --skip-build` |
| `Fault already injected` | A previous fault was never reset | `mystery-faults.sh reset` |
| `verify` still fails after your fix | A rollout is still in progress, or the fix only patched the symptom | `kubectl rollout status deploy/<name>`; re-read the `[FAIL]` line |

## Task 2: Hints and answers

Open these only after you have tried the ladder. Each fault is described by its symptom, not its number.

<details>
<summary>"One search Pod keeps restarting and the rollout never finishes"</summary>

- **Hint:** rung 2 for the restarting Pod. Which probe fails, on which port? Then rung 4 with `--previous`: which port did the process announce?
- **Evidence:**

```bash
POD=$(kubectl get pods -l app=search --sort-by=.metadata.creationTimestamp -o name | tail -n 1)
kubectl events --for "$POD"            # Liveness probe failed: ... :8083/healthz: connect: connection refused
kubectl logs "$POD" --previous | tail -n 3   # Listening and serving HTTP on :9090
kubectl get deploy search -o jsonpath='{.spec.template.spec.containers[0].env}'
```

- **Cause:** env `PORT` was overridden to `9090`. search reads `PORT` (`stages/stage1/code/search/main.go`), so it listens on 9090 while both probes target 8083. The liveness probe makes the kubelet kill the container until it reaches `CrashLoopBackOff`.
- **Fix:** `kubectl rollout undo deploy/search`, or restore the file with `kubectl replace --save-config -f stages/stage1/k8s/apps/search/search-dep.yaml`.
- **Lesson:** a crash loop caused by a probe has an empty error in the logs. The events name the probe.
</details>

<details>
<summary>"booking and search are Running but 0/1 Ready"</summary>

- **Hint:** describe a 0/1 Pod, then ask the probe endpoint yourself through a Pod port-forward. The JSON names the dependency.
- **Evidence:**

```bash
kubectl describe pod -l app=booking | grep -m1 'Readiness probe failed'   # statuscode: 503
BOOKING=$(kubectl get pod -l app=booking -o jsonpath='{.items[0].metadata.name}')
kubectl port-forward pod/$BOOKING 18082:8082 >/dev/null 2>&1 & PF=$!; sleep 2
curl -s localhost:18082/readyz; echo   # {"detail":"flight readiness request failed: ...","status":"error"}
kill $PF
kubectl get deploy flight              # READY 0/0
```

- **Cause:** `deploy/flight` was scaled to 0. booking's `/readyz` checks its DB plus identity, flight and notification (`stages/stage1/code/booking/main.go`); search's checks flight. With no flight endpoints, both report 503.
- **Fix:** `kubectl scale deploy/flight --replicas=2`.
- **Lessons:**
  - Port-forward to a **Pod** works even when the Pod is not Ready. Port-forward to a Service picks a Pod by selector, not by readiness.
  - The broken object is often not the one showing the symptom.
</details>

<details>
<summary>"A notification change never finishes rolling out"</summary>

- **Hint:** read the new Pod's `STATUS` column. It is not a crash.
- **Evidence:**

```bash
kubectl get pods -l app=notification                   # one Pod in CreateContainerConfigError
POD=$(kubectl get pods -l app=notification --sort-by=.metadata.creationTimestamp -o name | tail -n 1)
kubectl events --for "$POD"   # couldn't find key NOTIFY_URL in ConfigMap apollo-airlines/apollo-airlines-config
kubectl logs "$POD"           # error: container is waiting to start
```

- **Cause:** an env entry references key `NOTIFY_URL`, which `apollo-airlines-config` does not have. The kubelet refuses to start the container.
- **Fix:** `kubectl rollout undo deploy/notification`. If the key is really needed, add it to the ConfigMap or mark the reference `optional: true`.
</details>

<details>
<summary>"booking is 2/2 Ready but requests through the Service fail"</summary>

- **Hint:** the Pods are fine. Compare the Service's `TargetPort` with the container port.
- **Evidence:**

```bash
kubectl describe svc booking | grep -E 'Port|Endpoints'   # TargetPort: 8081/TCP
kubectl get endpointslice -l kubernetes.io/service-name=booking \
  -o jsonpath='{.items[0].ports}'; echo                    # port 8081
kubectl get deploy booking -o jsonpath='{.spec.template.spec.containers[0].ports}'; echo   # 8082
```

- **Cause:** `targetPort` was changed to 8081. The EndpointSlice is populated, so `kubectl get endpointslice` looks healthy. Every connection goes to a port nothing listens on.
- **Fix:** `kubectl apply -f stages/stage1/k8s/apps/booking/booking-svc.yaml`.
</details>

<details>
<summary>"A routine booking restart never finishes"</summary>

- **Hint:** read the logs of the new booking Pod. What does it retry at start-up, and where does that value come from?
- **Evidence:**

```bash
POD=$(kubectl get pods -l app=booking --sort-by=.metadata.creationTimestamp -o name | tail -n 1)
kubectl logs "$POD" | grep -m1 'DB not ready'   # pq: password authentication failed for user "postgres"
kubectl get secret apollo-airlines-secrets -o jsonpath='{.data.POSTGRES_PASSWORD}' | base64 -d; echo
```

- **Cause:** the Secret's `POSTGRES_PASSWORD` was changed, but `booking-db` set its password once, at initdb. The old booking Pods still hold the old value in their environment; only the new Pod reads the new one.
- **Fix:** `kubectl replace -f stages/stage1/k8s/config/secrets.yaml`, then `kubectl rollout restart deploy/booking`. `rollout undo` alone does not help: the Secret is still wrong.
- **Lesson:** this is the [ConfigMaps and Secrets](../learn/workloads/configmaps-and-secrets.md) "read once at start-up" rule turned into an outage. It appears only on the next restart, which may be days later.
</details>

<details>
<summary>"A frontend update never starts its container"</summary>

- **Hint:** rung 1 status, rung 2 kubelet events, then look at which tags exist inside the kind nodes.
- **Evidence:**

```bash
kubectl get pods -l app=frontend                        # ErrImagePull / ImagePullBackOff
POD=$(kubectl get pods -l app=frontend --sort-by=.metadata.creationTimestamp -o name | tail -n 1)
kubectl events --for "$POD"   # Failed to pull image "apollo11/frontend:dev": ... not found / access denied
docker exec apollo11-worker crictl images | grep frontend   # only :latest
```

- **Cause:** the image was set to `apollo11/frontend:dev`. That tag was never built or loaded into kind, so the kubelet tries Docker Hub.
- **Fix:** `kubectl rollout undo deploy/frontend`, or build and load the tag ([Operate kind clusters, Task 3](./kind-operations.md#task-3-load-a-locally-built-image)).
</details>

## Task 3: Two failures the drill does not inject

Both are covered hands-on elsewhere. Use the same ladder.

| Failure | Where to practise | The line that proves it |
|---|---|---|
| `Pending` (no node fits) | [Ignition walkthrough, Step 8](../ignition.md#step-8-see-what-a-stuck-pod-looks-like) (`needs-ssd`); capacity in [Stage 4](../stage-4.md) | `FailedScheduling … didn't match Pod's node affinity/selector` |
| `OOMKilled` (exit 137) | [Stage 4](../stage-4.md) memory-limit demo | `kubectl get pod <p> -o jsonpath='{.status.containerStatuses[0].lastState.terminated.reason}'` → `OOMKilled` |

## Check yourself

<details>
<summary>A Pod shows `CreateContainerConfigError`. Why does `kubectl logs --previous` not help?</summary>

The container never started, so there is no current or previous container log. The cause is in the events: a missing ConfigMap, Secret or key.
</details>

<details>
<summary>All Pods are `1/1 Running`, yet `curl` through the Service fails. Which two objects do you compare?</summary>

The Service (`spec.selector`, `spec.ports[].targetPort`) and the Pod template (`metadata.labels`, `containerPort`). Check the EndpointSlice too: no endpoints means a selector or readiness problem; endpoints on the wrong port mean a `targetPort` problem.
</details>

<details>
<summary>A new Pod restarts every 30 seconds and its logs show no error. Where do you look next?</summary>

At the events. A liveness probe that fails makes the kubelet kill a healthy-looking process. The events say `Liveness probe failed` and name the path and port.
</details>

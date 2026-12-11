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
`Apollo11/learner-work/stage1/mystery-faults.sh` is **newer than the pinned commit (`18c887e`)** and lives on `Apollo11` `main` (see [setup](../labs/setup#the-learner-work-author-before-bootstrap-labs)). Neither the script nor the expected output below has yet been run on a live cluster; event wording varies between Kubernetes versions. If your checkout is on `18c887e` and lacks `mystery-faults.sh`, use the manual injection fallback under [Fault-drill hints and multi-tool solutions](#fault-drill-hints-and-multi-tool-solutions) or work from `main`.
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

<DiagnosticTree
  title="Stage 1 Snapshot Triage: From kubectl get pod to First Command"
  subtitle="Select the Pod/Service symptom you see in Rung 1 to identify who acted last and which rung to inspect next."
  branches={[
    {
      id: "pending",
      symptom: "Pending (NODE <none>)",
      badge: "Scheduler",
      tone: "warn",
      owner: "kube-scheduler (no node fits)",
      command: "kubectl events --for pod/<pod> -n apollo-airlines",
      lookFor: "FailedScheduling events (nodeSelector, taint, or insufficient CPU/RAM). There are no logs yet.",
      fix: "Fix node labels/tolerations or free node capacity so the scheduler can bind spec.nodeName."
    },
    {
      id: "imgpull",
      symptom: "ErrImagePull / ImagePullBackOff",
      badge: "kubelet / CRI",
      tone: "danger",
      owner: "kubelet + containerd",
      command: "kubectl events --for pod/<pod> -n apollo-airlines",
      lookFor: "Failed to pull image — wrong tag or local :latest tag never loaded via kind load.",
      fix: "Roll back the broken tag or build & load the image into kind nodes."
    },
    {
      id: "cfgerr",
      symptom: "CreateContainerConfigError",
      badge: "Missing key",
      tone: "warn",
      owner: "kubelet (ConfigMap / Secret lookup)",
      command: "kubectl events --for pod/<pod> -n apollo-airlines",
      lookFor: "Couldn't find key <KEY> in ConfigMap or Secret. Container never started, so logs are empty.",
      fix: "Restore the missing key in apollo-airlines-config / apollo-airlines-secrets (or undo the Deployment)."
    },
    {
      id: "crash",
      symptom: "CrashLoopBackOff",
      badge: "RESTARTS rising",
      tone: "danger",
      owner: "App process or livenessProbe",
      command: "kubectl logs <pod> -n apollo-airlines --previous",
      lookFor: "Startup exception (e.g. bad DB password) or Liveness probe failed events killing a wrong-port container.",
      fix: "Fix the env/Secret mismatch (then rollout restart) or align PORT with probe port."
    },
    {
      id: "oom",
      symptom: "OOMKilled (Last State)",
      badge: "Exit 137",
      tone: "danger",
      owner: "Linux kernel cgroup OOM killer",
      command: "kubectl describe pod <pod> -n apollo-airlines | grep -A4 'Last State'",
      lookFor: "Last State: Terminated, Reason: OOMKilled, Exit Code: 137.",
      fix: "Raise memory limits or investigate memory leak (covered deeply in Stage 4)."
    },
    {
      id: "notready",
      symptom: "Running 0/1 (RESTARTS 0)",
      badge: "Readiness 503",
      tone: "control",
      owner: "readinessProbe (/readyz)",
      command: "kubectl port-forward -n apollo-airlines pod/<pod> 18082:8082 & sleep 2; curl -s localhost:18082/readyz",
      lookFor: "Readiness probe failed (503); /readyz JSON detail names the broken upstream dependency (e.g. flight).",
      fix: "Fix the upstream dependency Deployment/Service; affected Pods turn 1/1 automatically."
    },
    {
      id: "svc-bad",
      symptom: "Running 1/1, callers still fail",
      badge: "Selector / targetPort",
      tone: "edge",
      owner: "Service spec.selector or targetPort",
      command: "kubectl get endpointslice -n apollo-airlines -l kubernetes.io/service-name=<svc> -o wide",
      lookFor: "Empty EndpointSlice (<unset>) or EndpointSlice PORTS differing from containerPort.",
      fix: "Match Service selector to Pod labels and targetPort to the container's listening port."
    }
  ]}
/>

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

## Task 4: Multi-tool rounds with `fault-drill.sh` (kubectl, k9s, Headlamp)

Once you can climb the ladder with `kubectl`, practise the same discipline using `k9s` and Headlamp without falling back to `kubectl` for inspection. [`stages/stage1/scripts/fault-drill.sh`](https://github.com/darshan-raul/Apollo11/blob/main/stages/stage1/scripts/fault-drill.sh) injects one of four hidden faults into `apollo-airlines` and verifies recovery:

```bash
bash stages/stage1/scripts/fault-drill.sh --list                     # symptoms only, no changes
bash stages/stage1/scripts/fault-drill.sh --inject                   # one random fault
bash stages/stage1/scripts/fault-drill.sh --inject-id <id>           # a specific fault
bash stages/stage1/scripts/fault-drill.sh --verify                   # checks your fix, clears the drill
bash stages/stage1/scripts/fault-drill.sh --restore                  # give up: re-apply the Stage 1 files
```

All actions accept `--context kind-apollo11-dev` and refuse any other context. Only one drill can be active at a time.

:::caution[Unverified]
`stages/stage1/scripts/fault-drill.sh` is newer than the pinned commit (`18c887e`) and has not yet been run in a recorded live lifecycle. If your checkout lacks the script, use the manual injection fallback below (ask someone else to run one command for you so the fault stays hidden). Symptoms and solutions are derived from the Stage 1 manifests and service code.
:::

### Three tool rounds

- **Round 1 (`kubectl` only):** run `--inject` and solve with `kubectl` and `curl` only (no `--restore`, no reading the script).
- **Round 2 (`k9s` only):** launch `k9s --context kind-apollo11 -n apollo-airlines` (without `--readonly`). Do rungs 1–4 in [k9s](../flight-deck/k9s.md) only (no `kubectl` in another terminal); fix in `k9s` (`e` to edit, `s` to scale, `r` to restart) or apply a manifest, and use `Shift-F` for rung 5 port-forward.
- **Round 3 (Headlamp only):** do rungs 1–4 in [Headlamp](../flight-deck/headlamp.md) only (see also [Operate k9s and Headlamp](./k9s-and-headlamp.md)). Fix via Headlamp's **Edit** YAML view or by applying a manifest, and use Headlamp's port-forward button for rung 5.

### Fault-drill hints and multi-tool solutions

<details>
<summary><code>flight-selector</code>: search and booking drop to 0/1 Ready although nobody changed them</summary>

- **What broke:** `svc/flight` selector was patched to `app: flight-v2`. No Pod carries that label, so its EndpointSlice is empty. `booking` and `search` check `flight` in `/readyz`, fail (`503`), and drop out of their own Services.
- **kubectl path:**
  ```bash
  kubectl get pods                                                     # booking/search 0/1, flight 1/1
  kubectl events --types=Warning | grep -i readiness
  kubectl exec deploy/booking -- wget -qO- http://127.0.0.1:8082/readyz; echo
  kubectl get endpointslice -l kubernetes.io/service-name=flight       # ENDPOINTS <unset>
  kubectl get svc flight -o jsonpath='{.spec.selector}{"\n"}'          # {"app":"flight-v2"}
  ```
- **k9s path:** `:pods` (`READY` column) → `d` on a booking Pod (Readiness probe failed) → `:svc`, `d` on `flight` (`Selector: app=flight-v2`, `Endpoints: <none>`) → `:pods`, `y` on a flight Pod (`app: flight`).
- **Headlamp path:** Workloads → Pods (booking/search not ready) → booking Pod Events → Network → Services → `flight` (selector `app=flight-v2`, no endpoints); Map shows `flight` disconnected from its Pods.
- **Fix:** `kubectl diff -f stages/stage1/k8s/apps/flight/flight-svc.yaml` then `kubectl apply -f` it (or patch/edit the selector to `app: flight`). `booking` and `search` recover on their own without restarting.

</details>

<details>
<summary><code>booking-target-port</code>: booking calls fail while every booking Pod reports 1/1 Ready</summary>

- **What broke:** `svc/booking` `targetPort` was changed from `8082` to `8083`. Readiness probes hit the container port directly, so Pods stay `1/1 Ready` while Service callers hit a closed port.
- **kubectl path:**
  ```bash
  kubectl get pods -l app=booking                                      # 2/2 Ready, 0 restarts
  kubectl get endpointslice -l kubernetes.io/service-name=booking -o wide   # PORTS 8083
  kubectl port-forward svc/booking 18082:8082 &
  curl -s localhost:18082/readyz                                       # connection refused
  kubectl get svc booking -o jsonpath='{.spec.ports[0]}{"\n"}'
  kubectl get deploy booking -o jsonpath='{.spec.template.spec.containers[0].ports}{"\n"}'
  ```
- **k9s path:** `:svc` → `d` on `booking` (`TargetPort: 8083/TCP`) vs `:pods` → `y` on a booking Pod (`containerPort: 8082`). `Shift-F` on the Pod works; on the Service it fails.
- **Headlamp path:** Network → Services → `booking` (`8082 → 8083`); Workloads → Pods → booking Pod (`containerPort: 8082`).
- **Fix:** `kubectl apply -f stages/stage1/k8s/apps/booking/booking-svc.yaml` (diff first), or JSON patch `/spec/ports/0/targetPort` back to `8082`.

</details>

<details>
<summary><code>search-config-key</code>: a routine restart of search never finishes</summary>

- **What broke:** `PORT_SEARCH` was deleted from `apollo-airlines-config` and `deploy/search` restarted. The new Pod stays in `CreateContainerConfigError` while the two old Pods keep serving.
- **kubectl path:**
  ```bash
  kubectl get rs,pods -l app=search                                    # new RS 1 Pod, CreateContainerConfigError
  kubectl events --for pod/<new-search-pod>                            # couldn't find key PORT_SEARCH
  kubectl get cm apollo-airlines-config -o jsonpath='{.data.PORT_SEARCH}'   # empty
  ```
- **k9s path:** `:pods`, filter `/search` → `d` on the failing Pod → Events; `:cm` → `d` on `apollo-airlines-config` (`PORT_SEARCH` missing).
- **Headlamp path:** Workloads → Pods → new search Pod (status + Events); Configuration → Config Maps → `apollo-airlines-config`.
- **Fix:** `kubectl diff -f stages/stage1/k8s/config/configmap.yaml` then `kubectl apply -f` it. The kubelet retries the waiting Pod on its own; `kubectl rollout status deploy/search` completes without a second restart.

</details>

<details>
<summary><code>identity-probe-path</code>: an identity Deployment change never finishes rolling out</summary>

- **What broke:** `identity` readinessProbe path was changed from `/readyz` to `/ready`, which returns `404`. Three Pods exist (`maxSurge` 1): two old Ready Pods keep serving while the new Pod sits `Running 0/1`.
- **kubectl path:**
  ```bash
  kubectl get rs -l app=identity                                       # two ReplicaSets, new one 0 ready
  kubectl rollout history deploy/identity
  kubectl events --for pod/<new-identity-pod>                          # HTTP probe failed with statuscode: 404
  kubectl diff -f stages/stage1/k8s/apps/identity/identity-dep.yaml    # /ready -> /readyz
  ```
- **k9s path:** `:deploy` (`READY 2/2`, `UP-TO-DATE 1`) → `:rs` filtered `/identity` → `d` on the new Pod (probe events `404`).
- **Headlamp path:** Workloads → ReplicaSets (two for `identity`) → new Pod's Events; Deployment → Edit shows `/ready`.
- **Fix:** `kubectl apply -f stages/stage1/k8s/apps/identity/identity-dep.yaml`, or `kubectl rollout undo deploy/identity` (verify `kubectl diff` matches the file).

</details>

<details>
<summary>Manual injection fallback (only if your checkout lacks <code>fault-drill.sh</code>)</summary>

Run one command, work the matching symptom, and restore with `kubectl apply -f` on the file named in the solution above:

```bash
# flight-selector
kubectl patch svc flight -n apollo-airlines --type=merge -p '{"spec":{"selector":{"app":"flight-v2"}}}'
# booking-target-port
kubectl patch svc booking -n apollo-airlines --type=json -p '[{"op":"replace","path":"/spec/ports/0/targetPort","value":8083}]'
# search-config-key
kubectl patch configmap apollo-airlines-config -n apollo-airlines --type=json -p '[{"op":"remove","path":"/data/PORT_SEARCH"}]'
kubectl rollout restart deployment/search -n apollo-airlines
# identity-probe-path
kubectl patch deployment identity -n apollo-airlines --type=json -p '[{"op":"replace","path":"/spec/template/spec/containers/0/readinessProbe/httpGet/path","value":"/ready"}]'
```

</details>

| If it fails | Cause | Fix |
|---|---|---|
| `A Stage 1 fault drill is already active` | Previous drill was neither verified nor restored | `bash stages/stage1/scripts/fault-drill.sh --verify` or `--restore` |
| `Refusing context …` | Current context is not `kind-apollo11`/`-dev` | Pass `--context kind-apollo11` |
| `Stage 1 … is not deployed` | Stage 1 torn down | `bash stages/stage1/scripts/apply.sh` |
| `--verify` fails on a check you did not touch | Symptom patched via scaling or Pod labels instead of the broken object | Re-read the failing `[FAIL]` line; `kubectl diff -f` the Stage 1 file it names |
| `--verify` port-forward checks return `000` | Local port clash or slow rollout | Re-run `--verify` after `kubectl rollout status` completes |

Clean up any unfinished drill: `bash stages/stage1/scripts/fault-drill.sh --restore`.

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

**Next:** diagnose hidden faults using only the UIs in [Operate with k9s and Headlamp](./k9s-and-headlamp.md).

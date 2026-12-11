---
title: "Operate with k9s and Headlamp"
description: "Use k9s and Headlamp to change and fix workloads, not only inspect them: scale, restart, edit, shell, logs, port-forward and delete on a sandbox, then diagnose a hidden Stage 1 fault using only the UI."
---

# Operate with k9s and Headlamp

*Runbook · after Stage 1 (sandbox cluster for changes, `kind-apollo11` for diagnosis)*

The [k9s](../flight-deck/k9s.md) and [Headlamp](../flight-deck/headlamp.md) tutorials run read-only and repeat the Stage 1 checks. This page uses the mutating actions on a throwaway cluster, then gives each UI a real fault to find.

**You will be able to:**

- Scale, restart, edit, shell into, port-forward to and delete workloads from k9s and from Headlamp, and confirm each change with `kubectl`.
- Diagnose a hidden fault from `mystery-faults.sh` using only k9s, then only Headlamp.

:::caution[Unverified]
k9s key bindings follow the v0.50/v0.51 series and Headlamp labels follow recent desktop releases. Neither was captured from a live screen. If a key or menu differs, press `?` in k9s or use Headlamp's search box. The `kubectl` confirmation commands are the source of truth.
:::

## Before you start

- A sandbox with a Deployment to change. Use the `practice` namespace from [Contexts and a second cluster, Step 3](../flight-deck/contexts-and-clusters.md#step-3-inspect-break-recover-and-prove-behavior-on-the-sandbox), or create it:

```bash
kind create cluster --name apollo11-sandbox        # skip if it exists
kubectl --context kind-apollo11-sandbox create namespace practice
kubectl --context kind-apollo11-sandbox -n practice create deployment web --image=nginx:1.27-alpine --replicas=2
kubectl --context kind-apollo11-sandbox -n practice expose deployment web --port=80
```

- Stage 1 running on `kind-apollo11` for Task 3.
- k9s and Headlamp installed (see their tutorials).

## Task 1: Change a workload from k9s

```bash
k9s --context kind-apollo11-sandbox -n practice     # no --readonly: changes are allowed
```

Check the top-left `Context:` reads `kind-apollo11-sandbox` before every step. In a second terminal, keep a watch running:

```bash
kubectl --context kind-apollo11-sandbox -n practice get deploy,rs,pods -w
```

| Step | In k9s | Confirm with kubectl |
|---|---|---|
| 1. Scale | `:deploy`, select `web`, `s`, type `3`, confirm | `get deploy web` → `3/3` |
| 2. Restart | `:deploy`, select `web`, `r` (Restart), confirm | a new ReplicaSet appears; `rollout history deploy/web` gains a revision |
| 3. Edit | `:deploy`, select `web`, `e`, change `replicas: 2`, save and quit the editor | `get deploy web` → `2/2` |
| 4. Logs | `:pods`, select a `web` Pod, `l`; `0` for all lines, `t` toggles timestamps, `Esc` back | `kubectl logs <pod> --tail=5` shows the same lines |
| 5. Shell | `:pods`, select a Pod, `s`; run `ls /usr/share/nginx/html; exit` | `kubectl exec <pod> -- ls /usr/share/nginx/html` |
| 6. Port-forward | `:pods`, select a Pod, `Shift-F`, accept `80`, local port `18091` | `curl -sI localhost:18091 \| head -n1` → `HTTP/1.1 200 OK`; `:pf` lists the tunnel, `Ctrl-D` there stops it |
| 7. Delete | `:pods`, select a Pod, `Ctrl-D`, confirm | a replacement Pod appears; the ReplicaSet keeps `2` |
| 8. Breakage you cause | `:deploy`, `e`, change the image tag to `nginx:does-not-exist`, save | `:pods` shows one `ErrImagePull`; fix with `e` again, or `kubectl rollout undo deploy/web` |

| If it fails | Cause | Fix |
|---|---|---|
| Keys do nothing, menu shows no `s`/`e` | k9s started with `--readonly`, or `readOnly: true` in its config | Restart without `--readonly`; check `k9s info` for the config path |
| `e` opens no editor | `$EDITOR`/`$KUBE_EDITOR` unset | `export KUBE_EDITOR=nano` before starting k9s |
| Shell fails with `executable file not found` | Image has no `sh` | Use `kubectl debug` with a busybox ephemeral container |
| Changes hit the wrong cluster | Started without `--context` after a context switch | Quit, check `kubectl config current-context`, start with `--context` |

## Task 2: Change a workload from Headlamp

Open `kind-apollo11-sandbox` in the desktop app's cluster selector and set the namespace filter to `practice`.

| Step | In Headlamp | Confirm with kubectl |
|---|---|---|
| 1. Scale | Workloads → Deployments → `web` → Scale, set `3` | `get deploy web` → `3/3` |
| 2. Restart | Same page → Restart | new ReplicaSet appears |
| 3. Edit | Same page → Edit (YAML editor), set `replicas: 2`, Apply | `get deploy web` → `2/2` |
| 4. Logs | Workloads → Pods → a `web` Pod → Logs (container selector, timestamps, "show previous") | `kubectl logs <pod> --tail=5` |
| 5. Shell | Pod page → Terminal / Exec | `kubectl exec <pod> -- hostname` matches the Pod name |
| 6. Port-forward | Pod page → Ports → Forward (desktop app only) | `curl -sI localhost:<shown port>` → `200 OK` |
| 7. Delete | Pod page → Delete | replacement Pod appears |

- Headlamp has no read-only switch. What it can change depends only on the RBAC of the kubeconfig user, which on kind is cluster-admin.
- Desktop Headlamp does not change `current-context`. Your terminal still targets whatever `kubectl config current-context` says.

## Task 3: Diagnose a hidden fault with only the UI

*(Pin note: `learner-work/stage1/mystery-faults.sh` is newer than the pinned commit `18c887e` and lives on `Apollo11` `main` — see [setup](../labs/setup#the-learner-work-author-before-bootstrap-labs). If your checkout lacks `mystery-faults.sh`, use the manual injection fallback under [Debug broken workloads, Task 4](./debugging-workloads.md#fault-drill-hints-and-multi-tool-solutions).)*

On `kind-apollo11` with Stage 1 running:

```bash
bash learner-work/stage1/mystery-faults.sh inject
```

**Round 1, k9s only** (`k9s --context kind-apollo11 -n apollo-airlines --readonly`):

1. `:deploy`: find the Deployment whose `READY` or `UP-TO-DATE` is short.
2. `Enter` on it to list its Pods; the newest one is the suspect. Read `STATUS` and `RESTARTS`.
3. `d` on that Pod: read `State`, `Last State`, and the `Events:` at the bottom.
4. `l`, then `p` for the previous container's logs if it restarted.
5. If every Pod is `1/1`: `:svc`, `d` on the Service, compare `TargetPort` with the Pod's container port; `:endpointslices`, `y`, check `ports` and `conditions.ready`.
6. Fix it with `kubectl` (k9s is read-only here), then `mystery-faults.sh verify`.

**Round 2, Headlamp only**: `mystery-faults.sh reset`, `inject` again, and use:

1. Workloads → Deployments: the one not fully ready.
2. **Map** view for `apollo-airlines`: a Service drawn with no Pods, or a Deployment with a red Pod.
3. The Pod page: Status, Conditions and the Events section; Logs with "show previous".
4. Network → Services → the Service's ports, compared with the Pod's container port.

Answers are collapsed on [Debug broken workloads](./debugging-workloads.md#task-2-hints-and-answers). Run `mystery-faults.sh reset` when done.

## Clean up

```bash
kind delete cluster --name apollo11-sandbox
kubectl config use-context kind-apollo11
```

## Check yourself

<details>
<summary>k9s `--readonly` is set. Is the cluster safe from you?</summary>

No. `--readonly` only disables k9s keystrokes. `kubectl` with the same kubeconfig can still change anything your user's RBAC allows.
</details>

<details>
<summary>Which UI view finds a Service `targetPort` mistake fastest?</summary>

k9s `:svc` + `d` (or Headlamp's Service page). Compare `TargetPort` with the Pod's container port. The Map and Pod views look healthy for this fault, because the Pods are fine.
</details>

**Next:** return to [Stage 1: Clean up](../stage-1#clean-up) to run `verify.sh` and `teardown.sh`, then continue to [Stage 2: Guidance briefing](../missions/guidance).

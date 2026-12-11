---
title: "Rollouts and rollback"
description: "Operate Deployment updates in apollo-airlines, know which edits trigger a rollout vs which don't, and roll back bad releases safely."
---

# Rollouts and rollback

*Stage 1 · Liftoff*

:::info[What you will build and learn]
- Know at a glance which Kubernetes changes trigger a new rollout (and which do **not**).
- Inspect `booking`'s live rollout history and trigger a controlled `rollout restart` (for example, after a `ConfigMap` change).
- Keep traffic healthy during bad releases and recover cleanly with `kubectl rollout undo`.
:::

You already saw how `Deployment` rolling updates (`maxSurge` / `maxUnavailable`) and `kubectl rollout undo` work in Ignition's [Deployments](../cluster/deployments). Here is how that behaves on the live Apollo fleet in `apollo-airlines`.

<RolloutViz />

## What triggers a rollout—and what does NOT

| Change you make | Creates new ReplicaSet? | Replaces running Pods? | Notes |
|---|---|---|---|
| Edit `spec.template` (image tag, env var name, probe path) | **Yes** | **Yes** | Readiness-gated rolling update |
| Run `kubectl rollout restart deploy/booking` | **Yes** | **Yes** | Stamps a timestamp annotation onto `spec.template` |
| Edit `ConfigMap/apollo-airlines-config` or `Secret` | No | **No** | Running Pods keep old `env` values ([Delivery and timing](./configmaps-and-secrets#delivery-and-timing)) |
| Scale `spec.replicas` (`2` → `3`) | No | No | Scales the current active ReplicaSet up or down |

### `RollingUpdate` vs. `Recreate`

| Deployment `strategy.type` | Behavior | When to use |
|---|---|---|
| **`RollingUpdate`** *(default)* | Starts new Pods and waits for `readinessProbe` before terminating old Pods | Stateless services (`booking`, `search`, `frontend`) that tolerate brief `v1` + `v2` overlap |
| **`Recreate`** | Terminates **all** existing Pods first, then starts new Pods | Single-writer workloads on a `ReadWriteOnce` PVC that cannot mount onto two Pods simultaneously |

## Hands-on: inspect history and trigger a clean rollout restart

Check `booking`'s revision history and practice triggering a zero-downtime `rollout restart` (the exact command you run after editing a `ConfigMap` or `Secret`):

```bash
kubectl rollout history deployment/booking -n apollo-airlines
kubectl rollout restart deployment/booking -n apollo-airlines
kubectl rollout status deployment/booking -n apollo-airlines
kubectl get rs -n apollo-airlines -l app=booking
```

Watch what happened:
- `rollout restart` bumped `booking` to a new revision (the next number in `rollout history`; `apply.sh` and `verify.sh` may already have created a few), spun up replacement Pods one at a time, waited for `/readyz` (`200 OK`), and only then scaled the old ReplicaSet to `0`.
- Remember: **`Service/booking` stays pointed at Ready Pods throughout** because `EndpointSlice` swaps new Pod IPs in and old Pod IPs out as readiness flips.

*(You will run the full broken-image rollout and `kubectl rollout undo` drill on `search` (`apollo11/search:missing-stage1-demo`) in Step 8 of the [Stage 1 walkthrough](../../stage-1).)*

## Hands-on: read history, roll back to a chosen revision, batch edits

Plain `rollout undo` only goes one step back. Operators pick a revision on purpose, and leave a note on each change so `history` is readable.

```bash
# Label the next change; kubectl copies this annotation into the revision's ReplicaSet
kubectl annotate deploy/search -n apollo-airlines kubernetes.io/change-cause="try missing tag" --overwrite
kubectl set image deploy/search search=apollo11/search:missing-stage1-demo -n apollo-airlines
kubectl rollout history deploy/search -n apollo-airlines
kubectl rollout history deploy/search -n apollo-airlines --revision=<n> | grep -E 'Image|change-cause'   # <n>: the revision just before yours
kubectl get deploy search -n apollo-airlines \
  -o jsonpath='{range .status.conditions[*]}{.type}={.status} {.reason}{"\n"}{end}'
```

```text
# revision numbers depend on how many rollouts search has had (the walkthrough drill and verify.sh add some)
REVISION  CHANGE-CAUSE
3         <none>
4         try missing tag
    Image:	apollo11/search:latest
Available=True MinimumReplicasAvailable
Progressing=True ReplicaSetUpdated
```

- **`--revision=N`** prints that revision's Pod template, so you can see what you would roll back to before you do it. Revision numbers only grow; a template you roll back to moves to a new number and disappears from its old one.
- **`Progressing`** turns to `False` with reason `ProgressDeadlineExceeded` after `progressDeadlineSeconds` (default `600`). Until then a stuck rollout still says `True`; read the new Pods, not the condition.

Roll back to a specific revision, then check that only one ReplicaSet is scaled up:

```bash
kubectl rollout undo deploy/search -n apollo-airlines --to-revision=<n>
kubectl rollout status deploy/search -n apollo-airlines
kubectl get rs -n apollo-airlines -l app=search \
  -o custom-columns='RS:.metadata.name,REV:.metadata.annotations.deployment\.kubernetes\.io/revision,DESIRED:.spec.replicas,IMAGE:.spec.template.spec.containers[0].image'
```

The ReplicaSet you rolled back to gets a **new, higher** revision number; Kubernetes does not reuse numbers. Old ReplicaSets are kept up to `spec.revisionHistoryLimit` (default `10`, not set in Stage 1).

Batch two template edits into one rollout:

```bash
kubectl rollout pause deploy/search -n apollo-airlines
kubectl set env deploy/search -n apollo-airlines ROLLOUT_DEMO=1
kubectl set resources deploy/search -n apollo-airlines -c search --requests=cpu=10m
kubectl get rs -n apollo-airlines -l app=search          # no new ReplicaSet yet
kubectl rollout resume deploy/search -n apollo-airlines
kubectl rollout status deploy/search -n apollo-airlines   # one new ReplicaSet for both edits
```

Now put `search` back to the file's state. `kubectl apply` is **not** enough here:

```bash
kubectl apply -f stages/stage1/k8s/apps/search/search-dep.yaml
kubectl get deploy search -n apollo-airlines \
  -o jsonpath='{.spec.template.spec.containers[0].env[*].name}{"\n"}'   # ... ROLLOUT_DEMO is still there
kubectl diff -f stages/stage1/k8s/apps/search/search-dep.yaml           # prints nothing
```

`apply` only removes fields that its own previous apply wrote (it remembers them in the `kubectl.kubernetes.io/last-applied-configuration` annotation). `ROLLOUT_DEMO`, the CPU request and the `change-cause` annotation came from imperative commands, so `apply` leaves them alone, and `kubectl diff` (which previews what `apply` would change) reports no difference. [Three-way merge and drift](../../operate/kubectl-from-blank.md#task-5-three-way-merge-drift-and-server-side-apply) explains the mechanism. `replace` sends the whole file as the new object, which drops everything the file does not mention:

```bash
kubectl replace --save-config -f stages/stage1/k8s/apps/search/search-dep.yaml   # --save-config keeps apply working afterwards
kubectl rollout status deploy/search -n apollo-airlines
kubectl get deploy search -n apollo-airlines \
  -o jsonpath='{.spec.template.spec.containers[0].env[*].name}{"\n"}'   # FLIGHT_SERVICE_URL PORT
```

Recorded on `kind-apollo11` on 2026-12-11: after `apply`, `ROLLOUT_DEMO` and the `change-cause` annotation remained and `kubectl diff` exited `0`; after `replace --save-config`, both were gone.

**k9s and Headlamp have no rollback button.** In both, rolling back means editing the image back or running `kubectl rollout undo`; k9s `z` on a Deployment lists its ReplicaSets with their revisions.

### Try it yourself

Without being told the commands: ship `apollo11/booking:does-not-exist` to `booking` with a change-cause, confirm passengers are unaffected, find the revision that last ran `apollo11/booking:latest`, roll back to exactly that revision, and prove `/readyz` returns 200 through the Service.

<details>
<summary>How to check</summary>

`kubectl rollout history deploy/booking -n apollo-airlines` shows your change-cause; `--revision=<n>` shows which one has `apollo11/booking:latest`; `rollout undo --to-revision=<n>`; then `kubectl port-forward -n apollo-airlines svc/booking 18082:8082` and `curl -s localhost:18082/readyz` returns `{"status":"ok"}`. Finish with `kubectl replace --save-config -f stages/stage1/k8s/apps/booking/booking-dep.yaml` so the live object, including the `change-cause` annotation you added, matches the file again.
</details>

## Quick troubleshooting & common traps

| Symptom | Likely cause | First command to run |
|---|---|---|
| Rollout stalls (`0/1 Ready` on new Pod) | Bad image tag (`ImagePullBackOff`) or failing `/readyz` probe | `kubectl describe pod <new-pod> -n apollo-airlines` |
| `kubectl rollout status` times out (`ProgressDeadlineExceeded`) | New Pods never passed readiness within 600s | `kubectl rollout undo deployment/<name> -n apollo-airlines` |
| Config edit didn't reach running Pods | Edited `ConfigMap` without restarting the `Deployment` | `kubectl rollout restart deployment/<name> -n apollo-airlines` |

## Under the hood (optional)

<details>
<summary>Under the hood (optional): how rollout restart works and rollout pause/resume</summary>

1. **How `rollout restart` forces a new ReplicaSet:** `kubectl rollout restart` simply patches `spec.template.metadata.annotations["kubectl.kubernetes.io/restartedAt"]` with the current timestamp—changing `spec.template`, which creates a new `pod-template-hash` ReplicaSet.
2. **Batching edits (`pause` / `resume`):** If you want to change both an image and an env var before triggering a single rollout, run `kubectl rollout pause`, make your edits, then `kubectl rollout resume`.
3. **Syncing source files after `rollout undo`:** `kubectl rollout undo` updates the live cluster only—always revert or fix your YAML/Git source afterwards so the next `apply` doesn't reintroduce the broken tag. And remember the other direction: `apply` never removes fields added imperatively (`set env`, `set resources`, `annotate`); use `replace --save-config` or remove them explicitly.

</details>

## Check your understanding

<KnowledgeCheck
  title="Check your understanding: rollouts and rollback"
  questions={[
    {
      question: "You edit ConfigMap/apollo-airlines-config and check booking Pods—nothing changed. What command rolls Pods cleanly with zero downtime to pick up the new config?",
      options: [
        "kubectl scale deployment/booking --replicas=3",
        "kubectl rollout restart deployment/booking -n apollo-airlines",
        "kubectl apply -f configmap.yaml --force"
      ],
      answer: 1,
      explanation: "Editing a ConfigMap does not touch spec.template; rollout restart forces a readiness-gated rolling replacement of Pods."
    },
    {
      question: "A bad image deployment stalls because the new Pod stays in ImagePullBackOff. What happens to the old ReplicaSet's Pods?",
      options: [
        "They stay Running and Ready inside EndpointSlice so passenger traffic keeps working until you undo or fix the rollout.",
        "They are deleted immediately.",
        "Kubernetes reverts the Git commit automatically."
      ],
      answer: 0,
      explanation: "With default RollingUpdate (maxUnavailable=0 for 2 replicas), old Pods are not retired until new Pods pass readinessProbe."
    },
    {
      question: "Does scaling a Deployment from 2 to 4 replicas create a new ReplicaSet revision?",
      options: [
        "Yes—every replica change creates a new ReplicaSet.",
        "No—scaling adjusts spec.replicas on the existing active ReplicaSet without changing spec.template.",
        "Only if maxSurge is 0."
      ],
      answer: 1,
      explanation: "New ReplicaSets are created only when spec.template changes."
    }
  ]}
/>

Next: [Ephemeral state](./ephemeral-state) delivers Stage 1's biggest lesson—watch what happens when you delete `booking-db` and Kubernetes "heals" it back to `1/1 Running`.

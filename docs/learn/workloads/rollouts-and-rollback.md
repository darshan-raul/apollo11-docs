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

## Hands-on: inspect history and trigger a clean rollout restart

Check `booking`'s revision history and practice triggering a zero-downtime `rollout restart` (the exact command you run after editing a `ConfigMap` or `Secret`):

```bash
kubectl rollout history deployment/booking -n apollo-airlines
kubectl rollout restart deployment/booking -n apollo-airlines
kubectl rollout status deployment/booking -n apollo-airlines
kubectl get rs -n apollo-airlines -l app=booking
```

Watch what happened:
- `rollout restart` bumped `booking` to a new revision (`REVISION 2`), spun up replacement Pods one at a time, waited for `/readyz` (`200 OK`), and only then scaled the old ReplicaSet to `0`.
- Remember: **`Service/booking` stays pointed at Ready Pods throughout** because `EndpointSlice` swaps new Pod IPs in and old Pod IPs out as readiness flips.

*(You will run the full broken-image rollout and `kubectl rollout undo` drill on `search` (`apollo11/search:missing-stage1-demo`) in Step 8 of the [Stage 1 walkthrough](../../stage-1).)*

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
3. **Syncing source files after `rollout undo`:** `kubectl rollout undo` updates the live cluster only—always revert or fix your YAML/Git source afterwards so the next `apply` doesn't reintroduce the broken tag.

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

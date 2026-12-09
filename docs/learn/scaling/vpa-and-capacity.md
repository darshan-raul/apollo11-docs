---
title: "VPA and capacity planning"
description: "Why VPA runs in updateMode: Off beside CPU HPA, how to read recommendations into Git, and where cluster capacity stops."
---

# VPA and capacity planning

*Stage 7 · Orbital Maneuvering*

In [Horizontal Pod Autoscaling](./hpa), every HPA decision relied on `search` requesting `100m` CPU (and `128Mi` memory from Stage 4). Those numbers were educated guesses. If `requests.cpu` is too high (`500m`), `search-hpa` sees `8%` utilization under load and never scales out; if it is too low (`20m` with Guaranteed QoS), Linux throttles `search` early and HPA scales too aggressively.

**Vertical Pod Autoscaler (`search-vpa`)** solves the guessing problem by observing real CPU and memory over time and publishing right-sizing advice.

## Why VPA runs in `updateMode: "Off"` beside CPU HPA

Never enable VPA `Auto` or `Recreate` mode on CPU for a workload already scaled horizontally by a CPU HPA:

1. Traffic rises → `vpa-updater` and the admission controller **increase** `requests.cpu` so each Pod handles more work.
2. Raising `requests.cpu` immediately **lowers** the HPA's `usage ÷ request` percentage, so `search-hpa` **removes** replicas.
3. Fewer replicas push more CPU onto each surviving Pod → `search-hpa` scales out again while VPA keeps chasing the moving baseline.

Apollo11 avoids that feedback loop by setting **`updateMode: "Off"`** on `search-vpa` (VPA `1.7.0`, disabled in `values-dev.yaml` to save cluster overhead and enabled in `values-staging.yaml` / `values-prod.yaml`). VPA publishes recommendations to `status.recommendation`; a human reviews them and commits updated tiers to Git (`values.yaml`) through Helm/Argo CD.

### VPA update modes

| Mode | What VPA does to Pods | Needs | Beside a CPU HPA |
|---|---|---|---|
| `Off` (Apollo) | Nothing; writes `status.recommendation` only | recommender | Safe |
| `Initial` | Sets requests when a Pod is created; never evicts | admission controller | Only for resources the HPA does not scale on |
| `Recreate` / `Auto` | Evicts Pods whose requests are far from the target; the admission controller applies new values on re-creation. `Auto` currently behaves like `Recreate`. | admission controller + updater | Not on CPU |
| `InPlaceOrRecreate` | Tries an in-place resize, then falls back to eviction | admission controller + updater + Kubernetes in-place Pod resize; feature-gated in recent VPA releases | Not on CPU |

## The three VPA components

Standard VPA splits observation, eviction, and Pod mutation across three controllers:

| Component | Responsibility | In Apollo Stage 7 (`--with-vpa`) |
|---|---|---|
| `vpa-recommender` | Reads historical and live resource usage (`metrics-server` / Prometheus) and computes target CPU/memory bounds in `.status.recommendation`. | Deployed and active |
| `vpa-updater` | Watches running Pods and evicts Pods whose current `requests` drift outside bounds (active only under `updateMode: "Auto"` or `"Recreate"`). | Deployed, idle under `updateMode: "Off"` |
| `vpa-admission-controller` | Mutating admission webhook that patches `requests`/`limits` on new Pods at creation time. | **Omitted** (avoids webhook TLS certificate complexity since `Off` mode never mutates Pods) |

## Hands-on: Inspect `search-vpa` (and enable it on `dev` with `--with-vpa`)

You can inspect the rendered VPA manifest for `staging` directly from your workspace without tearing down `dev`:

```bash
C=stages/stage7/helm/apollo11
helm template apollo11 $C -f $C/values-staging.yaml --show-only templates/autoscaling/search-vpa.yaml
```

To run live VPA recommendations directly on your `dev` cluster without reinstalling `staging`, pass `--with-vpa` to `apply.sh`:

```bash
bash stages/stage7/scripts/apply.sh --env dev --skip-build --with-vpa
kubectl get deploy,pods -n kube-system | grep vpa
# Expect vpa-recommender and vpa-updater only (no vpa-admission-controller)
kubectl describe vpa search-vpa -n apollo-airlines-apps
kubectl logs -n kube-system deploy/vpa-recommender --tail=40
```

Look at three key fields (and use `vpa-recommender` logs if `Recommendation` stays empty):
- `updatePolicy.updateMode: "Off"` — advisory only; never restarts or mutates Pods.
- `minAllowed: {cpu: 50m, memory: 64Mi}` and `maxAllowed: {cpu: 1, memory: 512Mi}` — keeps advice inside safe bounds.
- No admission webhook deployed — Stage 7 bundles `vpa-recommender` and `vpa-updater` only (`vpa-admission-controller` is intentionally omitted), avoiding webhook certificate complexity since nothing mutates Pods at creation time.

The recommender runs about once a minute and needs usage samples, so generate some traffic (for example `bash stages/stage7/scripts/scaling-lab.sh run`) and check `kubectl get vpa search-vpa -n apollo-airlines-apps` until `PROVIDED` is `True`. When you are done, remove the VPA again, otherwise `verify.sh --env dev` fails with `vpa/search-vpa exists in dev (expected disabled)`:

```bash
bash stages/stage7/scripts/apply.sh --env dev --skip-build      # without --with-vpa: Helm deletes search-vpa
```

### How `requests == limits` (`Guaranteed` QoS) interacts with VPA

Stage 7 sets `requests` and `limits` identically from `tiers` in `values.yaml` (`Guaranteed` QoS — for example `100m / 128Mi` on `search`). A tier change therefore moves **both `requests` and `limits`** together.

Tiers are shared, and that limits how you can apply advice:

| Tier | Used by (Stage 7 `values.yaml`) |
|---|---|
| `default` (100m / 128Mi) | `search` **and** `flight` |
| `flagship` (200m / 256Mi) | `booking` |
| `python` (200m / 256Mi) | `identity` |
| `low` (50m / 64Mi) | `notification` |

- Editing `tiers.default` to match `search-vpa`'s target resizes `flight` as well.
- `values.schema.json` only accepts these tier names (plus `edge`), so you cannot add a `search` tier through values alone.
- For a search-only test, change the Deployment out of band (`kubectl set resources`), measure, and let the next `helm upgrade` revert it. The lasting fix is a per-service override in the chart. [Operate: HPA and VPA, Task 9](../../operate/hpa-and-vpa.md#task-9-read-a-vpa-recommendation-and-act-on-it) walks through it.
- Any change to the CPU request also moves the HPA's trigger point. At 70m, the 70% target fires at about 49m per Pod instead of 70m.

By contrast, if someone switches a VPA to `updateMode: "Auto"` on a cluster with the admission controller, VPA scales `limits` proportionally with `requests` to preserve the original `limit/request` ratio (avoiding `requests > limits` validation errors)—unless `controlledValues: RequestsOnly` is set in `containerPolicies`, which locks `limits` at the Pod spec value while adjusting only `requests`.

:::tip[Full capacity & staging VPA exercise]
When you are ready to run the 14-minute normal-policy Gateway load curve (`stages/stage7/k6/capacity.js`, `10 → 50 → 100 → 200 req/s`) and collect live `search-vpa` recommendations on `staging`, follow the step-by-step instructions in the [Stage 7 walkthrough](../../stage-7#normal-policy-capacity-and-cache-correctness) and `stages/stage7/PERFORMANCE.md`. Remember: autoscalers can redistribute existing node capacity (`PriorityClass` preempts `apollo-airlines-app-low` if full), **not invent hardware** — once worker CPU/RAM fills up, new replicas wait in `Pending` until Stage 9's cloud Cluster Autoscaler adds nodes.
:::

<details>
<summary>Under the hood (optional): reading VPA's four recommendation bounds and headroom math</summary>

1. **`lowerBound` / `target` / `uncappedTarget` / `upperBound`:** In `kubectl describe vpa search-vpa -n apollo-airlines-apps` (on `staging`/`prod`), `target` is the steady-state `requests` candidate clamped inside `[minAllowed, maxAllowed]`. `uncappedTarget` shows what VPA would pick without the `minAllowed`/`maxAllowed` clamp (container limits play no part). If it differs from `target`, your resource policy is cutting the advice. `lowerBound` and `upperBound` form a confidence range that is wide with little history and narrows as samples accumulate; an `upperBound` sitting at `maxAllowed` usually means "not enough data yet".
2. **Safe VPA + HPA pairing:** If you ever wanted VPA to auto-tune *memory* only while HPA scales on *CPU* (or custom request-rate metrics), keeping `controlledResources: ["memory"]` separates the two feedback loops.
3. **Node headroom check:** Always size cluster node count so the total cluster can still run critical `maxReplicas` even when one worker node is cordoned or draining during maintenance.

</details>

<KnowledgeCheck
  title="Check your understanding"
  questions={[
    {
      question: "Why does Apollo11 run search-vpa with updateMode: 'Off' whenever search-hpa targets CPU?",
      options: [
        "Because VPA Auto mode changes requests.cpu, which shifts HPA's utilization denominator and makes the two controllers fight.",
        "Because VPA cannot read CPU from metrics-server.",
        "Because Helm templates reject updateMode: Auto."
      ],
      answer: 0,
      explanation: "Off mode gives data-backed recommendations for human review in Git without destabilizing CPU-based HPA math."
    },
    {
      question: "Why is search-vpa disabled in values-dev.yaml?",
      options: [
        "Dev lacks Kubernetes Deployments.",
        "VPA controllers consume extra memory/CPU and a short-lived local dev cluster lacks long-term usage history.",
        "k6 blocks VPA."
      ],
      answer: 1,
      explanation: "You can still inspect the staging VPA manifest locally with helm template -f values-staging.yaml."
    },
    {
      question: "What happens if traffic keeps rising past maxReplicas or fills all allocatable CPU on your two kind workers?",
      options: [
        "HPA automatically buys a new VM.",
        "Extra Pods remain Pending (or max out at maxReplicas) because HPA scales Pods, not nodes.",
        "Prometheus scales the node group."
      ],
      answer: 1,
      explanation: "Horizontal Pod Autoscaling stops at cluster capacity; adding worker nodes belongs to cloud Cluster Autoscaler (Stage 9)."
    }
  ]}
/>

**Next:** Put caching, k6, and live HPA scaling together in the [Stage 7 walkthrough](../../stage-7).

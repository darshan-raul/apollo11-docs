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
| `vpa-recommender` | Reads live usage from `metrics.k8s.io` (metrics-server) plus OOM events, keeps a decaying usage histogram (it can also be pointed at Prometheus history with `--storage=prometheus`, which Apollo's bundle does not set), and writes target CPU/memory bounds to `.status.recommendation`. | Deployed and active (VPA `1.7.0`) |
| `vpa-updater` | Watches running Pods and evicts (or, with `InPlaceOrRecreate`/`InPlace`, resizes) Pods whose current `requests` drift outside bounds. Idle under `Off` and `Initial`. | Deployed, idle under `updateMode: "Off"` |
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

### Reading a recommendation

```text
  Conditions:
    Status:  True
    Type:    RecommendationProvided
  Recommendation:
    Container Recommendations:
      Container Name:  search
      Lower Bound:     Cpu: 50m    Memory: 64Mi
      Target:          Cpu: 63m    Memory: 64Mi
      Uncapped Target: Cpu: 63m    Memory: 37Mi
      Upper Bound:     Cpu: 1      Memory: 512Mi
```

*(Illustrative, in VPA 1.7.0's `describe` format, not a capture.)* Read it as: "set the request to about 63m CPU; memory wants 37Mi but `minAllowed` lifts it to 64Mi; confidence is still low" (the upper bound sits at `maxAllowed`). Bounds start wide and narrow as the recommender's history fills, so treat advice from minutes of lab traffic as a direction, not a number. The worked change, with its HPA consequences, and a capacity worksheet built from a real Stage 7 run are in [Operate: HPA and VPA](../../operate/hpa-and-vpa.md#task-9-read-a-vpa-recommendation-and-act-on-it) (and [Task 11](../../operate/hpa-and-vpa.md#task-11-work-a-capacity-worksheet-from-real-measurements)).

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
- **Watch out for VPA `Auto` / `Recreate` + PDB deadlocks (and HPA loops):** `vpa-updater` evicts Pods through the **Eviction API**, so a `PodDisruptionBudget` with `minAvailable: 1` on a 1-replica Deployment (`ALLOWED DISRUPTIONS: 0`) blocks VPA updates forever—and never point VPA `Auto` at CPU/memory on the same Deployment where HPA already scales on CPU/memory (or they fight each other's denominator).
- Any change to the CPU request also moves the HPA's trigger point. Lowering the CPU request raises HPA utilization for the same load, so expect more replicas afterwards (at 70m, the 70% target fires at about 49m per Pod instead of 70m).

By contrast, if someone switches a VPA to `updateMode: "Auto"` on a cluster with the admission controller, VPA scales `limits` proportionally with `requests` to preserve the original `limit/request` ratio (avoiding `requests > limits` validation errors)—unless `controlledValues: RequestsOnly` is set in `containerPolicies`, which locks `limits` at the Pod spec value while adjusting only `requests`.

:::tip[Full capacity & staging VPA exercise]
When you are ready to run the 14-minute normal-policy Gateway load curve (`stages/stage7/k6/capacity.js`, `10 → 50 → 100 → 200 req/s`) and collect live `search-vpa` recommendations on `staging`, follow the step-by-step instructions in the [Stage 7 walkthrough](../../stage-7#normal-policy-capacity-and-cache-correctness) and `stages/stage7/PERFORMANCE.md`. Remember: autoscalers can redistribute existing node capacity (`PriorityClass` preempts `apollo-airlines-app-low` if full), **not invent hardware** — once worker CPU/RAM fills up, new replicas wait in `Pending` until Stage 9's cloud Cluster Autoscaler adds nodes.
:::

<details>
<summary>Under the hood (optional): reading VPA's four recommendation bounds and headroom math</summary>

1. **`lowerBound` / `target` / `uncappedTarget` / `upperBound`:** In `kubectl describe vpa search-vpa -n apollo-airlines-apps` (on `staging`/`prod`), `target` is the steady-state `requests` candidate clamped inside `[minAllowed, maxAllowed]`. `uncappedTarget` shows what VPA would pick without the `minAllowed`/`maxAllowed` clamp (container limits play no part). If it differs from `target`, your resource policy is cutting the advice. `lowerBound` and `upperBound` form a confidence range that is wide with little history and narrows as samples accumulate; an `upperBound` sitting at `maxAllowed` usually means "not enough data yet".
2. **Safe VPA + HPA pairing:** If you ever wanted VPA to auto-tune *memory* only while HPA scales on *CPU* (or custom request-rate metrics), keeping `controlledResources: ["memory"]` separates the two feedback loops.
3. **Node headroom check:** Always size cluster node count so the total cluster can still run critical `maxReplicas` even when one worker node is cordoned or draining during maintenance.
4. **Capacity in one line:** from a measured cost per request (the 2026-10-22 Stage 7 run: about 0.9m CPU per req/s on the cached path), per-Pod throughput at target = request × target ÷ cost = 100m × 0.7 ÷ 0.9m ≈ 78 req/s, and replicas = ceil(load ÷ 78). For 200 req/s that gives 3, which is what the run reached.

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

**Next:** Connect Pod autoscaling to Cluster Autoscaler, Karpenter, and Kubernetes FinOps in [Node autoscaling and Kubernetes FinOps](./node-autoscaling-and-finops).

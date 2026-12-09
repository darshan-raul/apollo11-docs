---
title: "Operate: HPA and VPA on Apollo"
description: "Read search-hpa's decisions, break and fix its metrics, hit maxReplicas and Pending scale-out, add an HPA to flight, and turn a VPA recommendation into a safe request change."
---

# Operate: HPA and VPA on Apollo

*Stage 7 · Orbital Maneuvering · operations page*

This page is the hands-on companion to [Horizontal Pod Autoscaling](../learn/scaling/hpa.md) and [VPA and capacity planning](../learn/scaling/vpa-and-capacity.md). Every task runs on the Stage 7 Helm/dev install (`kind-apollo11`) and ends with a restore step.

**You will be able to:**

1. Read `kubectl get hpa` and `kubectl describe hpa`, and say what the HPA will do next and why.
2. Break `search-hpa` two ways (no metrics, no CPU request), recognise each from its conditions, and fix it.
3. Recognise a `maxReplicas` cap and a scale-out that ends in `Pending`.
4. See preferred node affinity and hard topology spread decide where scaled-out Pods land.
5. Add an HPA to a service that has none (`flight`) and check the prerequisites first.
6. Avoid the Helm `replicas` reset that fights the HPA.
7. Read a VPA recommendation and turn it into a request change without resizing other services.

:::caution[Unverified]
The sample outputs on this page show the format and field names of Kubernetes 1.3x `kubectl` and VPA 1.7.0. They were not captured from a live run of this exact page. Numbers, ages and Pod names will differ, and older `kubectl` versions print `TARGETS` as `3%/70%` instead of `cpu: 3%/70%`.
:::

## Before you start

Run from the `Apollo11` repo root, with Stage 7 installed through Helm (not Argo CD).

- **Why not Argo CD:** the dev Application has `selfHeal: true` (`stages/stage7/argocd/applications/dev.yaml`). It reverts the `kubectl patch` commands below within about 3 minutes, so you would be debugging Argo CD instead of the HPA.
- **Restore command:** every task restores with `bash stages/stage7/scripts/apply.sh --env dev --skip-build`. Helm puts back the HPA, the Deployment resources and the replica floor from the chart.

```bash
export KUBE_CONTEXT=kind-apollo11
export NS=apollo-airlines-apps
bash stages/stage7/scripts/apply.sh --env dev --skip-build
kubectl get hpa search-hpa -n $NS
```

The tasks need a load generator. The shell functions below start and stop one. They create the same in-cluster `wget` client that `scaling-lab.sh` uses, under a different name (`op-load`) so the two never collide:

```bash
start_load() {   # usage: start_load <url>
  local img
  img=$(kubectl get deploy search -n $NS -o jsonpath='{.spec.template.spec.containers[0].image}')
  kubectl apply -n $NS -f - <<EOF
apiVersion: apps/v1
kind: Deployment
metadata: {name: op-load, labels: {app: op-load}}
spec:
  replicas: 4
  selector: {matchLabels: {app: op-load}}
  template:
    metadata: {labels: {app: op-load}}
    spec:
      terminationGracePeriodSeconds: 1
      containers:
        - name: load
          image: $img
          imagePullPolicy: IfNotPresent
          command: ["/bin/sh", "-c"]
          args:
            - |
              i=0
              while [ \$i -lt 12 ]; do
                while true; do wget -q -O /dev/null '$1' || true; done &
                i=\$((i + 1))
              done
              wait
          resources:
            requests: {cpu: 10m, memory: 16Mi}
            limits: {cpu: 250m, memory: 64Mi}
EOF
}
stop_load() { kubectl delete deploy op-load -n $NS --ignore-not-found --wait=false; }
SEARCH_URL="http://search:8083/api/search?origin=BOM&destination=SIN&date=$(date -u +%F)"
```

## Task 1: Read a healthy HPA

```bash
kubectl get hpa search-hpa -n $NS
kubectl describe hpa search-hpa -n $NS
```

Expected `get` output when idle (dev bounds 1–3):

```text
NAME         REFERENCE           TARGETS       MINPODS   MAXPODS   REPLICAS   AGE
search-hpa   Deployment/search   cpu: 3%/70%   1         3         1          12m
```

Expected `describe` output, trimmed:

```text
Reference:                                             Deployment/search
Metrics:                                               ( current / target )
  resource cpu on pods  (as a percentage of request):  3% (3m) / 70%
Min replicas:                                          1
Max replicas:                                          3
Behavior:
  Scale Up:
    Stabilization Window: 0 seconds
    Select Policy: Max
    Policies:
      - Type: Percent  Value: 100  Period: 30 seconds
      - Type: Pods     Value: 4    Period: 30 seconds
  Scale Down:
    Stabilization Window: 300 seconds
    Select Policy: Max
    Policies:
      - Type: Percent  Value: 50  Period: 60 seconds
Deployment pods:                                       1 current / 1 desired
Conditions:
  Type            Status  Reason               Message
  ----            ------  ------               -------
  AbleToScale     True    ReadyForNewScale     recommended size matches current size
  ScalingActive   True    ValidMetricFound     the HPA was able to successfully calculate a replica count from cpu resource utilization (percentage of request)
  ScalingLimited  False   DesiredWithinRange   the desired count is within the acceptable range
Events:           <none>
```

How to read it, top to bottom:

| Line | What it tells you |
|---|---|
| `3% (3m) / 70%` | Average usage across ready Pods (3 millicores) is 3% of the 100m request. The target is 70%. |
| `1 current / 1 desired` | The HPA's last decision. If *desired* is greater than *current* for long, look at the Deployment and Pending Pods (Task 5). |
| `ScalingLimited False DesiredWithinRange` | `ceil(1 × 3/70) = 1`, which is inside `[1, 3]`, so nothing was clamped. In prod (floor 3) an idle HPA shows `True TooFewReplicas` instead, which is also normal. |

The three conditions and the reasons you will meet on Apollo:

| Condition | Reason | Meaning | Your next step |
|---|---|---|---|
| `AbleToScale` | `ReadyForNewScale` / `SucceededRescale` | The HPA can read and write `deploy/search`'s scale subresource | None |
| `AbleToScale` | `ScaleDownStabilized` | A lower count is wanted, but a higher recommendation from the last `stabilizationWindowSeconds` (300 s) still wins | Wait. This is the scale-down window working. |
| `AbleToScale` | `FailedGetScale` | The target named in `scaleTargetRef` is missing or misnamed | `kubectl get deploy search -n $NS` |
| `ScalingActive` | `ValidMetricFound` | Metrics arrive and a replica count was computed | None |
| `ScalingActive` | `FailedGetResourceMetric` | No usable CPU metric: metrics-server is down (Task 3) or a container has no CPU request (Task 4) | Read the message; it names the cause |
| `ScalingLimited` | `DesiredWithinRange` | The computed count is inside `[minReplicas, maxReplicas]` | None |
| `ScalingLimited` | `TooManyReplicas` / `TooFewReplicas` | The computed count was clamped to `maxReplicas` / `minReplicas` | Task 5, or accept the floor when idle |
| `ScalingLimited` | `ScaleUpLimit` | A `behavior.scaleUp` policy capped how many Pods were added in this period (100% or 4 Pods per 30 s) | Wait for the next period |

**If it fails:**

| You see | Likely cause | First command |
|---|---|---|
| `Error from server (NotFound)` | Stage 7 not installed, or Step 3 of the walkthrough deleted the HPA | `bash stages/stage7/scripts/apply.sh --env dev --skip-build` |
| `cpu: <unknown>/70%` straight after install | metrics-server has not scraped yet (15 s resolution) | Wait 30–60 s, then Task 3's checks |

## Task 2: Predict a scaling decision, then watch it

The HPA computes `desired = ceil(currentReplicas × currentUtilization ÷ target)`. It skips the change when the ratio is within 0.9–1.1 of the target, then clamps to min/max and the `behavior` policies.

1. Lower the target so a laptop can cross it. This is the same change `scaling-lab.sh` makes.

   ```bash
   kubectl patch hpa search-hpa -n $NS --type merge \
     -p '{"spec":{"metrics":[{"type":"Resource","resource":{"name":"cpu","target":{"type":"Utilization","averageUtilization":10}}}]}}'
   start_load "$SEARCH_URL"
   kubectl get hpa search-hpa -n $NS -w
   ```

2. Before each new line appears, predict the next `REPLICAS` value from the `TARGETS` column. Example:

   ```text
   NAME         REFERENCE           TARGETS         MINPODS   MAXPODS   REPLICAS   AGE
   search-hpa   Deployment/search   cpu: 4%/10%     1         3         1          20m
   search-hpa   Deployment/search   cpu: 38%/10%    1         3         1          20m
   search-hpa   Deployment/search   cpu: 38%/10%    1         3         3          20m
   search-hpa   Deployment/search   cpu: 14%/10%    1         3         3          21m
   ```

   - Row 3: `ceil(1 × 38/10) = 4`. The `Percent: 100` policy allows +1 and `Pods: 4` allows +4; `selectPolicy: Max` picks +4, and `maxReplicas: 3` clamps the result to 3.
   - Row 4: `ceil(3 × 14/10) = 5`, clamped to 3. `ScalingLimited` now reads `TooManyReplicas`.
   - A row like `cpu: 10%/10%` or `11%/10%` with no change is the tolerance band (ratio 1.0–1.1), not a stuck HPA.

3. Read the decision log:

   ```bash
   kubectl describe hpa search-hpa -n $NS | sed -n '/Events:/,$p'
   ```

   ```text
   Events:
     Type    Reason             Age   From                       Message
     ----    ------             ----  ----                       -------
     Normal  SuccessfulRescale  40s   horizontal-pod-autoscaler  New size: 3; reason: cpu resource utilization (percentage of request) above target
   ```

4. Stop the load and watch scale-in. With the chart's 300 s window, replicas stay at 3 for about 5 minutes and `AbleToScale` reads `ScaleDownStabilized`. Then the `Percent: 50 / 60 s` policy removes at most half the Pods per minute.

   ```bash
   stop_load
   kubectl describe hpa search-hpa -n $NS | grep -A4 Conditions:
   ```

5. Restore: `bash stages/stage7/scripts/apply.sh --env dev --skip-build`.

New Pods do not pull the average down straight away. The controller leaves Pods that are not Ready, or that have no metric yet, out of the scale-up calculation. During scale-down it counts a Pod with no metric as if it were at 100% usage. Both rules make the HPA cautious right after a change.

**If it fails:**

| You see | Likely cause | First command |
|---|---|---|
| `TARGETS` stays near 0% under load | `op-load` Pods are `Pending` or crash-looping | `kubectl get pods -n $NS -l app=op-load` |
| `desired` rises but `REPLICAS` does not | New search Pods `Pending` | Task 5 |
| The target returns to 70% on its own | Argo CD self-heal is managing the release | Use the Helm path (see "Before you start") |

## Task 3: Break and fix: metrics-server down

1. Break it:

   ```bash
   kubectl -n kube-system scale deploy/metrics-server --replicas=0
   sleep 60
   kubectl get apiservice v1beta1.metrics.k8s.io
   kubectl top pods -n $NS
   kubectl get hpa search-hpa -n $NS
   kubectl describe hpa search-hpa -n $NS | sed -n '/Conditions:/,$p'
   ```

2. Expected:

   ```text
   NAME                     SERVICE                      AVAILABLE                  AGE
   v1beta1.metrics.k8s.io   kube-system/metrics-server   False (MissingEndpoints)   40m
   error: Metrics API not available
   search-hpa   Deployment/search   cpu: <unknown>/70%   1   3   1   40m

     ScalingActive   False   FailedGetResourceMetric  the HPA was unable to compute the replica count: failed to get cpu utilization: unable to get metrics for resource cpu: unable to fetch metrics from resource metrics API: the server is currently unable to handle the request (get pods.metrics.k8s.io)
   Events:
     Warning  FailedGetResourceMetric       ...  horizontal-pod-autoscaler  failed to get cpu utilization: unable to get metrics for resource cpu: ...
     Warning  FailedComputeMetricsReplicas  ...  horizontal-pod-autoscaler  invalid metrics (1 invalid out of 1), first error is: failed to get cpu resource metric value: ...
   ```

3. What it proves: the HPA holds the current replica count when it has no data. It neither scales to zero nor to max.

4. Fix and confirm:

   ```bash
   kubectl -n kube-system scale deploy/metrics-server --replicas=1
   kubectl -n kube-system rollout status deploy/metrics-server
   kubectl get apiservice v1beta1.metrics.k8s.io      # AVAILABLE True
   kubectl get hpa search-hpa -n $NS                  # cpu: N%/70% within ~60 s
   ```

**If it fails:**

| You see | Likely cause | First command |
|---|---|---|
| APIService `False (FailedDiscoveryCheck)` with metrics-server Running | metrics-server is up but not Ready, usually because it cannot scrape kubelets | `kubectl logs -n kube-system deploy/metrics-server --tail=40` |
| `x509: cannot validate certificate ... doesn't contain any IP SANs` in those logs | `--kubelet-insecure-tls` missing. This flag affects the metrics-server → kubelet hop. The API server → metrics-server hop already uses `insecureSkipTLSVerify: true` in the bundle. | `kubectl get deploy metrics-server -n kube-system -o jsonpath='{.spec.template.spec.containers[0].args}'` |

## Task 4: Break and fix: no CPU request

`search` sets requests equal to limits. If you remove only `requests`, the API server copies the limits back into requests, and nothing breaks. Remove both:

1. Break it:

   ```bash
   kubectl patch deploy search -n $NS --type json \
     -p '[{"op":"replace","path":"/spec/template/spec/containers/0/resources","value":{}}]'
   kubectl rollout status deploy/search -n $NS
   kubectl get deploy search -n $NS -o jsonpath='{.spec.template.spec.containers[0].resources}{"\n"}'
   sleep 30
   kubectl describe hpa search-hpa -n $NS | sed -n '/Conditions:/,$p'
   ```

2. Expected:

   ```text
   {}
     ScalingActive   False   FailedGetResourceMetric  the HPA was unable to compute the replica count: failed to get cpu utilization: missing request for cpu in container "search" of Pod "search-6d9f7c8b5-x2k4p"
   ```

   - `kubectl top pods` still works. The usage is known, but there is no request to divide it by.
   - Any container in the Pod without a CPU request causes this, including a sidecar.

3. Fix: `bash stages/stage7/scripts/apply.sh --env dev --skip-build`. Helm sees that the live resources differ from the chart and puts `100m / 128Mi` back.

## Task 5: Hit the ceiling: `maxReplicas` and Pending scale-out

**5a. `maxReplicas` cap.** Lower the target as in Task 2, start the load, and cap the HPA at one replica:

```bash
kubectl patch hpa search-hpa -n $NS --type merge \
  -p '{"spec":{"maxReplicas":1,"metrics":[{"type":"Resource","resource":{"name":"cpu","target":{"type":"Utilization","averageUtilization":10}}}]}}'
start_load "$SEARCH_URL"
sleep 60
kubectl describe hpa search-hpa -n $NS | grep -E 'resource cpu|Deployment pods|ScalingLimited'
```

```text
Deployment pods:   1 current / 1 desired
  ScalingLimited  True    TooManyReplicas   the desired replica count is more than the maximum replica count
```

- `desired` already includes the clamp, so it does not show what the formula wanted. Compute that from `TARGETS`: `ceil(1 × 38/10) = 4`.
- p95 latency and the search Pod's CPU throttling go up because the cap is in force. Raising `maxReplicas` is a capacity decision (Task 5b shows the next limit).

**5b. Scale-out that cannot be placed.** Search uses `whenUnsatisfiable: DoNotSchedule` with `nodeTaintsPolicy: Honor`. Remove `Honor` and force three replicas to see the Stage 4 problem live:

```bash
stop_load
kubectl patch deploy search -n $NS --type json \
  -p '[{"op":"remove","path":"/spec/template/spec/topologySpreadConstraints/0/nodeTaintsPolicy"}]'
kubectl rollout status deploy/search -n $NS
kubectl patch hpa search-hpa -n $NS --type merge -p '{"spec":{"minReplicas":3,"maxReplicas":3}}'
sleep 20
kubectl get pods -n $NS -l app=search -o wide
kubectl describe pod -n $NS $(kubectl get pods -n $NS -l app=search --field-selector=status.phase=Pending -o name | head -1) | sed -n '/Events:/,$p'
```

Expected: two Pods `Running` (one per worker) and one `Pending`:

```text
Warning  FailedScheduling  ...  default-scheduler  0/3 nodes are available: 1 node(s) had untolerated taint {node-role.kubernetes.io/control-plane: }, 2 node(s) didn't match pod topology spread constraints. preemption: 0/3 nodes are available: 1 Preemption is not helpful for scheduling, 2 No preemption victims found for incoming pod.
```

- The control-plane node holds 0 search Pods and still counts as a spread domain. A third Pod on either worker makes the skew 2 − 0 = 2, which is greater than `maxSkew: 1`.
- The HPA reports `3 current / 3 desired`. It counts Pods it asked for, not Pods that run. Always check `kubectl get pods` for `Pending` before trusting `REPLICAS`.
- Do not test this with `kubectl cordon`. A cordoned worker gets an untolerated `unschedulable` taint, so `Honor` removes it from the domains and the Pods stack on the other worker instead of going Pending.

Restore both changes: `bash stages/stage7/scripts/apply.sh --env dev --skip-build`.

**If it fails:**

| You see | Likely cause | First command |
|---|---|---|
| All three Pods Running | The patch did not apply, or your cluster has more than two workers | `kubectl get deploy search -n $NS -o jsonpath='{.spec.template.spec.topologySpreadConstraints}'` |
| `Insufficient cpu` instead of spread | Workers are full; a different ceiling with the same symptom | `kubectl describe node apollo11-worker \| grep -A8 'Allocated resources'` |

## Task 6: Watch affinity and spread place scaled-out Pods

Stage 4 gave search a toleration for `workload=search:NoSchedule` and a *preferred* affinity for `apollo11.io/search-pool=dedicated`. Make `apollo11-worker2` a dedicated search node:

```bash
kubectl label node apollo11-worker2 apollo11.io/search-pool=dedicated
kubectl taint node apollo11-worker2 workload=search:NoSchedule
kubectl delete pod -n $NS -l app=search                # replacement is scheduled fresh
kubectl rollout status deploy/search -n $NS
kubectl get pods -n $NS -l app=search -o wide          # 1 Pod, on apollo11-worker2
kubectl patch hpa search-hpa -n $NS --type merge -p '{"spec":{"minReplicas":2}}'
sleep 20
kubectl get pods -n $NS -l app=search -o wide          # 2nd Pod on apollo11-worker
```

| Observation | Rule that caused it |
|---|---|
| The first Pod lands on `apollo11-worker2` | Preferred affinity, weight 100, raises that node's score. The toleration only *permits* the taint. |
| The second Pod lands on `apollo11-worker`, not the preferred node | The hard spread rule (`DoNotSchedule`, `maxSkew: 1`) filters before scoring. A second Pod on worker2 would make the skew 2 − 0. |
| `apollo11-worker2` still counts for the spread | `nodeTaintsPolicy: Honor` counts a tainted node only if search tolerates the taint, and it does |
| A new `flight` Pod (`kubectl rollout restart deploy/flight -n $NS`) avoids `apollo11-worker2` | flight has no toleration for `workload=search` |

- Why `delete pod` and not `rollout restart`: a rollout creates the new Pod while the old one is still Running, and the spread rule counts that old Pod. If it sits on worker2, the new Pod is pushed to worker1. A Pod being deleted is not counted.

Restore: `bash stages/stage7/scripts/scaling-lab.sh cleanup` removes exactly this label and taint from every worker. Then run `bash stages/stage7/scripts/apply.sh --env dev --skip-build` for the HPA.

## Task 7: Add an HPA to a service that has none (`flight`)

The chart templates only `search-hpa`. Until the chart has a per-service autoscaling block, create the HPA as a separate manifest you own.

1. Check the prerequisites. An HPA can only work if all three hold:

   ```bash
   kubectl get deploy flight -n $NS -o jsonpath='{.spec.template.spec.containers[*].resources.requests}{"\n"}'   # cpu present on every container
   kubectl get deploy flight -n $NS -o jsonpath='{.spec.template.spec.containers[0].readinessProbe.httpGet.path}{"\n"}'  # /healthz/ready
   kubectl top pods -n $NS -l app=flight                                                                             # metrics arrive
   ```

   Expected: `{"cpu":"100m","memory":"128Mi"}`, `/healthz/ready` and one usage line. flight is on the `default` tier.

2. Write `learner-work/stage7/work/flight-hpa.yaml`:

   ```yaml
   apiVersion: autoscaling/v2
   kind: HorizontalPodAutoscaler
   metadata:
     name: flight-hpa
     namespace: apollo-airlines-apps
   spec:
     scaleTargetRef: {apiVersion: apps/v1, kind: Deployment, name: flight}
     minReplicas: 1            # dev floor; match values-dev.yaml apps.flight.replicas
     maxReplicas: 3            # flight has soft spread (ScheduleAnyway), so >2 can share a worker
     metrics:
       - type: Resource
         resource:
           name: cpu
           target: {type: Utilization, averageUtilization: 30}   # low, for a laptop demo
     behavior:
       scaleDown:
         stabilizationWindowSeconds: 60
   ```

3. Apply it, check it, and load flight directly. A cached search barely reaches flight.

   ```bash
   kubectl apply --dry-run=server -f learner-work/stage7/work/flight-hpa.yaml
   kubectl apply -f learner-work/stage7/work/flight-hpa.yaml
   kubectl get hpa flight-hpa -n $NS                           # cpu: N%/30%, not <unknown>
   start_load "http://flight:8081/api/flights?origin=BOM&destination=SIN&date=$(date -u +%F)"
   kubectl get hpa flight-hpa -n $NS -w
   ```

   Expected: `REPLICAS` rises above 1 within a minute or two. When you stop the load, it falls back after the 60 s window.

4. Before you call it done, go through the checklist:

   | Check | Why |
   |---|---|
   | `minReplicas` ≥ the PDB's `minAvailable` (prod PDBs: `stages/stage7/overlays/prod/pdb.yaml`) | Otherwise a drain at the floor is blocked |
   | flight-db can take `maxReplicas` × its per-Pod query rate | More flight Pods move the bottleneck to PostgreSQL |
   | The Deployment's `replicas` field is not re-applied on every deploy | See Task 8 |
   | If Argo CD manages the release, `ignoreDifferences: /spec/replicas` exists for `flight` | The Stage 7 Applications ignore it only for `search` |

5. Clean up:

   ```bash
   stop_load
   kubectl delete -f learner-work/stage7/work/flight-hpa.yaml
   bash stages/stage7/scripts/apply.sh --env dev --skip-build   # puts flight back to 1 replica
   ```

## Task 8: Avoid the Helm `replicas` reset

`templates/apps/search.yaml` always renders `spec.replicas` from `apps.search.replicas`, even with the HPA enabled. Every `helm upgrade` therefore sets search back to the values floor, and the HPA then has to scale it up again. This includes the `apply.sh --skip-build` restore used on this page.

1. Watch it happen:

   ```bash
   kubectl patch hpa search-hpa -n $NS --type merge -p '{"spec":{"minReplicas":3}}'   # HPA scales to 3
   sleep 30; kubectl get deploy search -n $NS -o jsonpath='{.spec.replicas}{"\n"}'   # 3
   helm upgrade apollo11 stages/stage7/helm/apollo11 -n $NS --kube-context "$KUBE_CONTEXT" --reuse-values \
     --set autoscaling.search.minReplicas=3 --set autoscaling.search.maxReplicas=3
   kubectl get deploy search -n $NS -o jsonpath='{.spec.replicas}{"\n"}'              # 1 for a moment
   kubectl get events -n $NS --field-selector involvedObject.name=search --sort-by=.lastTimestamp | tail -4
   ```

   Expected: right after the upgrade, `.spec.replicas` is 1 (the dev floor) and the ReplicaSet scales down. Within one HPA period (15 s) the HPA scales it back to 3. Under real load that gap is a capacity dip.

2. Safe ways to work with it:

   | Situation | Do this |
   |---|---|
   | Deploying during a traffic peak | Pass the current count: `--set apps.search.replicas=$(kubectl get deploy search -n $NS -o jsonpath='{.spec.replicas}')` |
   | Deploying through Argo CD | Nothing. The Stage 7 Applications already ignore `/spec/replicas` on `search`. |
   | Adding an HPA to another service | Add the same `ignoreDifferences` entry for that Deployment; ask for the chart change below |

   The lasting fix is a chart change: leave `replicas` out of a Deployment while its HPA is enabled. It is listed as a code follow-up for the chart maintainers.

3. Restore: `bash stages/stage7/scripts/apply.sh --env dev --skip-build`.

## Task 9: Read a VPA recommendation and act on it

1. Turn on the recommendation-only VPA in dev and give it traffic to observe:

   ```bash
   bash stages/stage7/scripts/apply.sh --env dev --skip-build --with-vpa
   kubectl get deploy -n kube-system | grep vpa       # vpa-recommender, vpa-updater
   start_load "$SEARCH_URL"
   kubectl get vpa search-vpa -n $NS -w
   ```

   The recommender runs about once a minute. A first recommendation usually appears within a few minutes; the bounds narrow as history builds up over hours and days.

   ```text
   NAME         MODE   CPU   MEM        PROVIDED   AGE
   search-vpa   Off                                30s
   search-vpa   Off    63m   131072k    True       2m
   ```

2. Read the full recommendation:

   ```bash
   kubectl describe vpa search-vpa -n $NS | sed -n '/Recommendation:/,$p'
   ```

   ```text
   Recommendation:
     Container Recommendations:
       Container Name:  search
       Lower Bound:
         Cpu:     50m
         Memory:  131072k
       Target:
         Cpu:     63m
         Memory:  131072k
       Uncapped Target:
         Cpu:     63m
         Memory:  131072k
       Upper Bound:
         Cpu:     1
         Memory:  512Mi
   ```

   | Field | Meaning | How to use it |
   |---|---|---|
   | `Target` | Suggested request, clamped to `minAllowed` (50m / 64Mi) and `maxAllowed` (1 / 512Mi) | The candidate new request |
   | `Uncapped Target` | The same suggestion without the min/max clamp | If it differs from `Target`, your `minAllowed`/`maxAllowed` policy is cutting it |
   | `Lower Bound` / `Upper Bound` | Confidence range. It is wide with little history and narrows over time. | An `Upper Bound` at `maxAllowed` means "not enough data yet". Do not size from it. |
   | Units | Memory is often printed in `k` (1000 bytes) or plain bytes. `131072k` ≈ 125Mi. | Convert before comparing with `128Mi` |

3. Act on it. The recommendation applies to search only, but search shares the `default` tier (100m / 128Mi) with **flight** (`values.yaml`: `apps.flight.tier: default`). The values schema only accepts the tier names `default`, `flagship`, `python`, `low` and `edge`. That leaves three honest options:

   | Option | Effect | When |
   |---|---|---|
   | Test it out of band: `kubectl set resources deploy/search -n $NS --requests=cpu=70m,memory=128Mi --limits=cpu=70m,memory=128Mi` | Only search changes; the next `helm upgrade` reverts it | Measuring whether the advice helps (step 4) |
   | Edit `tiers.default` in `values.yaml` | Resizes **search and flight** | Only if flight's own usage supports the same numbers |
   | Add a per-service tier or override to the chart | Search only, reviewed in Git | The lasting fix; listed as a code follow-up |

   Do not pick `tier: low` or `tier: flagship` just because the numbers fit. Those tiers belong to notification and booking, and they can change for their own reasons.

4. Measure the change before committing it. Remember that the HPA divides by the request: at 70m, the 70% target fires at about 49m per Pod instead of 70m, so search scales out earlier.

   ```bash
   kubectl set resources deploy/search -n $NS --requests=cpu=70m,memory=128Mi --limits=cpu=70m,memory=128Mi
   kubectl rollout status deploy/search -n $NS
   kubectl get hpa search-hpa -n $NS -w      # same load, higher %, possibly more replicas
   ```

   Compare replicas and the search p95 (Grafana *Service Runtime*, or a [k6 run](./k6.md)) with the 100m run.

5. Restore dev. This step matters: `verify.sh --env dev` fails `vpa/search-vpa exists in dev (expected disabled)` while the VPA is still present.

   ```bash
   stop_load
   bash stages/stage7/scripts/apply.sh --env dev --skip-build      # no --with-vpa: Helm deletes search-vpa, resets resources
   kubectl get vpa -n $NS                                         # No resources found
   ```

   The VPA controllers stay in `kube-system` until `teardown.sh --purge`. That is harmless in `Off` mode.

**If it fails:**

| You see | Likely cause | First command |
|---|---|---|
| `error: the server doesn't have a resource type "vpa"` | VPA CRD not installed (dev without `--with-vpa`) | Re-run step 1 |
| `PROVIDED` empty after 10 minutes | Recommender not running, or no metrics | `kubectl logs -n kube-system deploy/vpa-recommender --tail=40`; `kubectl top pods -n $NS -l app=search` |
| Recommendation equals `minAllowed` exactly | search is almost idle, so the clamp sets the target | Keep load running longer, and look at `Uncapped Target` |

### VPA update modes

| Mode | What VPA does to Pods | Needs | Safe beside a CPU HPA? |
|---|---|---|---|
| `Off` (Apollo) | Nothing; writes a recommendation only | recommender | Yes |
| `Initial` | Sets requests when a Pod is created; never evicts | admission controller | Only on resources the HPA does not scale on (for example memory only) |
| `Recreate` / `Auto` | Evicts Pods whose requests are far from the target, and re-admits them with new values. `Auto` currently behaves like `Recreate`. | admission controller + updater | No, on CPU |
| `InPlaceOrRecreate` | Tries an in-place Pod resize first, then evicts | admission controller + updater + Kubernetes in-place resize; feature-gated in recent VPA releases | No, on CPU |

Apollo's bundle omits the admission controller, so only `Off` works here.

## Check yourself

<details>
<summary>`TARGETS` shows `cpu: 72%/70%` for ten minutes and replicas never change. Is the HPA broken?</summary>

No. 72 ÷ 70 ≈ 1.03 is inside the 0.9–1.1 tolerance band, so the controller makes no change.
</details>

<details>
<summary>`ScalingActive False FailedGetResourceMetric` and `kubectl top pods` works. What do you check next?</summary>

The CPU requests of every container in the Pod. The message reads `missing request for cpu in container ...`. If `kubectl top` failed too, check metrics-server instead.
</details>

<details>
<summary>The HPA says `3 current / 3 desired`, but users see no improvement. What else must you look at?</summary>

`kubectl get pods -l app=search`. Replicas can be `Pending` (spread or CPU), and the HPA counts them anyway. Then check whether the bottleneck is downstream (flight, flight-db).
</details>

<details>
<summary>The VPA target for search is 40m CPU. Why must you not just set `tiers.default.cpu: 40m`?</summary>

`flight` also uses `tier: default`, so it would be resized too. Also, at 40m the HPA's 70% target fires at 28m per Pod, so search's scaling behaviour changes. Measure with an out-of-band change first, then make a search-only change in the chart.
</details>

<details>
<summary>Why does a `helm upgrade` during a spike briefly cut search to its floor?</summary>

The Deployment template always renders `replicas`. Helm's three-way merge sees the live value (raised by the HPA) differ from the chart and patches it back. Pass the current count, deploy through Argo CD (which ignores `/spec/replicas`), or remove `replicas` from the template while the HPA is enabled.
</details>

**Next:** [Operate: k6 load tests](./k6.md).

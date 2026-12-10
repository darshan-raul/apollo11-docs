---
title: "Scheduling and placement"
description: "How kube-scheduler filters and scores nodes, why taints repel Pods, how tolerations and nodeAffinity differ, and a reversible worker taint lab."
---

# Scheduling and placement

*Stage 4 · Flight Control*

:::info[What you will build and learn]
- Trace `kube-scheduler`'s two phases (**Filter** → **Score**).
- Separate **taints & tolerations** (repel vs. permit) from **`nodeAffinity`** (attract).
- Decode common `FailedScheduling` events when a Pod stays stuck `Pending`.
- Taint one worker node on `kind-apollo11`, prove an untolerated Pod stays `Pending`, then remove the taint cleanly.
:::

## Filter → Score: how `kube-scheduler` picks a node

When a Pod has no `spec.nodeName` yet, `kube-scheduler` runs two phases:
1. **Filter (hard rules):** Drop any node that fails CPU/memory requests, untolerated taints, or required `nodeAffinity`. If zero nodes pass, the Pod stays **`Pending`** with a `FailedScheduling` event.
2. **Score (preferences):** Rank surviving nodes (0–100) using preferred `nodeAffinity` weights and replica spread, and bind the winner.

| Primitive | What it actually does | Common trap |
|---|---|---|
| **`NoSchedule` taint** (e.g., on `apollo11-control-plane`) | Blocks new untolerated Pods from scheduling there | Does **not** evict Pods already running on that node |
| **`toleration`** | *Permits* a Pod onto a tainted node (`search` tolerates `workload=search:NoSchedule`) | Does **not** force or attract the Pod onto that node! |
| **`preferred` `nodeAffinity`** | Gives matching nodes a score boost (e.g., `search` prefers `apollo11.io/search-pool=dedicated`) | Soft preference—Pod still runs elsewhere if no node has that label |

## Choosing between `nodeSelector`, `required`, and `preferred` `nodeAffinity`

| Mechanism | Rule type | Operator expressiveness | When to use |
|---|---|---|---|
| `nodeSelector` | Hard Filter | Exact `key: value` equality only | Simple pinning (e.g. `kubernetes.io/hostname: apollo11-worker`) |
| `requiredDuringSchedulingIgnoredDuringExecution` | Hard Filter | `In`, `NotIn`, `Exists`, `DoesNotExist`, `Gt`, `Lt` | Mandatory hardware/zone placement; Pod stays `Pending` if no node matches |
| `preferredDuringSchedulingIgnoredDuringExecution` | Soft Score (`weight: 1..100`) | Same match expressions + weights | Prefer dedicated pools (`search-pool=dedicated`) without stranding Pods if unavailable |

```yaml
# Hard vs. soft nodeAffinity side by side
affinity:
  nodeAffinity:
    requiredDuringSchedulingIgnoredDuringExecution:
      nodeSelectorTerms:
        - matchExpressions:
            - {key: kubernetes.io/os, operator: In, values: [linux]}
    preferredDuringSchedulingIgnoredDuringExecution:
      - weight: 100
        preference:
          matchExpressions:
            - {key: apollo11.io/search-pool, operator: In, values: [dedicated]}
```

*(Note: `IgnoredDuringExecution` means already-running Pods are never evicted if a node's labels change later.)*

| Taint `effect` | What it does | Where you see it |
|---|---|---|
| **`NoSchedule`** | Blocks new untolerated Pods from scheduling; existing Pods stay | Dedicated workload/GPU node pools, `control-plane` |
| **`PreferNoSchedule`** | Scheduler tries to avoid the node, but places Pods there if no other room fits | Soft node isolation |
| **`NoExecute`** | Blocks new scheduling **and evicts already-running untolerated Pods** (immediately, or after `tolerationSeconds`) | Built-in `node.kubernetes.io/not-ready:NoExecute` and `unreachable:NoExecute` default to `tolerationSeconds: 300` |

- **`podAffinity` / `podAntiAffinity` vs. `topologySpreadConstraints`:** `podAffinity` co-locates Pods near peers (e.g., cache next to compute) while `podAntiAffinity` forbids sharing a node/zone—useful for hard separation, whereas `topologySpreadConstraints` distributes replicas evenly (`maxSkew: 1`) even when replica count exceeds node count.

Look at `stages/stage4/k8s/apps/search/search-dep.yaml` combining both:

```yaml
      tolerations:
        - key: workload
          operator: Equal
          value: search
          effect: NoSchedule
      affinity:
        nodeAffinity:
          preferredDuringSchedulingIgnoredDuringExecution:
            - weight: 100
              preference:
                matchExpressions:
                  - key: apollo11.io/search-pool
                    operator: In
                    values: [dedicated]
```

## Hands-on lab: taint a worker and see `Pending` (`FailedScheduling`)

1. **Inspect existing node taints and where `search` runs:**

```bash
kubectl get nodes -o custom-columns=NAME:.metadata.name,TAINTS:.spec.taints
kubectl get pods -n apollo-airlines-apps -l app=search -o wide
```

2. **Taint `apollo11-worker` and try pinning a test Pod there without a toleration:**

```bash
kubectl taint node apollo11-worker apollo11.io/maintenance=true:NoSchedule
kubectl apply -f - <<'YAML'
apiVersion: v1
kind: Pod
metadata:
  name: taint-probe
  namespace: apollo-airlines-apps
spec:
  restartPolicy: Never
  nodeSelector:
    kubernetes.io/hostname: apollo11-worker
  containers:
    - name: pause
      image: busybox:1.36.1
      command: ["sleep", "300"]
      resources:
        requests: {cpu: 10m, memory: 16Mi}
        limits: {cpu: 10m, memory: 16Mi}
YAML
sleep 4
kubectl describe pod taint-probe -n apollo-airlines-apps | grep -A 5 Events:
```

You will see `FailedScheduling`: `node(s) had untolerated taint {apollo11.io/maintenance: true}`—while existing Pods already on `apollo11-worker` keep running untouched!

3. **Clean up the taint and test Pod:**

```bash
kubectl delete pod taint-probe -n apollo-airlines-apps
kubectl taint node apollo11-worker apollo11.io/maintenance=true:NoSchedule-
```

## Check your understanding

<KnowledgeCheck
  title="Check your understanding: scheduling"
  questions={[
    {
      question: "You add a toleration for workload=search:NoSchedule to search-dep.yaml. Does that guarantee search Pods only run on nodes with that taint?",
      options: [
        "Yes—tolerations pin Pods to tainted nodes.",
        "No—a toleration only permits scheduling onto tainted nodes; the Pod can still land on untainted workers unless combined with required nodeAffinity.",
        "Yes—tolerations move already-running Pods."
      ],
      answer: 1,
      explanation: "Taints/tolerations repel or permit; nodeAffinity or nodeSelector attracts Pods."
    },
    {
      question: "You apply a NoSchedule taint to apollo11-worker. What happens to booking Pods already running on apollo11-worker?",
      options: [
        "They are immediately evicted.",
        "They keep running; NoSchedule only blocks new untolerated Pods (evicting running Pods requires NoExecute or kubectl drain).",
        "They restart in place."
      ],
      answer: 1,
      explanation: "NoSchedule affects scheduling of new Pods only."
    },
    {
      question: "Which Kubernetes event tells you a Pod is Pending because of CPU limits, node labels, or taints?",
      options: [
        "ImagePullBackOff",
        "FailedScheduling in kubectl describe pod",
        "OOMKilled"
      ],
      answer: 1,
      explanation: "kube-scheduler writes FailedScheduling events explaining exactly which Filter plugin rejected each node."
    }
  ]}
/>

In Stage 7 the same toleration and preferred affinity decide where HPA scale-out replicas land; [Operate: HPA and VPA, Task 6](../../operate/hpa-and-vpa.md#task-6-watch-affinity-and-spread-place-scaled-out-pods) turns a worker into a dedicated search node and shows the hard spread rule overriding the soft preference.

Next: [Priority and spreading](./priority-and-spreading) prevents all replicas from landing on one node and decides what stays running when capacity runs short.

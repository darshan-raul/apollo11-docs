---
title: "GitOps and ownership"
description: "Read real Argo CD Application YAML, separate Synced/OutOfSync from Healthy/Degraded, see why prod disables selfHeal, and test drift reconciliation."
---

# GitOps and ownership

*Stage 5 · Payload Integration*

:::info[What you will build and learn]
- Contrast **push-based scripts** (`helm upgrade` / `apply.sh`) with **pull-based GitOps** (**Argo CD**).
- Read an Apollo Argo CD `Application` manifest (`source`, `destination`, `project`, `syncPolicy.automated`).
- Separate Argo CD's two status axes: **Sync** (`Synced` vs. `OutOfSync`) and **Health** (`Healthy` vs. `Degraded`).
- Understand why **`apollo11-prod` disables auto-sync and ignores `/spec/replicas`**, and why shared cluster singletons live in `platform/platform.yaml`.
:::

Helm and Kustomize still wait for **a human or CI script** to run a command—and neither notices if someone later runs `kubectl scale deploy/booking --replicas=5` directly on the cluster. That silent divergence between Git and reality is **configuration drift**.

**Argo CD** (Stage 5's Substage 5B in `stages/stage5/argocd/`) flips delivery from push to pull:

1. **`argocd-repo-server`** pulls your Git repository and runs `helm template` with `values-{dev,staging,prod}.yaml`.
2. **`argocd-application-controller`** continuously diffs rendered YAML against the live cluster (`ServerSideDiff=true`).
3. On `dev` and `staging` (`selfHeal: true`), manual `kubectl` edits mark the Application **`OutOfSync`** and Argo CD reverts them automatically back to Git.

<FlowStepper
  title="Pull-Based GitOps Loop with Argo CD"
  subtitle="Git holds desired manifests and image tags; Argo CD reconciles drift automatically without CI holding cluster-admin keys."
  viewBox="0 0 900 320"
  nodes={[
    {id: "git", label: "Git Repo (Apollo11)", sublabel: "helm/apollo11 + values-*.yaml", x: 24, y: 54, width: 204, height: 58, tone: "control"},
    {id: "reg", label: "GHCR Registry", sublabel: "Trivy-scanned images", x: 24, y: 204, width: 204, height: 58, tone: "edge"},
    {id: "repo", label: "argocd-repo-server", sublabel: "Clones Git & runs helm template", x: 320, y: 54, width: 236, height: 58, tone: "workload"},
    {id: "ctrl", label: "Argo CD Controller", sublabel: "Diffs Git vs. live cluster", x: 320, y: 204, width: 236, height: 58, tone: "control"},
    {id: "api", label: "kube-apiserver", sublabel: "dev / staging / prod namespaces", x: 642, y: 128, width: 234, height: 58, tone: "data"}
  ]}
  edges={[
    {id: "e1", from: "git", to: "repo", label: "Pulls Git"},
    {id: "e2", from: "repo", to: "ctrl", label: "Rendered YAML"},
    {id: "e3", from: "ctrl", to: "api", label: "ServerSideApply"},
    {id: "e4", from: "reg", to: "api", label: "kubelet pulls image"},
    {id: "e5", from: "api", to: "ctrl", label: "Watch drift", dashed: true}
  ]}
  steps={[
    {
      badge: "Step 1 · Render",
      title: "Argo CD pulls Git and renders the Helm chart",
      description: "repo-server clones Apollo11 and runs helm template with the environment's values file.",
      activeNodes: ["git", "repo"],
      activeEdges: ["e1"]
    },
    {
      badge: "Step 2 · Diff & Sync",
      title: "Controller diffs rendered YAML against live cluster state",
      description: "Differences mark the Application OutOfSync; automated sync applies the Git state via ServerSideApply.",
      activeNodes: ["repo", "ctrl", "api"],
      activeEdges: ["e2", "e3"]
    },
    {
      badge: "Step 3 · Self-Heal",
      title: "Manual kubectl changes trigger OutOfSync and auto-revert",
      description: "Running kubectl scale manually causes drift against Git, and Argo CD reverts replicas right back to Git's count.",
      activeNodes: ["api", "ctrl"],
      activeEdges: ["e5", "e3"]
    }
  ]}
/>

## Reading a real Argo CD `Application` (`argocd/applications/dev.yaml`)

Notice Argo CD is just Kubernetes custom resources (`Application` and `AppProject`) pointing a Git source at a cluster destination:

```yaml
# stages/stage5/argocd/applications/dev.yaml (trimmed)
kind: Application
metadata:
  name: apollo11-dev
  namespace: argocd
spec:
  project: apollo-airlines               # Restricts allowed Git repos, namespaces, and cluster kinds
  source:
    repoURL: https://github.com/darshan-raul/Apollo11.git
    targetRevision: HEAD
    path: stages/stage5/helm/apollo11    # Uses the exact same Helm chart from Chapter 1
    helm:
      valueFiles: [values-dev.yaml]
      parameters:
        - {name: namespaces.apps, value: apollo-airlines-dev-apps}
        - {name: image.repository, value: ghcr.io/darshan-raul/apollo11/stage5}
  destination:
    server: https://kubernetes.default.svc
    namespace: apollo-airlines-dev-apps
  syncPolicy:
    automated:
      prune: true                        # Delete Kubernetes objects removed from Git
      selfHeal: true                     # Revert manual kubectl changes back to Git
```

Remember one key boundary: **Argo CD renders the chart via `helm template` and applies the YAML itself**—so under Argo CD, `helm list -A` is **empty** (`sh.helm.release.v1.*` Secrets are not created, and Argo CD's sync history replaces `helm history`).

## Sync vs. Health—and why `prod` is configured differently

| Argo CD status axis | Question it answers | Example failure |
|---|---|---|
| **`Synced` vs. `OutOfSync`** | Does live cluster YAML equal Git? | Someone ran `kubectl scale` manually → **`OutOfSync`** |
| **`Healthy` vs. `Degraded`** | Are Pods/Deployments passing probes and running? | Git commits a bad image tag (`v999-missing`) → **`Synced` + `Degraded`**! |

Three intentional safety rules separate Apollo's environments:
1. **`apollo11-prod` has NO `automated:` sync block:** Argo CD computes and displays the diff (`OutOfSync`), then waits for a human operator to review and click/run Sync.
2. **`apollo11-prod` ignores `/spec/replicas`:** If an on-call engineer manually scales `booking` up during a traffic incident (or an HPA scales it in Stage 7), Argo CD won't fight the emergency scaling back down to Git's baseline.
3. **One owner for cluster singletons (`platform.yaml` + `AppProject`):** Cluster-scoped objects (`PriorityClass`, `GatewayClass`, MetalLB pools) live once in `stages/stage5/argocd/platform/platform.yaml`, while `apollo11-dev`, `-staging`, and `-prod` are restricted by `AppProject/apollo-airlines` from modifying cluster-scoped resources so three Applications never fight over them.

## Validate offline or test live drift self-healing

Validate all Argo CD YAML offline right now:

```bash
bash stages/stage5/argocd/scripts/validate.sh
```

Once Argo CD is bootstrapped in Step 6 of the [Stage 5 walkthrough](../../stage-5#step-6-argo-cd-git-applies-the-change) (note: for local self-healing without GHCR dependency, follow Step 6's `targetRevision` + local `apollo11` parameter instructions), test live drift reversal:

```bash
kubectl scale deploy/booking -n apollo-airlines-dev-apps --replicas=5
kubectl get application apollo11-dev -n argocd -w            # OutOfSync -> Synced
kubectl get deploy booking -n apollo-airlines-dev-apps -o jsonpath='{.spec.replicas}{"\n"}'   # back to 1
```

## Check your understanding

<KnowledgeCheck
  title="Check your understanding: GitOps and ownership"
  questions={[
    {
      question: "Someone merges a broken image tag (v999-missing) to Git and Argo CD syncs it. What do Argo CD's Sync and Health statuses show?",
      options: [
        "OutOfSync and Healthy.",
        "Synced (the cluster YAML matches Git) and Degraded/Progressing (Pods fail in ImagePullBackOff).",
        "Argo CD automatically edits Git back."
      ],
      answer: 1,
      explanation: "Sync compares cluster YAML against Git; Health measures whether the resulting Pods actually work."
    },
    {
      question: "An engineer runs `kubectl scale deploy/booking --replicas=5` in dev while Argo CD selfHeal: true is active. What happens?",
      options: [
        "Argo CD pushes a new Git commit with replicas: 5.",
        "Argo CD flags apollo11-dev as OutOfSync and reverts booking replicas back to values-dev.yaml.",
        "kube-apiserver rejects kubectl scale."
      ],
      answer: 1,
      explanation: "GitOps is strictly Git -> cluster; selfHeal undoes manual out-of-band mutations."
    },
    {
      question: "Why does apollo11-prod omit automated: syncPolicy and ignoreDifferences on /spec/replicas?",
      options: [
        "So humans approve production rollouts explicitly and on-call/HPA scaling isn't reverted mid-incident.",
        "Argo CD cannot sync namespaces named prod.",
        "Prod has no Deployments."
      ],
      answer: 0,
      explanation: "Production separates visibility (OutOfSync diff alerts) from unattended mutation and preserves dynamic replica scaling."
    },
    {
      question: "After deploying Apollo through Argo CD, why does `helm list -n apollo-airlines-dev-apps` show nothing?",
      options: [
        "Argo CD deletes Helm Charts.",
        "Argo CD renders the chart via helm template and applies plain YAML itself via ServerSideApply instead of running helm install release Secrets.",
        "helm list only checks default namespace."
      ],
      answer: 1,
      explanation: "Argo CD uses Helm only as a template renderer and tracks history via Argo CD revisions rather than Helm Secrets."
    }
  ]}
/>

Next: [Promotion and rollback](./promotion-and-rollback) covers moving tested builds from `dev` → `staging` → `prod` and why `helm rollback` cannot undo database migrations.

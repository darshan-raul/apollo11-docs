---
title: "GitOps and ownership"
description: "Understand pull-based GitOps with Argo CD (Substage 5B), OutOfSync vs Degraded status, and how selfHeal reverts manual kubectl drift."
---

# GitOps and ownership

*Stage 5 · Payload Integration*

:::info[What you will build and learn]
- Contrast **push-based scripts** (`apply.sh`) with **pull-based GitOps** (**Argo CD**).
- Separate Argo CD's two status axes: **Sync** (`Synced` vs. `OutOfSync`) and **Health** (`Healthy` vs. `Degraded`).
- Understand `AppProject`, environment `Application`s (`dev`, `staging`, `prod`), and how `selfHeal` reverts ad-hoc `kubectl` edits back to Git.
:::

Even with Helm and CI, someone running `kubectl scale deploy/booking --replicas=5` in production creates **silent drift** between Git and the live cluster.

**Argo CD** (Stage 5's optional Substage 5B in `stages/stage5/argocd/`) closes that loop using the same reconciliation pattern you saw in Ignition:
1. `argocd-repo-server` pulls the Git repository and runs `helm template` with `values-{dev,staging,prod}.yaml`.
2. `argocd-application-controller` diffs that rendered YAML against the live cluster (`ServerSideDiff=true`).
3. When `selfHeal` is enabled (in `dev` and `staging`), any manual `kubectl` edit makes the Application **`OutOfSync`** and Argo CD automatically reverts it back to match Git!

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

## Sync vs. Health (never confuse the two!)

| Argo CD status | What it checks | Example |
|---|---|---|
| **`Synced` vs. `OutOfSync`** | Does the live cluster YAML match Git? | Someone ran `kubectl scale` → **`OutOfSync`** |
| **`Healthy` vs. `Degraded`** | Are the Pods/Deployments actually passing probes and running? | Git points to a broken image tag → **`Synced` + `Degraded`**! |

## How Apollo scopes Argo CD (`AppProject` + `platform.yaml`)

- **`AppProject` (`apollo-airlines`):** Restricts which Git repos and target namespaces Argo CD may deploy into.
- **Three `Application`s (`apollo11-dev`, `apollo11-staging`, `apollo11-prod`):** Each owns its own namespace pair (`apollo-airlines-<env>-apps` and `-ui`), while cluster-wide resources (`PriorityClass`, `GatewayClass`) live in shared `platform/platform.yaml` so the three apps don't fight over them.

*(You can validate the Argo CD manifests offline with `bash stages/stage5/argocd/scripts/validate.sh`, or run the full Substage 5B drift drill in Step 6 of the [Stage 5 walkthrough](../../stage-5).)*

## Check your understanding

<KnowledgeCheck
  title="Check your understanding: GitOps and ownership"
  questions={[
    {
      question: "Someone pushes a broken image tag (v999-missing) to Git and Argo CD syncs it. What do Sync and Health show?",
      options: [
        "OutOfSync and Healthy.",
        "Synced (the cluster YAML matches Git) and Degraded/Progressing (Pods fail ImagePullBackOff).",
        "Argo CD automatically rewrites the Git tag."
      ],
      answer: 1,
      explanation: "Sync measures equality with Git, not runtime health—Argo CD faithfully applies whatever is in Git."
    },
    {
      question: "An engineer runs `kubectl scale deploy/booking --replicas=5` in dev while Argo CD selfHeal is enabled. What happens?",
      options: [
        "Argo CD commits replicas: 5 back to Git.",
        "Argo CD marks the app OutOfSync and reverts booking back to the replica count declared in Git.",
        "kube-apiserver blocks kubectl scale."
      ],
      answer: 1,
      explanation: "GitOps is one-way from Git to cluster: selfHeal overwrites manual cluster drift back to Git truth."
    },
    {
      question: "Why do apollo11-dev, staging, and prod disable cluster-scoped PriorityClasses and GatewayClass in their Applications?",
      options: [
        "So three environment Applications don't fight over owning the same cluster-wide singleton objects (platform.yaml owns them once).",
        "Argo CD cannot sync cluster-scoped resources.",
        "Prod doesn't use Envoy Gateway."
      ],
      answer: 0,
      explanation: "Cluster-scoped singletons must have exactly one owner rather than being managed by three separate environment Applications."
    }
  ]}
/>

Next: [Promotion and rollback](./promotion-and-rollback) covers moving tested builds from `dev` → `staging` → `prod` and why `helm rollback` cannot undo database migrations.

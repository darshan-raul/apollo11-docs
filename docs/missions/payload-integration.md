---
title: "Stage 5 — Payload Integration: Change the Airline on Purpose"
sidebar_label: "Mission briefing"
---

# Stage 5 · Payload Integration: delivery

:::info[Module overview]
- **Status:** Runnable local lab (`Apollo11/stages/stage5` — Helm/dev 174/174, Kustomize/dev 163/163, optional Argo CD 74/74)
- **Prerequisites:** [Stage 4 · Flight Control](./flight-control) (probes, QoS, PDBs, StatefulSets, Envoy Gateway)
- **Estimated study time:** 4–5 hours (6 chapters + Stage 5 walkthrough)
- **Architectural shift:** Hand-applied raw YAML directories → a versioned Helm chart (`values-dev/staging/prod.yaml`), Kustomize `overlays/base/` + environment overlays, GitHub Actions CI publishing non-root images to GHCR, and optional Argo CD continuous GitOps reconciliation
:::

## The mission problem

Stage 4's Apollo Airlines cluster is reliable, but shipping a change still relies on imperative shell scripts applying raw YAML files one directory at a time. That breaks down immediately when you need three environments (`dev`, `staging`, `prod`) with different replica counts, image tags, and `PodDisruptionBudget` policies—or when someone runs an ad-hoc `kubectl scale` in production and drifts the live cluster away from Git.

Stage 5 does not change Apollo Airlines' application behavior. Instead, it wraps the exact Stage 4 workloads in a repeatable delivery pipeline: **Helm** packages and versions the release, **Kustomize** offers patch-based environment overlays for comparison, **GitHub Actions + GHCR** builds and publishes immutable container images, and **Argo CD** continuously reconciles cluster state against Git.

## What changes in this module

<ArchitectureCanvas
  title="Stage 5: Helm, Kustomize, GitHub Actions CI & Argo CD GitOps"
  subtitle="Stage 5 wraps the exact Stage 4 workloads in parameterized packaging, immutable GHCR builds, and pull-based reconciliation."
  flow={["Git Repo (Apollo11)", "CI + Trivy -> GHCR", "Helm / Kustomize", "Argo CD Sync", "kind Cluster (10 Workloads)"]}
  zones={[
    {
      id: "source",
      title: "Source & Container Registry",
      subtitle: "Git + GitHub Actions + GHCR",
      tone: "edge",
      items: [
        {
          id: "git",
          name: "Git Repository",
          badge: "Truth",
          sublabel: "charts · overlays · app code",
          tone: "control",
          connectsTo: ["ci", "helm", "kustomize"],
          detail: "Holds both application source and declarative environment definitions—enabling peer-reviewed promotion across dev, staging, and prod."
        },
        {
          id: "ci",
          name: "GitHub Actions + GHCR",
          badge: "Trivy-gated",
          sublabel: "sha-<commit> & :latest (non-root)",
          tone: "edge",
          connectsTo: ["cluster"],
          detail: "Runs Helm v4.3.1/kubectl v1.37.1/Go 1.27.3 validation, Trivy v0.75.0 scans, and publishes exact artifact tarballs for Stages 5–7 to GHCR."
        }
      ]
    },
    {
      id: "pkg",
      title: "Packaging Layer",
      subtitle: "Dual-mode comparison",
      tone: "control",
      items: [
        {
          id: "helm",
          name: "Helm Chart (Canonical)",
          badge: "174 checks",
          sublabel: "values-dev / staging / prod.yaml",
          tone: "control",
          connectsTo: ["argo"],
          detail: "Canonical source of truth from Stage 5 onward. Supports values.schema.json validation, helm rollback, and helm test smoke hooks."
        },
        {
          id: "kustomize",
          name: "Kustomize Overlays",
          badge: "163 checks",
          sublabel: "overlays/base + env patches",
          tone: "workload",
          connectsTo: ["argo"],
          detail: "Helm-generated base + replicas/images transformers + JSON 6902 patch for pure-YAML comparison without Go template syntax."
        }
      ]
    },
    {
      id: "gitops",
      title: "GitOps Reconciliation",
      subtitle: "argocd -> kind",
      tone: "data",
      items: [
        {
          id: "argo",
          name: "Argo CD (Substage 5B)",
          badge: "74 checks",
          sublabel: "AppProject + 3 Applications",
          tone: "warn",
          connectsTo: ["cluster"],
          detail: "Pulls Git continuously, computes ServerSideDiff, syncs apollo11-{dev,staging,prod}, and self-heals manual kubectl drift."
        },
        {
          id: "cluster",
          name: "Kubernetes Cluster",
          badge: "Stage 4 stack",
          sublabel: "10 workloads + Envoy Gateway",
          tone: "data",
          detail: "Pulls GHCR images onto worker nodes and maintains live resources matching Git."
        }
      ]
    }
  ]}
/>

### Delivery paths compared in Stage 5

| Delivery layer | Repo artifact | Primary strength | Verify target |
|---|---|---|---|
| **Helm chart** | `stages/stage5/helm/apollo11/` (`values-dev/staging/prod.yaml`) | Parameterized single release with revision history & `helm rollback` | `174/174` checks |
| **Kustomize overlays** | `stages/stage5/overlays/base/` + `overlays/{dev,staging,prod}/` | Pure YAML patches with zero Go-template syntax | `163/163` checks |
| **GitHub Actions + GHCR** | `.github/workflows/main.yml` + `test/ci.sh` | Reproducible non-root (`UID 10001` / `101`) builds to `ghcr.io/darshan-raul/apollo11/stage{5,6,7}/<service>` | Hosted CI + local `test/ci.sh` |
| **Argo CD GitOps (optional Substage 5B)** | `AppProject` (`apollo-airlines`) + 3 environment `Application`s (`apollo11-dev`, `apollo11-staging`, `apollo11-prod`) + `platform/platform.yaml` | Pull-based continuous sync, drift detection, and self-healing | `74/74` live checks |

## Chapter roadmap

| # | Chapter | Focus | Est. Time |
|---|---|---|---|
| 1 | [Rendering and Helm](../learn/delivery/rendering-and-helm) | Templates, value layering, `values.schema.json`, release Secrets, Helm 4 upgrades and rollback | 45 min |
| 2 | [Kustomize comparison](../learn/delivery/kustomize-comparison) | Patch-driven `overlays/base/` + `overlays/{dev,staging,prod}/` without Go templates, and `compare-lab.sh` | 30 min |
| 3 | [CI and image delivery](../learn/delivery/ci-and-image-delivery) | CI validation, Trivy scanning, numeric non-root UIDs, and immutable `sha-<commit>` GHCR tags | 20 min |
| 4 | [GitOps and ownership](../learn/delivery/gitops-and-ownership) | Pull-based reconciliation with Argo CD (`OutOfSync` vs. `Degraded`) and self-healing manual `kubectl` drift | 20 min |
| 5 | [CRDs, operators, and finalizers](../learn/delivery/crds-operators-and-finalizers) | How CRDs extend the API, `ownerReferences`, and safely diagnosing stuck `Terminating` namespaces | 25 min |
| 6 | [Promotion and rollback](../learn/delivery/promotion-and-rollback) | Promote immutable tags across `dev` → `staging` → `prod`, `helm rollback`, and database rollback limits | 20 min |

## Hands-on walkthrough & lab track

Follow the [Stage 5 walkthrough](../stage-5) from `Apollo11/stages/stage5`.

<LabCard
  title="Stage 5: Author Chart/Patch, Compare & Deploy via Helm"
  badge="AUTHOR + 174 CHECKS"
  directory="Apollo11"
  command="export KUBE_CONTEXT=kind-apollo11 && bash learner-work/stage5/check.sh && bash stages/stage5/scripts/compare-lab.sh && bash stages/stage5/scripts/apply.sh --env dev --mode helm && bash stages/stage5/scripts/verify.sh --mode helm --env dev"
  environment="kind-apollo11 (Helm v4 / Kustomize / Argo CD)"
  duration="35–45 min"
  verify="check.sh passes, Helm vs Kustomize diff matches, and verify.sh --mode helm --env dev passes."
  walkthroughTo="/docs/stage-5"
  walkthroughLabel="Open Stage 5 walkthrough →"
/>

In the walkthrough you will:
- **Author-Before-Bootstrap:** Edit `Apollo11/learner-work/stage5/` (`chart/` + `kustomize/`) and validate offline with `bash learner-work/stage5/check.sh`.
- **Build & deploy** Apollo Airlines through Helm (`stages/stage5/helm/apollo11/`, 174 checks) and Kustomize (`stages/stage5/overlays/`, 163 checks), plus inspect optional Argo CD `Application` definitions (74 live checks).
- **Inspect, break & recover** using `scripts/compare-lab.sh` (`helm template` vs. `kubectl kustomize`) and `scripts/release-lab.sh` (broken Helm upgrade → `helm rollback` + `helm test`).

## Operate the tools yourself

The walkthrough runs scripts; these guides make you run each tool by hand, with expected output and break/fix drills:

| Guide | What you practise |
|---|---|
| [Operate Helm](../operate/helm.md) | Hand-typed install, inspect, preview and roll out a values change, rollback, Helm 4 server-side apply conflicts, stuck `pending-upgrade`, template errors, authoring a value, installing pinned repo and OCI charts |
| [Operate Kustomize](../operate/kustomize.md) | Render/diff/apply, writing strategic-merge and JSON 6902 patches, components, rollback without orphans, error drills |
| [Operate GitHub Actions CI](../operate/github-actions.md) | Reading `main.yml`, running it in your fork, reading a failed run with `gh`, GHCR publishing, changing the workflow |
| [Operate Argo CD](../operate/argocd.md) | Login and status, delivering a change through Git, rollback with auto-sync on, `Degraded`/`ComparisonError`/AppProject drills, prod sync, authoring an Application, hooks and app-of-apps |

**Start reading:** [Rendering and Helm](../learn/delivery/rendering-and-helm).

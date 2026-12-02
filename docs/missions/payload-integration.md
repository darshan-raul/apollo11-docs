---
title: "Stage 5 — Payload Integration: Change the Airline on Purpose"
sidebar_label: "Mission briefing"
---

# Stage 5 · Payload Integration: delivery

:::info[Module overview]
- **Status:** Runnable local lab (`Apollo11/stages/stage5` — Helm/dev 174/174, Kustomize/dev 163/163, optional Argo CD 74/74, Hosted CI run `40009537140` green)
- **Prerequisites:** [Stage 4 · Flight Control](./flight-control) (probes, QoS, PDBs, StatefulSets, Envoy Gateway)
- **Estimated study time:** 3.5–4.5 hours (5 chapters + Stage 5 walkthrough)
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
          detail: "Helm-generated base + strategic patches for pure-YAML comparison without Go template syntax."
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
| **GitHub Actions + GHCR** | `.github/workflows/main.yml` + `test/ci.sh` (`Helm v4.3.1`, `kubectl v1.37.1`, `Go 1.27.3`, `Trivy v0.75.0`) | Reproducible non-root (`UID 10001` / `101`) matrix builds to `ghcr.io/darshan-raul/apollo11/stage{5,6,7}/<service>` (`sha-<commit>` & `latest`; `v1.0.0` in `values-prod.yaml` not yet tagged) | Hosted CI run `40009537140` green (2026-10-24, 37/37 jobs) + local `test/ci.sh` |
| **Argo CD GitOps (optional Substage 5B)** | `AppProject` (`apollo-airlines`) + 3 environment `Application`s (`apollo11-dev`, `apollo11-staging`, `apollo11-prod`) + shared `platform/platform.yaml` cluster manifest (applied outside the `Application`s) | Pull-based continuous sync, drift detection, and self-healing | `74/74` live checks (+ static `argocd/scripts/validate.sh`) |

## Chapter roadmap

| # | Chapter | Focus | Est. Time |
|---|---|---|---|
| 1 | [Rendering and Helm](../learn/delivery/rendering-and-helm) | Chart layout, `values-*.yaml` layering, `helm template` vs `helm upgrade`, and release Secrets | 35 min |
| 2 | [Kustomize comparison](../learn/delivery/kustomize-comparison) | Patch-driven `overlays/base/` + `overlays/{dev,staging,prod}/` without Go templates, and when to prefer Helm vs Kustomize | 30 min |
| 3 | [CI and image delivery](../learn/delivery/ci-and-image-delivery) | GitHub Actions matrix builds, GHCR publication, immutable `sha-<commit>` tags, and non-root UID contracts | 30 min |
| 4 | [GitOps and ownership](../learn/delivery/gitops-and-ownership) | Pull-based reconciliation with Argo CD, `OutOfSync` vs `Degraded`, and self-healing manual drift | 35 min |
| 5 | [Promotion and rollback](../learn/delivery/promotion-and-rollback) | Environment promotion (`dev` → `staging` → `prod`), `helm rollback`, Git revert, and stateful rollback limits | 30 min |

## Hands-on walkthrough & lab track

Follow the [Stage 5 walkthrough](../stage-5) from `Apollo11/stages/stage5`.

<LabCard
  title="Stage 5: Helm Release, Kustomize Diff & Argo CD Sync"
  badge="OFFLINE + 174 CHECKS"
  directory="Apollo11"
  command="bash learner-work/stage5/check.sh && bash stages/stage5/scripts/compare-lab.sh && bash stages/stage5/scripts/apply.sh --env dev --mode helm"
  environment="kind-apollo11 (Helm v4 / Kustomize / Argo CD)"
  duration="35–45 min"
  verify="check.sh passes, Helm vs Kustomize diff matches, and verify.sh --mode helm passes."
  walkthroughTo="/docs/stage-5"
  walkthroughLabel="Open Stage 5 walkthrough →"
/>

In the walkthrough you will:
- **Author first (optional offline lab):** Practice editing `Apollo11/learner-work/stage5/` (`chart/` + `kustomize/`) and validate offline with `bash learner-work/stage5/check.sh`.
- **Build & deploy** Apollo Airlines through both the Helm chart (`stages/stage5/helm/apollo11/`, 174 checks) and the Kustomize overlays (`stages/stage5/overlays/`, 163 checks), plus inspect the optional Argo CD `AppProject` and `Application` definitions (74 live checks).
- **Inspect & compare** rendered manifests offline with `scripts/compare-lab.sh` (`helm template` vs `kubectl kustomize`), Helm release metadata stored in cluster Secrets, and the CI pipeline (`bash test/ci.sh`).
- **Break & recover** by running `scripts/release-lab.sh` (inducing a broken Helm upgrade → recovering via `helm rollback` + `helm test` smoke check) or inducing Argo CD configuration drift, observing sync/health status, and verifying application endpoints recover.

## Readiness gate: before you move on

<KnowledgeCheck
  title="Stage 5 readiness check"
  questions={[
    {
      question: "If an engineer runs `kubectl scale deployment/booking --replicas=5` on an Argo CD–managed Deployment with selfHeal enabled, what happens?",
      options: [
        "Argo CD commits the change back to Git.",
        "Argo CD detects drift against Git (OutOfSync) and reverts replicas back to the Git-declared count.",
        "Helm blocks Argo CD from touching the Deployment."
      ],
      answer: 1,
      explanation: "With automated selfHeal enabled, Git is the source of truth—manual cluster drift is reconciled back to Git."
    },
    {
      question: "Where does Helm store release revision history inside the cluster?",
      options: [
        "In ConfigMaps inside kube-system.",
        "In release Secrets (sh.helm.release.v1.*) inside the release namespace.",
        "Inside container image annotations."
      ],
      answer: 1,
      explanation: "Helm stores compressed release state as sh.helm.release.v1.* Secrets, which is why huge CRD bundles can hit the 1 MiB Secret limit."
    },
    {
      question: "Why is deploying image tag sha-<commit> safer for promotion than :latest?",
      options: [
        "sha-<commit> pins an immutable build artifact across dev, staging, and prod.",
        ":latest cannot be pulled by containerd.",
        "sha-<commit> skips Trivy vulnerability scanning."
      ],
      answer: 0,
      explanation: ":latest is mutable and ambiguous across environments; immutable commit/digest tags guarantee the exact tested image is promoted."
    }
  ]}
/>

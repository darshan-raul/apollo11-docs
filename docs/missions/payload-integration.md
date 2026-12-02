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

```mermaid
flowchart LR
  GIT["Git Repository<br/>code + manifests"] --> CI["GitHub Actions CI<br/>lint · build · push"]
  CI --> GHCR["GHCR Registry<br/>sha-commit / latest"]
  GIT --> PKG{"Packaging Layer"}
  PKG -->|"templated release"| HELM["Helm Chart<br/>values-dev / staging / prod"]
  PKG -->|"patch overlays"| KUST["Kustomize<br/>overlays/base + env overlays"]
  HELM --> ARGO["Argo CD<br/>AppProject + 3 Applications"]
  KUST -.-> ARGO
  ARGO -->|"reconcile & drift detection"| K8S["Kubernetes Cluster<br/>10 Stage 4 workloads"]
  GHCR -.->|"image pull"| K8S
```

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

In the walkthrough you will:
- **Author first (optional offline lab):** Practice editing `Apollo11/learner-work/stage5/` (`chart/` + `kustomize/`) and validate offline with `bash learner-work/stage5/check.sh`.
- **Build & deploy** Apollo Airlines through both the Helm chart (`stages/stage5/helm/apollo11/`, 174 checks) and the Kustomize overlays (`stages/stage5/overlays/`, 163 checks), plus inspect the optional Argo CD `AppProject` and `Application` definitions (74 live checks).
- **Inspect & compare** rendered manifests offline with `scripts/compare-lab.sh` (`helm template` vs `kubectl kustomize`), Helm release metadata stored in cluster Secrets, and the CI pipeline (`bash test/ci.sh`).
- **Break & recover** by running `scripts/release-lab.sh` (inducing a broken Helm upgrade → recovering via `helm rollback` + `helm test` smoke check) or inducing Argo CD configuration drift, observing sync/health status, and verifying application endpoints recover.

## Readiness gate: before you move on

You are ready for Stage 6 when you can answer these without checking notes:

1. Distinguish **render**, **apply**, **sync**, and **healthy**: what exact evidence proves each one succeeded?
2. Beyond the Kubernetes objects it creates, what release metadata does Helm store inside the cluster—and why can oversized CRD bundles break it?
3. If an engineer manually runs `kubectl scale deployment/booking --replicas=5` on an Argo CD–managed Deployment with self-heal enabled, who wins and why?
4. When you roll back a bad release via `helm rollback` or `git revert`, which Kubernetes state is restored and which database mutations stay behind?
5. Why is referencing an image by `sha-<commit>` or digest safer for environment promotion than deploying `:latest`?

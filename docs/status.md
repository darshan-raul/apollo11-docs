---
title: "Mission Status — Where Apollo Stands"
---

# Mission status

- **Documentation source revision:** `18c887e6c2dde6f86cccc521686c636d0e3c3f34` (`18c887e` alignment).
- Prepare the [pinned workspace](./labs/setup#prepare-the-verified-workspace).
- Source of gap status: [`docs/maintainers/GAPS_TRACKER.md`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/docs/maintainers/GAPS_TRACKER.md).
- This docs revision was checked statically and built; it does not constitute a new cluster run.
- **Evidence boundary:** the latest recorded live runs are from 2026-10-24, on code before the November 21–22 fixes (`9a1dcea`, `23e6513`, `18c887e`). Those changes — Stage 1 `ClusterIP` alignment and `port-forward` flow, Stage 2 `08`/`09` `HTTPRoute`s and `fault-drill.sh`, Stage 3 `pg-backup` CronJob and Redis/seed fixes, Stage 4 `LimitRange`/`ResourceQuota` and `fault-drill.sh`, Stage 5 `release-lab.sh`/`compare-lab.sh`, Stage 6 `SIGNALS.md` and `fault-drill.sh`, `learner-work/` Author-Before-Bootstrap labs, `docs/maintainers/` relocation, and pruned legacy Stage 9–11 scaffolding — have not had a fresh cluster lifecycle yet. Use each verifier's own summary, not the counts below, as the pass mark.

| Area | Recorded evidence and boundary | Do |
|---|---|---|
| Launchpad, Ignition, Stage 1 | Launchpad 74/74, Ignition 14/14, Stage 1 167/167, with break/recover labs and clean residue (2026-10-24) | Follow the walkthroughs |
| Stage 2 | Substages 1 and 2: 46/46 and 48/48 (2026-10-24); substages 3–5: 49, 46 and 61 checks (2026-10-19) | Follow [Stage 2](./stage-2) |
| Stage 3 | 69/69 (2026-10-19). The verifier now has 85 checks on multi-worker `kind-apollo11` (83 on single-node `kind-apollo11-dev`) | Follow [Stage 3](./stage-3) |
| Stage 4 | 149/149 with the identity graceful-shutdown fix (2026-10-24); the verifier now has 165 checks after adding placement/taint, quota, cgroup, zero-drop rollout, and TLS checks | Follow [Stage 4](./stage-4) |
| Stage 5 dev | Helm 174/174; Kustomize 163/163 on the non-root images, clean purges (2026-10-24). The release lab (failed upgrade → rollback → `helm test`) passed 8/8 | Follow [Stage 5](./stage-5) |
| Stage 5 Argo CD | 74/74 against GitHub `main` and the published GHCR images, with real self-heal (2026-10-24) | Follow [Stage 5, Step 6](./stage-5#step-6-argo-cd-git-applies-the-change) |
| Stage 6 dev | Helm 212/212; Kustomize 201/201; trace/Loki correlation and observability lab (2026-10-24). Ordered signal path (G27), substages 1–6 with each break and recovery, ran live 2026-10-24: 34/35, the one failure a first-trace exporter warm-up race | Follow [Stage 6](./stage-6); rerun `trace-test.sh` once if the first trace misses a service |
| Stage 7 dev | Helm 227/227; Kustomize 216/216; trace, observability and scaling labs (2026-10-24) | Follow [Stage 7](./stage-7) |
| Stage 7 capacity | Normal 70% CPU policy scaled 1→2→3; zero failed requests, but dropped iterations failed the k6 threshold (2026-10-22) | Treat as a measured boundary, not a fully passing benchmark |
| Stage 6/7 Argo CD; Helm/staging | Argo CD did not converge on a 6-core / 16 GB host (84/88, 83/88); Stage 7 Argo teardown can strand the `argocd` namespace on pending finalizers (tracker G36, G37). Helm/staging with live VPA dates from 2026-08-25 | Do not extend dev pass counts to these paths; give Argo CD a larger host, and check `kubectl get ns argocd` after teardown |
| Hosted CI and GHCR | First green hosted run on 2026-10-24: validation, 18 Trivy-gated builds and 18 publishes. CI pins Helm v4.3.1, kubectl v1.37.1, Trivy v0.75.0. Images are public as `ghcr.io/darshan-raul/apollo11/stageN/<service>:sha-<commit>` and `:latest`. No `v1.0.0` release tag exists yet | Use the locally built images for the walkthroughs. Production values that pin `v1.0.0` will not pull until a release is tagged |
| Stage 8 | Planned clean security rebuild. Standalone mechanism labs on throwaway kind clusters: `docs/operate/` (Unverified; not Apollo implementations) | Read [Stage 8](./stage-8); no inherited trust |
| Stage 9 / EKS | Planned capstone; EKS remains a prototype without a real-account lifecycle (`terraform validate` fails: [defect 6](./eks)). Standalone mechanism labs on throwaway kind clusters: `docs/operate/` (Unverified; not Apollo implementations) | Study [the boundary](./eks) |
| Stage 10 | CloudNativePG and Falco have live evidence and teardown; other missions planned | Follow [the optional catalog](./stage-10) |
| Stage 11 | Planned specializations | Read [Stage 11](./stage-11) |
| Operator handbooks (`docs/operate/`, all stages) | Written against the pinned code (2026-12 operator-competency review); **not yet run live** (Unverified). Includes the Launchpad Docker/Compose runbook and the `learner-work/launchpad` lab, not yet run on a live Engine | See [Operator handbooks](./start/how-to-use-this-course#operator-handbooks-docsoperate); treat expected outputs as unverified |
| Files the docs expected but `Apollo11` does not have | Checked on 2026-12-11: `learner-work/launchpad/` and `stages/stage7/k6/routes.js` exist neither at the pin (`18c887e`) nor on `main` (`6cf135f`). The Stage 1 hidden-fault practice no longer depends on a repo script: [Debug broken workloads](./operate/debugging-workloads.md) has you create a fault deck from the page | For the Launchpad lab and the Stage 7 k6 routes, wait for those files to land in `Apollo11` |

The [October 24 evidence](https://github.com/darshan-raul/Apollo11/tree/18c887e6c2dde6f86cccc521686c636d0e3c3f34/docs/maintainers/verification-runs)
(`g1b`–`g1f`, `g15`, `g17`, `g21`, `g22`, `g27`, `g2a`, including [`fix-2026-10-22`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/docs/maintainers/verification-runs/fix-2026-10-22/README.md)) records successful
reruns alongside failed attempts and their fixes. The G1 lifecycle gap remains
in progress; old counts alone do not close it. Conceptual chapters stand alone,
and runnable commands require the matching snapshot.

## Tools by stage and lifecycle status

| Stage | Mission / Area | Primary Tools Introduced & Taught | Runnable Today? |
|---|---|---|---|
| **Launchpad** | Containers & Local Compose | Docker, Docker Compose, PostgreSQL | ✅ Runnable |
| **Ignition** | First Cluster | kind, kubectl | ✅ Runnable |
| **Stage 1** | Liftoff (Workloads & Configuration) | kubectl, k9s, Headlamp | ✅ Runnable |
| **Stage 2** | Guidance (Networking & Edge) | Envoy Gateway (Gateway API), MetalLB, Traefik (Ingress & TLS), CoreDNS | ✅ Runnable |
| **Stage 3** | Mission Data (Stateful & Storage) | PostgreSQL StatefulSets, Redis, local-path provisioner | ✅ Runnable |
| **Stage 4** | Flight Control (Reliability & Probes) | Liveness/Readiness/Startup Probes, Requests & Limits, PriorityClasses, PodDisruptionBudgets | ✅ Runnable |
| **Stage 5** | Payload Integration (Packaging & GitOps) | Helm, Kustomize, Argo CD, GitHub Actions | ✅ Runnable (dev/local) |
| **Stage 6** | Mission Operations (Observability) | Prometheus, OpenTelemetry SDK & Collector, Grafana, Grafana Tempo, Grafana Alloy, Grafana Loki, Alertmanager | ✅ Runnable (dev) |
| **Stage 7** | Orbital Maneuvering (Scaling & Caching) | Horizontal Pod Autoscaler (HPA), Vertical Pod Autoscaler (VPA), Redis (Cache-aside), k6 | ✅ Runnable (dev) |
| **Stage 8** | Command Module (Security Hardening) | HashiCorp Vault, External Secrets Operator (ESO), Reloader, Kyverno, Cosign / Sigstore, Trivy, Calico | ⏳ *Planned* |
| **Stage 9** | Lunar Orbit (Cloud Lifecycle & Capstone) | Terraform, Amazon EKS, ECR, EBS CSI driver, EKS Pod Identity, AWS Load Balancer Controller, cert-manager, Cluster Autoscaler, Velero | ⏳ *Planned* |
| **Stage 10** | Mission Extensions (Optional Operations Missions) | CloudNativePG, Falco, Linkerd, Argo Rollouts, ephemeral containers, Kubeshark, Chaos Mesh, advanced disaster recovery | 🔬 *Selective Labs* (CloudNativePG & Falco have live evidence; the rest are planned) |
| **Stage 11** | Towards Mars (Optional Specializations) | CRD and operator authoring, KEDA, k3s, Backstage, Kubecost, Cluster API | ⏳ *Planned* |

## Known issues found by the 2026-12 operator-competency review

Tracked in `docs/maintainers/GAPS_TRACKER.md` (Apollo11 `main`). Stage 5:

- `stages/stage5/argocd/DEMO.md` §6.2 promotes by editing `values-dev.yaml` `image.tag`, which the Application's `image.tag` parameter overrides (no effect). §6.3 runs `argocd app rollback apollo11-dev`, which Argo CD refuses while auto-sync is on.
- `stages/stage5/helm/apollo11/values.yaml` defines `imagePullSecrets: []`, but no template consumes it, so private GHCR images cannot be pulled through the chart.
- `stages/stage5/argocd/applications/dev.yaml:87` comment says `PruneLast=true # prune BEFORE create`; it prunes last (the Stage 7 copy is correct).
- `stages/stage5/overlays/base/apps/*.yaml` and `overlays/base/ui/*` are not referenced by `overlays/base/kustomization.yaml` (dead files; editing them has no effect).
- `apollo11-prod` pins `image.tag=v1.0.0`, which is unpublished, so a prod sync ends `Degraded` until a `v1.0.0` Git tag is pushed (tracker G15).

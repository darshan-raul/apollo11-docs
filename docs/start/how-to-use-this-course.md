---
title: "How to Use This Course"
sidebar_label: "How This Course Works"
description: "How stages, chapters, Author-Before-Bootstrap labs, fault drills, and walkthroughs fit together, and what stage maturity labels mean."
---

# How to use this course

**You will be able to:** follow a stage from its briefing to its walkthrough, complete Author-Before-Bootstrap exercises and fault drills, and prove completion with observable system behavior.

## The idea

- Apollo Airlines is deployed again at every stage, each time on a more capable platform.
- Each stage exists because the previous one hit a limit you can observe: data lost on Pod replacement, five NodePorts, or no way to tell why a booking request is slow.
- Every stage answers the same three questions:
  1. **What failed or hit a boundary in the last stage?**
  2. **What do we change, and which Kubernetes or container mechanism enforces it?**
  3. **What does the new mechanism actually solve—and what does it still not solve?**

## Each stage has three parts

| Part | What it does | Time |
|---|---|---|
| **Mission briefing** | The operational problem this stage solves and the chapters to read | 2 min |
| **Chapters** | One mechanism each, taught from the engineering problem upwards: mechanism, negative boundaries, real `Apollo11` YAML/Dockerfile, CLI inspection & failure drill, misconceptions | 10–20 min each |
| **Stage walkthrough & labs** | Author starter manifests in `learner-work/` (where present), deploy from `stages/<stage>/`, run failure drills, and verify end-to-end behavior | 30–60 min |

## Author before bootstrap (`learner-work/`) and stage scripts

Before bootstrapping a stage's full fleet with `apply.sh`, six stages (`stage1`, `stage3`, `stage4`, `stage5`, `stage6`, `stage7`) provide **Author-Before-Bootstrap** labs in `Apollo11/learner-work/`:

- Each `learner-work/stageN/` directory contains `README.md`, `starter/`, a git-ignored `work/` directory where you edit manifests, `solution/`, and `check.sh`.
- Run `bash learner-work/stageN/check.sh` to validate your `work/` manifests offline (or `bash learner-work/stageN/check.sh --solution` to verify the reference solution).
- Stage 2 has no `learner-work/stage2/` directory; instead it focuses on progressive edge-routing (`apply.sh --substage 1..5`) and blind troubleshooting via `stages/stage2/scripts/fault-drill.sh`.
- Stages 2, 4, and 6 include `scripts/fault-drill.sh` (`--list`, `--inject`, `--inject-id`, `--verify`, `--restore`) for spoiler-free failure injection. Stage 5 adds `compare-lab.sh` and `release-lab.sh`; Stage 7 adds `scaling-lab.sh`.
- Record troubleshooting observations using `learner-work/EVIDENCE_TEMPLATE.md` (copied to `learner-work/stageN/work/<drill>.md`).
- Every runnable stage includes `scripts/verify.sh` as the automated pass/fail contract. Treat `verify.sh` as a baseline check—not a replacement for the manual Inspect → Break → Recover drills.

## How a walkthrough reads

- **Where we left off:** the limits carried over from the last stage.
- **What changes in this stage:** a before/after comparison, row by row.
- **What's in the folder:** the manifests, Helm charts, overlays, and scripts in `stages/<stage>/`.
- **Walkthrough:** numbered steps with exact commands, real `Apollo11` YAML or code excerpts, *What happens*, *Why this way*, and *Compared with the previous stage*.
- **When something looks wrong:** symptom → likely cause → first diagnostic command.
- **What this stage does not solve yet:** the limits that motivate the next stage.

## Operator handbooks (`docs/operate/`)

- Each tool the course teaches also has a task-based **operator handbook**: practise the day-2 jobs (inspect, change, break, recover, clean up) on Apollo's own stack, or on a throwaway kind cluster for tools that Stages 8–9 only plan.
- They are linked from each stage's sidebar section (the "Operate: …" categories) and from the [command reference](../command-reference) and [troubleshooting page](../troubleshooting).
- **All are currently marked Unverified:** written against the pinned code, not yet run end to end on a live cluster. Stage 8–9 handbooks are standalone mechanism labs, not Apollo implementations.

| Stage | Handbooks |
|---|---|
| Launchpad | [Docker and Docker Compose](../operate/docker-and-compose.md) |
| Ignition | [kind clusters](../operate/kind-operations.md) |
| Stage 1 | [Workloads with kubectl](../operate/kubectl-from-blank.md), [Debug broken workloads](../operate/debugging-workloads.md), [k9s and Headlamp](../operate/k9s-and-headlamp.md) |
| Stage 2 | [Ingress, Gateway routes and TLS](../operate/ingress-and-gateway.md), [MetalLB, CoreDNS and Services](../operate/load-balancer-dns-and-services.md) |
| Stage 3 | [PostgreSQL, Redis and PVCs](../operate/postgres-and-pvcs.md) |
| Stage 4 | [Drains, disruptions and probe failures](../operate/drains-and-disruptions.md) |
| Stage 5 | [Helm](../operate/helm.md), [Kustomize](../operate/kustomize.md), [GitHub Actions CI](../operate/github-actions.md), [Argo CD](../operate/argocd.md) |
| Stage 6 | [Prometheus](../operate/prometheus.md), [Alerting](../operate/alerting.md), [Grafana](../operate/grafana.md), [OTel Collector, Loki and Tempo](../operate/otel-loki-tempo.md) |
| Stage 7 | [HPA and VPA](../operate/hpa-and-vpa.md), [k6 load tests](../operate/k6.md) |
| Stage 8 (standalone labs) | [RBAC, PSA and kubectl debug](../operate/rbac-and-psa.md), [NetworkPolicy with Calico](../operate/network-policy-calico.md), [Vault, ESO and Reloader](../operate/secrets-vault-eso.md), [Kyverno, Cosign and Trivy](../operate/kyverno-and-cosign.md) |
| Stage 9 (standalone labs) | [Terraform on a local cluster](../operate/terraform-local.md), [Velero backup and restore](../operate/velero-backup-restore.md), [EKS basics (cost-guarded)](../operate/eks-basics.md) |

## Routes

| Route | Do | Outcome |
|---|---|---|
| **Hands-on (recommended)** | Briefing → chapters → `learner-work/` exercise → stage walkthrough & drills | You have authored manifests, inspected live kernel/cluster state, broken things, and proved recovery |
| Reading only | Briefing → chapters → read the walkthrough | You understand the mechanisms, YAML contracts, and trade-offs |
| Reference | Command reference, troubleshooting, glossary | Quick lookups during drills |
| Operator practice | [Operator handbooks](#operator-handbooks-docsoperate) for the tools of the stage you finished | Day-2 tasks with break/recover drills (Unverified) |

## Stage maturity at a glance

- **Launchpad → Stage 7:** Runnable local labs (Docker Compose and `kind`), verified end to end.
- **Stage 10 (Mission Extensions):** Two runnable optional missions (`stages/stage10/missions/cloudnativepg/` and `falco/`); the remaining catalog is **Planned**.
- **Stages 8, 9, and 11:** **Planned** (README-only placeholders in `Apollo11`; any YAML shown in conceptual chapters for these stages is clearly marked illustrative/target).
- **`stages/eks/`:** **Prototype / Research input only** (do not run as a validated learner lifecycle).

## A stage is done when you can

- Author or inspect the stage's manifests (and pass `learner-work/stageN/check.sh` where present), bring up the stage with `apply.sh`, and pass `scripts/verify.sh`.
- Prove a real passenger request or failure/recovery loop works end to end—not just `kubectl get` showing `Running`.
- State, for each new Kubernetes object, **what it controls** and **what it does NOT do**.
- Answer the chapter checks and walkthrough review questions without looking.

## Reading the cluster: the evidence ladder

When something diverges from expected behavior, follow the five-rung ladder from `learner-work/EVIDENCE_TEMPLATE.md` in order:

| Rung | Command | Answers |
|---|---|---|
| 1 Snapshot (`Status`) | `kubectl get <obj> -o wide` | What exists, on which node, with which IP and readiness state? |
| 2 `Events` | `kubectl get events --sort-by=.lastTimestamp` | What did `kube-scheduler`, `kubelet`, or controllers try? |
| 3 `Detail / Conditions` | `kubectl describe <obj>` | Which condition, selector, mount, or probe stopped progressing? |
| 4 `Logs` | `kubectl logs <pod> [--previous]` | What did the application process print before or during failure? |
| 5 `Behavior` | `curl` / `port-forward` | Does an actual HTTP request succeed or fail with the expected status? |

## When a command fails

- `NotFound` → wrong stage, namespace, or kubeconfig context. Don't create ad-hoc objects to silence it.
- `connection refused` → wrong address/port from the caller's network position, or the listener is not bound yet.
- `Pending` or a timeout → read `Events` and `describe` first. Re-running `apply` does not fix scheduling or image pulls.
- Check the walkthrough's troubleshooting table, [Setup](../labs/setup), and the [troubleshooting page](../troubleshooting) when stuck.

Next: [Terminal, Git and YAML](./terminal-git-and-yaml).

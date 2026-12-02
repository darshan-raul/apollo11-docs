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

## Routes

| Route | Do | Outcome |
|---|---|---|
| **Hands-on (recommended)** | Briefing → chapters → `learner-work/` exercise → stage walkthrough & drills | You have authored manifests, inspected live kernel/cluster state, broken things, and proved recovery |
| Reading only | Briefing → chapters → read the walkthrough | You understand the mechanisms, YAML contracts, and trade-offs |
| Reference | Command reference, troubleshooting, glossary | Quick lookups during drills |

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

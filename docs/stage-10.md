---
title: "Stage 10 — Optional Operations Missions"
description: "Two verified standalone missions and the remaining planned operations catalog."
sidebar_label: "Stage 10: Optional Missions"
---

# Stage 10: Optional operations missions

:::info[Status: selective labs — two runnable missions; remaining catalog planned]
CloudNativePG and Falco have recorded live verification and teardown evidence.
Legacy Stage 10 `code/` and `k8s/` trees were **removed** in `Apollo11` commit `18c887e`; `stages/stage10/` holds only `README.md` and `missions/{cloudnativepg,falco}`.
:::

## Runnable standalone missions

| Mission | Prerequisites, mechanism & observable outcome | Guide |
|---|---|---|
| CloudNativePG | Stage 3 persistence and Stage 4 disruption; `cnpg` operator reconciles two `PostgreSQL 17.5` instances with async WAL streaming, primary deletion elects a new `status.currentPrimary`, row survives, and logical restore into a separate database succeeds | [Build, inspect, fail over, restore and teardown](./labs/cloudnativepg) |
| Falco | Linux host kernel with `modern_ebpf`; Falco DaemonSet reads syscall tracepoints via ring buffers, logs a JSON `Notice` event on marker writes without blocking `write()`, proves a rule blind spot, and cleans up | [Build, inspect, detect and teardown](./labs/falco) |

Both live missions isolate state completely from Stages 1–7: each creates its own disposable `kind` cluster (`apollo11-cloudnativepg` or `apollo11-falco`) and stores a private `$PWD/.kubeconfig` in the mission directory. Run them separately on constrained hosts. CloudNativePG is a small evidence database, not a migration of Apollo Booking; logical restore is not PITR or proof of zero data loss. Falco detects a successful write and does not block it; its standalone success does not complete Stage 8.

**You will be able to:** distinguish verified standalone missions from the planned catalog, and verify `stages/stage10/` on disk.

## Where we left off

- The runnable local path ends at Stage 7: built, observable and scaled. Security and cloud operations remain planned in Stages 8–9.
- What remains are **specialist operations skills**: canary releases, a service mesh, chaos testing, live debugging.
- Each of those is optional, and none depends on another. So Stage 10 is a catalog of missions, not one more required deployment.

## Planned catalog

| Mission | Teaches | Placement boundary |
|---|---|---|
| Linkerd | Service mesh, mutual TLS | Optional mission (not required in Stage 2/8) |
| Argo Rollouts | Progressive delivery | Extends Stage 5 deployment/GitOps concepts |
| Ephemeral-container debugging | Deep-dive live `kubectl debug` workflows | The basics (including `--profile=restricted` with `--custom`) are in the standalone [RBAC, PSA and kubectl debug lab](./operate/rbac-and-psa); deepened here as an optional mission |
| Kubeshark | Traffic inspection | Optional diagnostic mission |
| Chaos Mesh | Controlled failure experiments | Extends Stage 4/7 disruption drills |
| Advanced DR | Builds on Stage 9's Velero backups | **Required Velero basics live in Stage 9**; advanced DR stays here |

- The six catalog entries above have no verified mission lifecycle yet.
- Lifecycle hooks already belong to **Stage 4**, the baseline DevSecOps pipeline belongs to **Stage 8**, and required Velero backup/restore belongs to **Stage 9**. Don't re-label them as Stage 10.

## What makes a mission runnable

- Declares prerequisites; starts from a trusted Apollo snapshot.
- Introduces **one** mechanism and makes it observable.
- Has a safe failure-and-recovery demonstration.
- Returns the cluster to baseline.

## Check the implementation boundary

Run these read-only commands from the `Apollo11` repo root:

```bash
ls -la stages/stage10 stages/stage10/missions
cat stages/stage10/README.md
```

Expected directory output excerpt:

```text
stages/stage10:
... missions
... README.md

stages/stage10/missions:
... cloudnativepg
... falco
```

Read `stages/stage10/README.md` and the individual mission README before installing. October 22 evidence records CloudNativePG failover in 7 seconds, retained data and a matching logical restore, plus Falco detection and cluster teardown. Falco chart downloads timed out three times before the successful attempt; an install error is not detection evidence.

Source: [recorded mission results](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/docs/maintainers/verification-runs/fix-2026-10-22/README.md#stage-10-missions).

## You should now be able to explain

- Explain why each optional mission needs its own prerequisites and cleanup.
- Say why finishing one must not require installing all.

Next: [Stage 11](./stage-11).

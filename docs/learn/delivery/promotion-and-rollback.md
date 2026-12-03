---
title: "Promotion and rollback"
description: "Promote immutable image tags from dev to staging to prod via Git, contrast helm rollback with Git revert, and understand stateful rollback limits."
---

# Promotion and rollback

*Stage 5 · Payload Integration*

:::info[What you will build and learn]
- Promote the **exact same built image** across `dev` → `staging` → `prod` by changing only environment values in Git.
- Contrast **`helm rollback`** (cluster-side) with **`git revert`** (GitOps source of truth).
- Know what **no** Kubernetes or Helm rollback can undo (PostgreSQL schema/data writes).
:::

## Promotion in Apollo

Promotion means **building an image once** in CI, verifying it in `dev` and `staging`, and then updating `values-prod.yaml` (or the Kustomize `prod` overlay) in Git to reference that exact tested `sha-<commit>` tag. You never rebuild a separate binary "for production"—only the environment's replica counts, PDBs, and image tag pointer change across `values-{dev,staging,prod}.yaml`.

## Emergency rollback: Helm vs. GitOps

| Situation | Command | Watch out for |
|---|---|---|
| **Plain Helm workflow** (`apply.sh --mode helm`) | `helm rollback apollo11 <rev> -n apollo-airlines-apps --wait` | Leaves your local `values-*.yaml` in Git out of sync until you fix Git too |
| **GitOps workflow** (Argo CD `selfHeal`) | `git revert <bad-commit>` and push to Git | Running `helm rollback` directly under Argo CD causes **`OutOfSync`**—and `selfHeal` immediately re-applies the broken Git commit! |

## What rollback does NOT undo

`helm rollback` and `git revert` restore **Kubernetes manifests** (image tags, replicas, env vars). They **never**:
- Revert `INSERT`/`UPDATE`/`DELETE` rows already committed in `booking-db`
- Undo destructive `DROP TABLE` / `ALTER TABLE` schema migrations
- Roll back secrets rotated externally or side effects sent outside the cluster

Always design database changes to be backward-compatible (expand-and-contract migrations) so rolling back an app container never crashes against a newer database schema.

*(Practice breaking a live Helm release and recovering with `helm rollback` + `helm test` via `bash stages/stage5/scripts/release-lab.sh` in Step 4 of the [Stage 5 walkthrough](../../stage-5).)*

## Check your understanding

<KnowledgeCheck
  title="Check your understanding: promotion and rollback"
  questions={[
    {
      question: "An Argo CD-managed Deployment with selfHeal enabled ships a bad image from Git. If you run `helm rollback` directly on the cluster instead of `git revert`, what happens?",
      options: [
        "Argo CD updates Git automatically to match the rollback.",
        "Argo CD detects OutOfSync drift against Git and re-applies the broken commit.",
        "Helm locks Argo CD out."
      ],
      answer: 1,
      explanation: "Under GitOps, Git is the source of truth—emergency rollbacks must revert the Git commit so Argo CD reconciles to the known-good state."
    },
    {
      question: "A bad app release wrote corrupted rows to booking-db before you rolled back the Helm chart to revision 1. Did helm rollback fix the database?",
      options: [
        "Yes—Helm snapshots PostgreSQL PVCs on every upgrade.",
        "No—helm rollback only restores Kubernetes resource definitions, never SQL rows or schema changes.",
        "Only if --wait was passed."
      ],
      answer: 1,
      explanation: "Manifest rollback does not roll back database state; database recovery requires forward-compatible migrations and backups."
    },
    {
      question: "When promoting a verified release from staging to prod, should CI recompile a brand-new binary for prod?",
      options: [
        "Yes—every environment needs its own compiled binary.",
        "No—promote the exact same immutable image tag/digest tested in staging and update only environment config (replicas, PDBs) in prod values.",
        "Only for Python services."
      ],
      answer: 1,
      explanation: "Build once, promote across environments: rebuilding introduces compiler or dependency drift between staging and prod."
    }
  ]}
/>

Now run the full [Stage 5 walkthrough](../../stage-5) (`compare-lab.sh`, `release-lab.sh`, and optional Argo CD drift drill), then add full metrics, logs, and traces in [Stage 6 · Mission Operations](../../missions/mission-operations).

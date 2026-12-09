---
title: "Promotion and rollback"
description: "Promote convention-pinned sha-<commit> tags and cryptographically immutable @sha256 digests from dev -> staging -> prod via Git PRs, pick the right rollback mechanism (rollout undo vs helm rollback vs git revert), and understand DB limits."
---

# Promotion and rollback

*Stage 5 · Payload Integration*

:::info[What you will build and learn]
- Implement **build once, promote through Git** across `dev` → `staging` → `prod` using convention-pinned `sha-<commit>` / `v1.0.0` tags or cryptographically immutable `@sha256:...` digests.
- Contrast the three Kubernetes rollback tools (`kubectl rollout undo`, `helm rollback`, `git revert`) so they never fight each other.
- Know what **zero** Kubernetes rollback can undo (`booking-db` rows and schema changes) and how expand-and-contract migrations protect you.
:::

## Promotion in Apollo

Promotion means **building and Trivy-scanning a container image once**, proving it in `dev` and `staging`, and then opening a small Git pull request that changes only the **image pointer** for the next environment. Where that pointer lives depends on the delivery path:

| Delivery path | File that holds prod's image tag | Why |
|---|---|---|
| Plain Helm (`apply.sh --mode helm --env prod`) | `stages/stage5/helm/apollo11/values-prod.yaml` (`image.tag`), or `apply.sh --tag` | Helm reads the values file directly |
| Kustomize (`apply.sh --mode kustomize --env prod`) | `stages/stage5/overlays/prod/kustomization.yaml` (`images[].newTag`) | The `images:` transformer rewrites every matching image |
| **Argo CD** (`apollo11-prod`) | `stages/stage5/argocd/applications/prod.yaml` (`helm.parameters` → `image.tag`) | Argo CD gives Helm parameters precedence over `valueFiles`, so the `image.tag: v1.0.0` parameter overrides whatever `values-prod.yaml` says |

The Argo CD promotion diff therefore looks like this:

```diff
# Promoting a tested GHCR sha-<commit> tag to prod under Argo CD (never rebuilding a separate binary)
 # stages/stage5/argocd/applications/prod.yaml
       parameters:
         - name: image.repository
           value: ghcr.io/darshan-raul/apollo11/stage5
         - name: image.tag
-          value: v1.0.0
+          value: sha-18c887e   # exact tag already verified in dev & staging
```

Environment knobs such as replicas and PDBs stay in `values-prod.yaml`, separate from the artifact. `scripts/bootstrap.sh` applies the Application objects with `kubectl`; Argo CD does not watch them in Git. After the PR merges, re-run `bootstrap.sh` (with the same `--repo-url`/`--revision` flags you bootstrapped with) so the live `apollo11-prod` picks up the new parameter.

Tags such as `sha-<commit>` and `v1.0.0` are **convention-pinned**—CI never re-pushes them, though all OCI tags remain mutable registry pointers by protocol. When strict **cryptographic immutability** is required (guaranteeing identical manifest bytes even if someone overwrote a tag), pin an `@sha256:...` digest directly in the manifest or Kustomize `images:` block:

```yaml
# Pinning by registry digest guarantees identical image bytes across every pull
images:
  - name: apollo11/booking
    newName: ghcr.io/darshan-raul/apollo11/stage5/booking
    digest: sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
```

*(Reminder for Argo CD fork workflows: Argo CD only sees commits **pushed to your remote branch** matching `targetRevision`. Unpushed edits on your laptop never reach the cluster; see Step 6 of the [Stage 5 walkthrough](../../stage-5#step-6-argo-cd-git-applies-the-change).)*

Because `apollo11-prod` uses manual sync, after merging the promotion PR and re-running `bootstrap.sh` you review the diff and approve the rollout with the `argocd` CLI. The tag must already exist in GHCR. The default `v1.0.0` has not been published, so syncing prod unchanged ends `Degraded` with `ImagePullBackOff`:

```bash
argocd app diff apollo11-prod --grpc-web        # Verify only the promoted image tag/digest changed
argocd app sync apollo11-prod --grpc-web        # Apply the approved promotion to prod
argocd app wait apollo11-prod --health --sync --grpc-web
```

## Choosing the right rollback mechanism

Using the wrong undo command under the wrong tool creates instant confusion. For example, `helm rollback` does nothing useful under Argo CD: Argo applies rendered YAML itself, so there is no Helm release (`Error: release: not found`). A `kubectl rollout undo` on a `selfHeal: true` app is reverted to Git within seconds.

| Active deployment tool | Command to roll back | Scope restored | Watch out for |
|---|---|---|---|
| **Raw `kubectl` (Stage 1–4)** | `kubectl rollout undo deploy/booking -n apollo-airlines-apps` | **One Deployment only** (`booking`) | Leaves other Deployments, ConfigMaps, and HTTPRoutes untouched |
| **Plain Helm (`apply.sh --mode helm`)** | `helm rollback apollo11 1 -n apollo-airlines-apps --wait` | **Entire release** as new revision `N+1` | Your local `values-*.yaml` in Git still holds the bad tag until you fix Git too |
| **GitOps / Kustomize (`Argo CD` or `apply -k`)** | `git revert <bad-commit>` and push (then sync), or `argocd app rollback apollo11-prod <id>` | **Entire app + Git source of truth** | Never `kubectl edit` or `helm rollback` around Argo CD—`selfHeal` treats manual fixes as drift; on `auto-sync` apps (`dev`/`staging`), `argocd app rollback` is refused (`rollback cannot be initiated when auto-sync is enabled`): revert Git, or pause automation first |

For manual-sync production (`apollo11-prod`), inspect sync revisions and roll back via Argo CD CLI (then open a `git revert` PR so Git matches):

```bash
argocd app history apollo11-prod --grpc-web
argocd app rollback apollo11-prod 0 --grpc-web
```

Notice also how Helm numbers history: rolling back from revision `2` to revision `1` does **not** erase revision `2`—it appends revision `3` (`Rollback to 1`) so your audit trail stays intact.

## What rollback does NOT undo

Kubernetes, Helm, and Argo CD only restore **API object specs** (image tags, replicas, env vars). They **never**:
- Delete rows written into `booking-db` by a buggy release
- Reverse a destructive `DROP COLUMN` or `ALTER TABLE` schema migration
- Cancel emails/notifications or external payments already dispatched

**Rule for database changes (expand-and-contract):** Always split breaking schema changes across two releases:
1. Release 1 adds new columns/tables in a backward-compatible way while both old and new code still work.
2. Release 2 drops deprecated columns only **after** you are confident no rollback will ever return to Release 1's image.

[Operate Argo CD](../../operate/argocd.md) (Tasks 3–4) runs a Git change, the values-file trap, `git revert` and history rollback with automation paused. [Operate Helm](../../operate/helm.md) (Tasks 4–5) covers Helm rollback and a stuck `pending-upgrade`.

*(Run the live bad-upgrade → `helm rollback` → `helm test` sequence via `bash stages/stage5/scripts/release-lab.sh` in Step 4 of the [Stage 5 walkthrough](../../stage-5).)*

## Check your understanding

<KnowledgeCheck
  title="Check your understanding: promotion and rollback"
  questions={[
    {
      question: "An Argo CD-managed Deployment with selfHeal enabled deploys a bad image from Git. If you try fixing it directly on the cluster instead of running `git revert`, what happens?",
      options: [
        "Argo CD commits your cluster fix back into Git.",
        "Argo CD detects OutOfSync drift against Git and re-applies the broken commit.",
        "Helm prevents Argo CD from reconciling."
      ],
      answer: 1,
      explanation: "Under GitOps, Git is the single source of truth—emergency rollbacks must revert the Git commit."
    },
    {
      question: "You roll back Helm release apollo11 from revision 2 to revision 1. What revision number does `helm history apollo11` add, and why?",
      options: [
        "It deletes revision 2 and resets to 1.",
        "It creates revision 3 copying revision 1's manifests, preserving full audit history.",
        "It stays at revision 2."
      ],
      answer: 1,
      explanation: "Helm history is append-only: rollbacks create a new revision whose content matches the earlier good revision."
    },
    {
      question: "A buggy release ran `DROP COLUMN seat_class` on booking-db before you ran `helm rollback` to the previous working Deployment image. Does the app recover immediately?",
      options: [
        "Yes—Helm snapshots PostgreSQL PVCs before every upgrade.",
        "No—helm rollback restores Pod specs only, leaving the dropped database column broken for the older code.",
        "Only if --rollback-on-failure was passed."
      ],
      answer: 1,
      explanation: "Use expand-and-contract migrations so an older app version can still run safely against the current DB schema."
    }
  ]}
/>

Now complete the hands-on [Stage 5 walkthrough](../../stage-5) (`compare-lab.sh`, `release-lab.sh`, and optional Argo CD drift drill), then add metrics, logs, and distributed traces in [Stage 6 · Mission Operations](../../missions/mission-operations).

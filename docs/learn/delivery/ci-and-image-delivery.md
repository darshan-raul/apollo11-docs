---
title: "CI and image delivery"
description: "See how Apollo's CI pipeline lints charts, scans images with Trivy, enforces numeric non-root UIDs, and pushes immutable sha-<commit> tags to GHCR."
---

# CI and image delivery

*Stage 5 · Payload Integration*

:::info[What you will build and learn]
- Trace what Apollo's CI pipeline (`.github/workflows/main.yml` and local `test/ci.sh`) validates before publishing images.
- Understand why **immutable tags (`sha-<commit>` or digests)** beat `:latest` when promoting builds across environments.
- Know why Stages 5–7 Dockerfiles switch from `USER apollo` to **numeric `USER 10001:10001`** (`101:101` for `frontend`).
:::

In Stages 1–4, `apply.sh` built images on your laptop and copied them straight into `kind` (`image: apollo11/booking:latest` with `imagePullPolicy: IfNotPresent`). That doesn't scale across teams or production clusters—and `:latest` tells you nothing about *which* Git commit is actually running on a worker node.

## What Apollo's CI pipeline checks before pushing (`test/ci.sh` & GitHub Actions)

Run the local CI checks from `Apollo11/`:

```bash
bash test/ci.sh
```

Apollo's CI workflow (`.github/workflows/main.yml`) runs three gates before an image reaches GitHub Container Registry (`ghcr.io/darshan-raul/apollo11/...`):
1. **Static validation:** `helm lint`, `helm template`, `kubectl kustomize`, and shellcheck/YAML checks.
2. **Vulnerability scanning:** **Trivy** scans built images for critical/high OS and dependency CVEs.
3. **Immutable tagging + numeric non-root UIDs:** CI pushes `sha-<commit>` tags to GHCR (with `USER 10001:10001` for Go/Python backends and `USER 101:101` for NGINX `frontend`).

**Why numeric `USER 10001:10001` matters:** Kubernetes `runAsNonRoot: true` checks the numeric UID in the image metadata *before* starting the container, and rejects named users like `USER apollo` unless `/etc/passwd` lookup or an explicit `runAsUser` is set.

**Why `:latest` breaks promotions:** If `staging` and `prod` both pull `:latest`, two nodes can run different builds under the same tag name, and rolling back to `:latest` is meaningless. Pinning `sha-<commit>` (or `@sha256:...`) guarantees the exact artifact verified in `staging` is what runs in `prod`.

*(Note: when running `values-prod.yaml` locally against GHCR, verify which image tag exists in the registry or override `--set image.tag=sha-<commit>` / local `kind` images.)*

## Check your understanding

<KnowledgeCheck
  title="Check your understanding: CI and image delivery"
  questions={[
    {
      question: "Why should staging and prod manifests reference sha-<commit> (or @sha256:...) instead of :latest?",
      options: [
        "containerd cannot pull :latest from GHCR.",
        ":latest is mutable and ambiguous; immutable commit tags guarantee the exact tested image is promoted and make rollbacks deterministic.",
        "sha-<commit> bypasses Trivy scans."
      ],
      answer: 1,
      explanation: "Immutable tags ensure every node pulls the exact build artifact tested in CI."
    },
    {
      question: "Why did Stages 5–7 Dockerfiles switch from USER apollo to numeric USER 10001:10001?",
      options: [
        "Kubernetes runAsNonRoot: true verifies a numeric UID directly without needing an /etc/passwd lookup.",
        "Alpine Linux removed adduser.",
        "UID 10001 runs faster."
      ],
      answer: 0,
      explanation: "Numeric UIDs let Kubernetes enforce non-root execution cleanly across any base image."
    },
    {
      question: "In Apollo's architecture, should GitHub Actions CI hold kubeconfig credentials to push directly to prod, or push scanned images to GHCR?",
      options: [
        "Push scanned images to GHCR and let GitOps (Argo CD) inside the cluster pull approved Git changes.",
        "Give every CI PR full cluster-admin kubeconfig.",
        "Skip registries and copy tarballs via SSH."
      ],
      answer: 0,
      explanation: "Separating CI (build/scan/push image) from CD (in-cluster GitOps pull) keeps cluster-admin credentials out of CI runners."
    }
  ]}
/>

Next: [GitOps and ownership](./gitops-and-ownership) introduces Argo CD (`Substage 5B`) to watch Git and automatically heal manual `kubectl` drift.

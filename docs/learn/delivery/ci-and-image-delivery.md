---
title: "CI and image delivery"
description: "Walk through Apollo's CI pipeline (.github/workflows/main.yml and test/ci.sh), Trivy tarball scanning before push, numeric non-root UIDs, and immutable sha-<commit> tags."
---

# CI and image delivery

*Stage 5 · Payload Integration*

:::info[What you will build and learn]
- Run Apollo's local CI verification suite (`bash test/ci.sh`) and understand what GitHub Actions validates before publishing images.
- Trace how **Trivy** scans container tarballs *before* they ever reach GHCR (`publish` job).
- Understand why **`sha-<commit>` / `@sha256:...` digests** replace `:latest` for reliable promotions, and why pushing new bytes behind `:latest` does **not** roll Pods.
- Know why Stages 5–7 Dockerfiles enforce **numeric `USER 10001:10001`** (`101:101` for NGINX `frontend`).
:::

Through Stage 4, `apply.sh` built Docker images on your laptop and loaded `apollo11/booking:latest` straight into `kind` (`imagePullPolicy: IfNotPresent`). On a real team with `dev`, `staging`, and `prod`, mutable `:latest` tags built locally break immediately: two nodes can run different code under the same `:latest` tag, nothing records *which* Git commit is live in production, and unvetted vulnerabilities slip straight into registries.

## Inside Apollo's CI pipeline (`test/ci.sh` & `.github/workflows/main.yml`)

Run the exact local pre-push checks from `Apollo11/`:

```bash
bash test/ci.sh
```

In `.github/workflows/main.yml`, every push runs four disciplined gates before an image reaches GitHub Container Registry (`ghcr.io/darshan-raul/apollo11/stage{5,6,7}/<service>`):

| Stage | What runs | Why it exists |
|---|---|---|
| **1. Lint & Parity (`test/ci.sh`)** | Pins **Helm `v4.3.1`**, `helm lint`, `helm template`, `kubectl kustomize`, shell/YAML checks, and `test/generated.py --check` | Ensures the Helm chart and committed `overlays/base/generated.yaml` never drift apart (Helm 3 is rejected because whitespace differs). |
| **2. Build & Unit Tests** | Builds all Go (`1.27.3` builder) and Python services with **numeric non-root UIDs** and exports image tarballs | Produces reproducible artifacts once, independent of developer laptops. |
| **3. Trivy Gate (`v0.75.0`)** | Scans each saved tarball (`CRITICAL,HIGH`, `ignore-unfixed: true`, `exit-code: 1`) **before pushing** | Prevents publishing vulnerable images into GHCR; failing CVEs stop the pipeline before `publish` runs. |
| **4. Publish Exact Scanned Bytes** | Uploads scanned tarballs to the `publish` job, pushing `sha-<commit>` (and `latest` for dev convenience) | Guarantees the bytes pushed to GHCR are byte-for-byte identical to the bytes Trivy scanned—no rebuild between scan and push. |

## Three delivery rules that prevent subtle prod bugs

### 1. Why mutable `:latest` fails rollouts and rollbacks

Notice how `values-prod.yaml` sets `pullPolicy: Always` and points to a pinned version (`tag: v1.0.0`) rather than `:latest`:
- **Kubernetes doesn't detect new bytes behind `:latest`:** If CI overwrites `:latest` in GHCR while your Deployment manifest still says `tag: latest`, neither `kube-apiserver` nor Argo CD sees a spec change—nothing restarts. With immutable **`sha-<commit>`** (or `@sha256:...` digests), changing Git from `sha-a1b2c3d` to `sha-d4e5f6a` changes the Deployment Pod template and guarantees a clean `RollingUpdate`.
- **`IfNotPresent` traps:** On `kind` (or cached worker nodes), `imagePullPolicy: IfNotPresent` ignores updated `:latest` tags in a registry if a local image named `:latest` already exists on the node.

### 2. Why Stages 5–7 Dockerfiles use numeric `USER 10001:10001`

Look at the Stage 5–7 Dockerfiles: Go and Python backends run as **`USER 10001:10001`**, and NGINX `frontend` runs as **`USER 101:101`** (no named `USER apollo`). When Kubernetes enforces `runAsNonRoot: true`, `kubelet` verifies that the image's user ID is a **non-zero integer** before booting the container—without needing an `/etc/passwd` name lookup inside minimal or distroless images.

### 3. Why CI pushes to GHCR instead of running `kubectl apply` in prod

In Apollo's design, GitHub Actions CI does **not** hold production `cluster-admin` kubeconfig secrets. CI's responsibility ends at building, Trivy-scanning, and pushing immutable images to GHCR—then updating image references in Git so an in-cluster **Argo CD** controller pulls the approved change safely (covered in the next chapter).

## Check your understanding

<KnowledgeCheck
  title="Check your understanding: CI and image delivery"
  questions={[
    {
      question: "Why does Apollo's GitHub Actions workflow scan saved image tarballs with Trivy BEFORE uploading them to the publish job?",
      options: [
        "GHCR deletes images after scanning.",
        "Scanning tarballs pre-publish stops vulnerable images from ever entering GHCR and guarantees the exact scanned bytes are what gets pushed.",
        "Trivy cannot scan Go binaries inside tarballs."
      ],
      answer: 1,
      explanation: "Scan-before-push keeps broken/vulnerable builds out of the registry and avoids rebuilding between scan and publish."
    },
    {
      question: "You push new image bytes to GHCR under the :latest tag, while Deployment/booking in prod already says image: ghcr.io/.../booking:latest. Does Kubernetes roll out new Pods?",
      options: [
        "No—nothing changed in the Deployment spec, so kube-apiserver and Argo CD see zero diff and do not restart Pods.",
        "Yes—kubelet polls GHCR every 5 seconds.",
        "Only when PDBs are disabled."
      ],
      answer: 0,
      explanation: "Always change an immutable tag (sha-<commit>) or digest in Git/Helm values so Kubernetes sees a real Pod template update."
    },
    {
      question: "Why did Stages 5–7 Dockerfiles switch to numeric USER 10001:10001 (101:101 on frontend)?",
      options: [
        "Kubernetes runAsNonRoot: true checks for a non-zero numeric UID at startup without relying on /etc/passwd name lookups.",
        "Trivy rejects named users.",
        "Go binaries require UID 10001 to compile."
      ],
      answer: 0,
      explanation: "Numeric UIDs guarantee compatibility with Kubernetes Pod Security non-root admission checks."
    },
    {
      question: "Why does test/ci.sh pin Helm v4 (and reject Helm 3)?",
      options: [
        "Helm 3 doesn't support YAML.",
        "test/generated.py --check byte-compares committed Kustomize base YAML against helm template output, which varies slightly in whitespace between Helm 3 and Helm 4.",
        "Argo CD deletes Helm 3 Secrets."
      ],
      answer: 1,
      explanation: "Pinning CI/local tooling versions keeps generated manifests deterministic and reproducible."
    }
  ]}
/>

Next: [GitOps and ownership](./gitops-and-ownership) introduces **Argo CD** (`Substage 5B`) to watch Git and automatically heal manual `kubectl` drift.

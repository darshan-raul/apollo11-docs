---
title: "CI and image delivery"
description: "Learn OCI image anatomy, tag mutability vs @sha256 digests, Trivy CVE gates, supply-chain trust (SBOMs, cosign, SLSA), and Apollo's CI pipeline (.github/workflows/main.yml and test/ci.sh)."
---

# CI and image delivery

*Stage 5 · Payload Integration*

:::info[What you will build and learn]
- Understand **OCI image anatomy** (manifest JSON, config blob, content-addressed layers, multi-arch Image Index) and why **all tags are mutable pointers** while **`@sha256:...` digests are cryptographically immutable**.
- Understand **CVE scanning & supply-chain trust** (severity levels, OS vs. language packages, `--ignore-unfixed`, plus SBOMs, `cosign`, and SLSA provenance).
- Run Apollo's local CI verification suite (`bash test/ci.sh`), inspect `gh` workflow runs, scan tarballs with **Trivy** before GHCR publish, and verify numeric `USER 10001:10001` (`101:101` for `frontend`).
:::

Through Stage 4, `apply.sh` built Docker images on your laptop and loaded `apollo11/booking:latest` straight into `kind` (`imagePullPolicy: IfNotPresent`). On a real team with `dev`, `staging`, and `prod`, mutable `:latest` tags built locally break immediately: two nodes can run different code under the same `:latest` tag, nothing records *which* Git commit is live in production, and unvetted vulnerabilities slip straight into registries.

## Core OCI & supply-chain concepts

### 1. OCI image anatomy

When `docker build` pushes an image to GHCR, it does not upload one monolithic binary—it stores four linked OCI artifacts:

| OCI artifact | What it contains | Why it matters in Kubernetes |
|---|---|---|
| **Filesystem layers** | Immutable, content-addressed `.tar.gz` rootfs diffs identified by `sha256` digest. | Nodes cache and share base layers (e.g., Alpine) across services instead of re-downloading them. |
| **Config blob** | JSON metadata (`USER`, `ENV`, `CMD`/`ENTRYPOINT`, `WORKDIR`, OS/architecture). | `kubelet` checks the config blob's numeric `USER` against `runAsNonRoot: true` before starting the container. |
| **Manifest JSON** | Small JSON document tying one config blob digest to an ordered list of layer digests; its own SHA-256 hash is the **image digest**. | `image@sha256:...` pins the exact manifest bytes, transitively locking every layer and config field. |
| **Image Index (manifest list)** | Top-level manifest mapping `linux/amd64`, `linux/arm64`, etc. to platform-specific manifests. | `docker buildx imagetools inspect` reads this index so one image reference works on Intel/AMD servers and Apple Silicon laptops. Apollo's CI publishes a single `linux/amd64` image (loaded into the runner's Docker to scan it, so GHCR tags point at one manifest with no index); arm64 hosts run it under emulation or build locally. |

### 2. Tag mutability vs. `@sha256:...` digests

By OCI registry protocol, **every tag is a mutable pointer**: `:latest`, `:v1.0.0`, and even `:sha-18c887e` can all be overwritten by another `docker push` unless the registry enables tag-immutability rules. Tags such as `sha-<commit>` and `v1.0.0` stay stable only by **CI and team convention** (never re-pushing an existing commit or release tag).

By contrast, an **`@sha256:...` digest** is **cryptographically immutable**: because the digest *is* the SHA-256 hash of the manifest JSON, changing a single byte in any layer or config blob produces a completely different digest.

### 3. Vulnerability scanning & supply-chain trust

Container scanners inspect two distinct software inventories inside an image:
- **OS distro packages** (`apk` in Alpine, `dpkg` in Debian/Ubuntu) and **language libraries** (`go.mod`, `requirements.txt`, `package-lock.json`)—which is why Apollo sets `vuln-type: 'os,library'`.
- **CVE severities & `--ignore-unfixed`:** Scanners classify findings as `CRITICAL`, `HIGH`, `MEDIUM`, `LOW`, or `UNKNOWN`. Apollo fails CI on `CRITICAL,HIGH` while passing `--ignore-unfixed`: when no upstream vendor patch exists yet, failing on unfixed CVEs blocks every build without an actionable upgrade path (instead, teams track unfixed CVEs via risk acceptance or swap base images).
- **Beyond CVE scanning (SBOMs, `cosign`, SLSA provenance):** A CVE scanner checks *known* vulnerabilities at build time, whereas full supply-chain trust adds three complementary layers:
  - **SBOM (Software Bill of Materials):** Machine-readable inventory (SPDX/CycloneDX) of every OS package and library inside an image so new CVEs can be queried without re-pulling tarballs.
  - **Image signing (`cosign` / Sigstore):** Cryptographically signs the `@sha256:...` digest (often keyless via GitHub Actions OIDC) so cluster admission controllers (Kyverno, Policy Controller) can reject unsigned or tampered images.
  - **SLSA provenance:** Verifiable build attestation proving *which* repository, commit, and CI workflow produced that exact digest.

*Where Apollo stands today:* `.github/workflows/main.yml` pins the Trivy action by commit SHA (`aquasecurity/trivy-action@ed142fd...`, after its tags were force-pushed with malicious code) while the other actions (`actions/checkout@v4`, `docker/*`, `azure/*`) still trust movable version tags, runs Trivy on exported tarballs *before* publishing to GHCR so scanned bytes equal published bytes, and publishes convention-pinned `sha-<commit>` / `v*` tags—without yet adding SBOM generation, `cosign` signing, or admission-controller signature enforcement.

## Inside Apollo's CI pipeline (`test/ci.sh` & `.github/workflows/main.yml`)

Run the exact local pre-push checks from `Apollo11/`:

```bash
bash test/ci.sh
```

In `.github/workflows/main.yml`, every push runs four disciplined gates before an image reaches GitHub Container Registry (`ghcr.io/darshan-raul/apollo11/stage{5,6,7}/<service>`):

| Stage | What runs | Why it exists |
|---|---|---|
| **1. `lint` (`test/ci.sh`)** | Workflow pins **Helm `v4.3.1`** (the script itself only refuses Helm 3), then `helm lint`, `helm template`, `kubectl kustomize`, `argocd/scripts/validate.sh`, `shellcheck`, `test/review` unit tests, `test/generated.py --check`, and **`go test -race ./...`** across Stages 5–7 | Catches template, overlay, script, and Go race-condition bugs fast and ensures the Helm chart and committed `overlays/base/generated.yaml` never drift (Helm 3 is rejected because whitespace differs). |
| **2. `build` (18-job matrix)** | Builds 6 services × 3 stages (`5`, `6`, `7`) with **numeric non-root UIDs** (`Go 1.27.3` builder, `VITE_*` URLs injected for `frontend`); on pushes to `main` or `v*` tags it also saves the scanned image as a tarball artifact (PR runs build and scan only) | Produces reproducible artifacts once, independent of developer laptops. |
| **3. Trivy Gate (`v0.75.0`)** | Inside each `build` matrix job, scans the saved image (`CRITICAL,HIGH`, `ignore-unfixed: true`, `exit-code: 1`, `vuln-type: os,library`) **before pushing** | Prevents publishing vulnerable images into GHCR; failing CVEs stop the pipeline before `publish` runs. |
| **4. `publish` (18-job matrix)** | Downloads scanned tarballs on `main` / `v*` tags (`packages: write`) and pushes `sha-<commit>`, `latest`, and release tags (`v*`) to GHCR | Guarantees the bytes pushed to GHCR are byte-for-byte identical to the bytes Trivy scanned—no rebuild between scan and push. |

### Reading the workflow file

These are the GitHub Actions building blocks `main.yml` uses. [Operate GitHub Actions CI](../../operate/github-actions.md) maps each one to its line in the file and runs the workflow in your fork.

| Term | Meaning in `main.yml` |
|---|---|
| **Workflow / trigger (`on:`)** | One YAML file; runs on pushes to `main` and `v*` tags, PRs to `main`, and manual `workflow_dispatch` |
| **Job / runner** | `lint`, `build`, `publish`; each job gets a fresh `ubuntu-latest` VM |
| **`needs:`** | `build` waits for `lint`, `publish` waits for `build`; a failed job skips everything after it |
| **Matrix** | `stage` × `service` fans one job definition out into 18 jobs |
| **`if:`** | Saving, uploading and the whole `publish` job run only for pushes to `main` or tags, never for PRs |
| **Artifact** | The scanned image tarball, passed from `build` to `publish` with `upload-artifact`/`download-artifact` |
| **`GITHUB_TOKEN` + `permissions:`** | A per-run token; `publish` asks for `packages: write`, which only covers the repository owner's GHCR namespace |

## Day-to-day CI, Trivy, and GHCR operations

[Operate GitHub Actions CI](../../operate/github-actions.md) walks through `main.yml` block by block (triggers, `needs`, the 18-job matrix, `if:` gates, `permissions`, `GITHUB_TOKEN`, artifacts, tag rules), shows how to read a failed run, runs the full pipeline on your fork into kind, and ends with operator challenges. The commands below are the short version.

### Inspect GitHub Actions runs and run the Trivy gate locally

```bash
# List recent CI runs and inspect any failed job logs (gh is not installed by prep.sh; -R targets upstream)
gh run list --workflow=main.yml --limit 5 -R darshan-raul/Apollo11
# STATUS  TITLE                    WORKFLOW  BRANCH  EVENT  ID
# ✓       Stage 5 delivery polish  CI        main    push   40009537140
gh run view 40009537140 --log-failed -R darshan-raul/Apollo11   # only the failing steps' logs
gh run rerun <run-id> --failed                                    # rerun failed jobs (your fork)

# Build Stage 5 images locally and run the exact CI Trivy gate before pushing
bash stages/stage5/scripts/build-images.sh --skip-load
trivy image --severity CRITICAL,HIGH --ignore-unfixed --exit-code 1 apollo11/booking:latest
```

Expected passing output ends with `Total: 0 (HIGH: 0, CRITICAL: 0)` and exit code `0`.

### Authenticate to GHCR, inspect immutable digests, and cut release tags

```bash
# Authenticate Docker to GHCR using a GitHub PAT with read:packages / write:packages
echo "$GHCR_TOKEN" | docker login ghcr.io -u <github-user> --password-stdin

# Inspect the manifest and immutable sha256 digest in GHCR (single linux/amd64 image: CI builds with load: true, no multi-arch index)
docker buildx imagetools inspect ghcr.io/darshan-raul/apollo11/stage5/booking:sha-18c887e

# Cut a semver tag to trigger CI's v* publish workflow (needed for values-prod.yaml tag: v1.0.0)
git tag v1.0.0 && git push origin v1.0.0
```

You can also pin an immutable `@sha256:...` digest directly in Helm overrides or Deployment manifests so a tag can never be overwritten:

```yaml
# Example: pinning booking to an immutable GHCR digest
containers:
  - name: booking
    image: ghcr.io/darshan-raul/apollo11/stage5/booking@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
    imagePullPolicy: Always
```

### Fixing the four most common CI failures

| CI failure | Root cause | Fix |
|---|---|---|
| `overlays/base/generated.yaml is stale` (`test/generated.py --check`) | You edited `stages/stage{5,6,7}/helm/apollo11/` without regenerating the Kustomize base | Ensure Helm `v4.3.1` is active (`helm version`), run `python3 test/generated.py`, review `git diff`, and commit the updated `generated.yaml` |
| Trivy exits `1` with `CRITICAL`/`HIGH` CVEs | Outdated base package or Go dependency in `go.mod` / `requirements.txt` | Bump the dependency or base image (`apk upgrade --no-cache` is already in Dockerfiles), rebuild, and re-run `trivy image --severity CRITICAL,HIGH --ignore-unfixed --exit-code 1 ...` locally |
| `publish` job fails with `403 Forbidden` / `denied: permission_denied` | Missing `packages: write` permission in workflow, a fork PR (which lacks write tokens), a fork where `IMAGE_PREFIX` still points at `darshan-raul/apollo11` (the token can only write under your own namespace), or GHCR package linked to a different repo | Verify `permissions: { contents: read, packages: write }` on `publish` in `.github/workflows/main.yml`, set `IMAGE_PREFIX` to your lowercase owner on a fork, and check GitHub Package Settings → Manage Actions access |
| Frontend calls wrong API host after deploy (`VITE_*` drift) | `frontend` bakes `VITE_IDENTITY_URL` / `VITE_FLIGHT_URL` / `VITE_BOOKING_URL` / `VITE_SEARCH_URL` at **`docker build` time** (`npm run build`), not at pod startup | Update `config.viteUrls` in `stages/stage5/helm/apollo11/values.yaml` and rebuild/re-publish the `frontend` image so CI extracts the updated `VITE_*` build args |

## Three delivery rules that prevent subtle prod bugs

### 1. Why mutable `:latest` fails rollouts and rollbacks

Notice how `values-prod.yaml` sets `pullPolicy: Always` and points to a pinned version (`tag: v1.0.0`) rather than `:latest`:
- **Kubernetes doesn't detect new bytes behind `:latest`:** If CI overwrites `:latest` in GHCR while your Deployment manifest still says `tag: latest`, neither `kube-apiserver` nor Argo CD sees a spec change—nothing restarts. With convention-pinned **`sha-<commit>`** tags (or cryptographically immutable `@sha256:...` digests), changing Git from `sha-a1b2c3d` to `sha-d4e5f6a` changes the Deployment Pod template and guarantees a clean `RollingUpdate`.
- **`IfNotPresent` traps:** On `kind` (or cached worker nodes), `imagePullPolicy: IfNotPresent` ignores updated `:latest` tags in a registry if a local image named `:latest` already exists on the node.

### 2. Why Stages 5–7 Dockerfiles use numeric `USER 10001:10001`

Look at the Stage 5–7 Dockerfiles: Go and Python backends run as **`USER 10001:10001`**, and NGINX `frontend` runs as **`USER 101:101`** (no named `USER apollo`). When Kubernetes enforces `runAsNonRoot: true`, `kubelet` verifies that the image's user ID is a **non-zero integer** before booting the container—without needing an `/etc/passwd` name lookup inside minimal or distroless images.

### 3. Why CI pushes to GHCR instead of running `kubectl apply` in prod

In Apollo's design, GitHub Actions CI does **not** hold production `cluster-admin` kubeconfig secrets. CI's responsibility ends at building, Trivy-scanning, and pushing commit-tagged images to GHCR. Nothing in `main.yml` writes back to Git: a person opens the promotion PR that changes the image tag in Git (for Argo CD at the course pin, the `image.tag` parameter in `stages/stage5/argocd/applications/<env>.yaml`; a bot such as Renovate or Argo CD Image Updater can automate Git writes, though Apollo uses neither), and the in-cluster **Argo CD** controller pulls and applies it (covered in the next chapter).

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
      explanation: "Always change a commit-pinned tag (sha-<commit>) or @sha256 digest in Git/Helm values so Kubernetes sees a real Pod template update."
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

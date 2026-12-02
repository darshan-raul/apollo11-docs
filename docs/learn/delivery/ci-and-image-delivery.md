---
title: "CI and image delivery"
description: "From commit to running Pod: Apollo's GitHub Actions workflow, Trivy v0.75.0 scanning, non-root Dockerfile contracts, tags versus digests, imagePullPolicy and kind load mechanics, and how to verify which image a Pod is running."
---

# CI and image delivery

*Stage 5 · Payload Integration*

:::info[What you will learn]
- How Apollo's [`.github/workflows/main.yml`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/.github/workflows/main.yml) enforces tool pins (`Helm v4.3.1`, `kubectl v1.37.1`, `Go 1.27.3`, `Trivy v0.75.0`), builds 18 images, and publishes the exact scanned tarballs to GHCR without rebuilding.
- How `test/review/test_images.py` enforces numeric non-root UIDs (`10001:10001` backends, `101:101` frontend), `.dockerignore` filters, and reproducible `npm ci` builds.
- How `kubelet` and `containerd` evaluate `imagePullPolicy`, why `kind load` differs from GHCR pulls in `status.containerStatuses[0].imageID`, and why `VITE_*` URLs tie the frontend build to hostnames.
- How to run local CI checks, inspect Pod `imageID` values, trigger an `ErrImagePull` with `imagePullPolicy: Always`, and recover cleanly.
:::

## Proving which commit is running on a node

Answering *"Is commit `abc1234` actually serving traffic?"* requires tracing an unbroken chain of custody across five boundaries:

1. **Git commit:** the reviewed source revision on `main` or a release tag.
2. **CI build & scan:** an automated runner compiles that exact checkout, scans the built image, and saves the image bytes.
3. **Container registry (GHCR):** stores the scanned image manifest by content-addressed digest (`sha256:...`) and mutable/immutable tags.
4. **Kubernetes manifest:** declares `spec.containers[0].image` (what was *asked for*).
5. **Node runtime (`kubelet` + `containerd`):** pulls or loads the layers onto a node and records `status.containerStatuses[0].imageID` (the exact bytes *running*).

<FlowStepper
  title="Supply Chain Pipeline: Git Commit -> Verified Digest on kubelet"
  subtitle="Trace how source bytes become an immutable Trivy-scanned OCI artifact in GHCR and run via imagePullPolicy on each node."
  viewBox="0 0 780 220"
  nodes={[
    {id: "git", label: "1. Git Commit", sublabel: "abc1234", x: 75, y: 110, width: 120, height: 60, tone: "edge"},
    {id: "ci", label: "2. GitHub Actions", sublabel: "lint -> build -> Trivy v0.75.0", x: 235, y: 110, width: 155, height: 64, tone: "control"},
    {id: "ghcr", label: "3. GHCR", sublabel: "sha-abc1234 · sha256:...", x: 425, y: 110, width: 155, height: 64, tone: "data"},
    {id: "man", label: "4. Manifest", sublabel: "containers[0].image", x: 575, y: 48, width: 135, height: 52, tone: "warn"},
    {id: "kub", label: "5. kubelet + containerd", sublabel: "status.imageID", x: 655, y: 160, width: 170, height: 64, tone: "workload"},
  ]}
  edges={[
    {id: "e1", from: "git", to: "ci", label: "Trigger CI", tone: "edge"},
    {id: "e2", from: "ci", to: "ghcr", label: "docker save -> load (push/tag)", tone: "control"},
    {id: "e3", from: "ghcr", to: "man", label: "Pin tag / digest", dashed: true, tone: "data"},
    {id: "e4", from: "man", to: "kub", label: "imagePullPolicy pull", tone: "workload"},
  ]}
  steps={[
    {
      title: "1. Commit abc1234 pushed to repository",
      badge: "Source",
      description: "Git commit abc1234 triggers the CI workflow cleanly from a reproducible source tree.",
      activeNodes: ["git"],
      activeEdges: ["e1"],
    },
    {
      title: "2. GitHub Actions builds, lints, and scans with Trivy v0.75.0",
      badge: "CI Gate",
      description: "CI builds the OCI image archive and scans it with Trivy v0.75.0 before any registry push occurs.",
      activeNodes: ["ci"],
      activeEdges: ["e2"],
    },
    {
      title: "3. Push / tag loads scanned artifact into GHCR",
      badge: "sha256:...",
      description: "On main/tag pushes, docker load publishes the verified archive tagged sha-abc1234 and latest under an immutable sha256 digest.",
      activeNodes: ["ghcr"],
      activeEdges: ["e3"],
    },
    {
      title: "4. Manifest references image tag or sha256 digest",
      badge: "spec.template",
      description: "Deployment spec.containers[0].image declares the target artifact reference for Kubernetes.",
      activeNodes: ["man"],
      activeEdges: ["e4"],
    },
    {
      title: "5. kubelet + containerd pull and record exact status.imageID",
      badge: "Runtime verified",
      description: "kubelet evaluates imagePullPolicy, pulls missing layers via containerd, and records the exact pulled sha256 in Pod status.containerStatuses[].imageID.",
      activeNodes: ["kub", "ghcr"],
      activeEdges: ["e4"],
    },
  ]}
/>

| Handoff | What it proves | What it does **not** prove |
|---|---|---|
| Git commit | Intended source code | That CI built or tested that commit |
| CI `build` job | `test/ci.sh` passed and the image passed `Trivy v0.75.0` | That any cluster manifest asks for it |
| Manifest `image:` | Which registry/repo/tag `kube-apiserver` accepted | Which digest `containerd` actually ran |
| Pod `status.containerStatuses[0].imageID` | Exact image digest or local tarball ID running on that node | That the app passes business-level checks |

## Inside Apollo's CI and GHCR pipeline

[`.github/workflows/main.yml`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/.github/workflows/main.yml) triggers on `push` to `main` or `tags: ['v*']`, `pull_request` to `main`, and `workflow_dispatch`. It splits work into three dependent jobs:

| Job | Runs on | Key actions & pins | Purpose |
|---|---|---|---|
| `lint` | All events | Pins **Helm `v4.3.1`**, **`kubectl v1.37.1`**, **`Go 1.27.3`**, `shellcheck`, `PyYAML`; runs `bash test/ci.sh` | Rejects chart/overlay drift (`test/generated.py --check`), Dockerfile contract violations (`test/review/test_images.py`), Go race failures, Argo validation failures, and shellcheck warnings before building containers |
| `build` (`needs: lint`) | All events | 18-job matrix (`stage: [5, 6, 7]` × 6 services); `docker/build-push-action@v6`; commit-pinned `aquasecurity/trivy-action` (`v0.36.0`) running **Trivy `v0.75.0`**; `docker save` → artifact on `push` | Builds each stage/service snapshot, fails on fixable `CRITICAL,HIGH` OS/library CVEs, and saves the exact scanned tarball on `main`/`v*` pushes |
| `publish` (`needs: build`) | `main` & `v*` pushes only (`packages: write`) | `actions/download-artifact@v4` → `docker load` → `docker/metadata-action@v5` → `docker push` | Pushes the **exact scanned artifact** to `ghcr.io/darshan-raul/apollo11/stage{5,6,7}/<service>` without rebuilding |

Notice two security details in [`main.yml`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/.github/workflows/main.yml#L109-L135):

```yaml
# .github/workflows/main.yml (lines 109-127, trimmed)
      - name: Scan image with Trivy
        # Pinned by commit: trivy-action tags were force-pushed with malicious
        # code in March 2026, so a tag alone is not a trustworthy reference.
        uses: aquasecurity/trivy-action@ed142fd0673e97e23eac54620cfb913e5ce36c25 # v0.36.0
        with:
          version: 'v0.75.0'
          image-ref: ${{ env.REGISTRY }}/${{ env.IMAGE_PREFIX }}/stage${{ matrix.stage }}/${{ matrix.service }}:sha-${{ github.sha }}
          format: 'table'
          exit-code: '1'
          ignore-unfixed: true
          vuln-type: 'os,library'
          severity: 'CRITICAL,HIGH'

      - name: Save scanned image artifact for publication
        if: github.event_name == 'push' && (github.ref == 'refs/heads/main' || startsWith(github.ref, 'refs/tags/v'))
        run: |
          mkdir -p /tmp/scanned-image
          docker save "${{ env.REGISTRY }}/${{ env.IMAGE_PREFIX }}/stage${{ matrix.stage }}/${{ matrix.service }}:sha-${{ github.sha }}" -o /tmp/scanned-image/image.tar
```

1. **Why `publish` uses `docker save` / `docker load` instead of rebuilding:** Rebuilding in a second job could pull a newer base image or `apk` package, invalidating the Trivy scan you just passed. Saving and reloading the tarball guarantees the pushed bytes are byte-for-byte identical to the scanned bytes.
2. **Verified GHCR publication status:** Hosted GitHub Actions run **`40009537140`** (2026-10-24) passed all **37/37 jobs** (`1` lint, `18` build+Trivy `v0.75.0`, `18` publish) and published all 18 packages under `ghcr.io/darshan-raul/apollo11/stage{5,6,7}/<service>` as `sha-<commit>` (`sha-6bc371b`) and `latest` (with anonymous pull of `stage7/booking` confirming UID `10001`). Only the `:v1.0.0` Git release tag awaits creation—when you push `v1.0.0`, `metadata-action` tags that build as `v1.0.0` alongside `sha-<commit>`.

### Dockerfile hardening and `test/review/test_images.py`

Every service image is validated offline by [`test/review/test_images.py`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/test/review/test_images.py), which inspects all 18 Dockerfiles across `stages/stage5/code/`, `stages/stage6/code/`, and `stages/stage7/code/`:

- **Numeric non-root UID:** `kubelet` cannot verify `securityContext.runAsNonRoot: true` if `USER` is a username string (`apollo`); it requires a numeric UID (`10001:10001` for Go/Python backends, `101:101` for NGINX frontend).
- **Filtered build context:** Every service directory must include `.dockerignore`.
- **Reproducible frontend builds:** Frontend directories must commit `package-lock.json` and run `npm ci` (never `npm install`).

Compare [`stages/stage5/code/booking/Dockerfile`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage5/code/booking/Dockerfile) and [`stages/stage5/code/frontend/Dockerfile`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage5/code/frontend/Dockerfile):

```dockerfile
# stages/stage5/code/booking/Dockerfile (lines 1-28, trimmed)
FROM golang:1.27.3-alpine3.24 AS builder
WORKDIR /app
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 GOOS=linux go build -o /booking-service

FROM alpine:3.24.2
RUN apk upgrade --no-cache && apk --no-cache add ca-certificates \
    && addgroup -S -g 10001 apollo \
    && adduser -S -D -H -u 10001 -G apollo apollo
WORKDIR /app
COPY --from=builder --chown=10001:10001 /booking-service /app/booking-service
EXPOSE 8082
USER 10001:10001
CMD ["/app/booking-service"]
```

```dockerfile
# stages/stage5/code/frontend/Dockerfile (lines 1-39, trimmed)
FROM node:22.23.4-alpine3.24 AS builder
ARG VITE_IDENTITY_URL="http://localhost:30083"
ARG VITE_FLIGHT_URL="http://localhost:30081"
ARG VITE_BOOKING_URL="http://localhost:30082"
ARG VITE_SEARCH_URL="http://localhost:30084"
ENV VITE_IDENTITY_URL=$VITE_IDENTITY_URL \
    VITE_FLIGHT_URL=$VITE_FLIGHT_URL \
    VITE_BOOKING_URL=$VITE_BOOKING_URL \
    VITE_SEARCH_URL=$VITE_SEARCH_URL
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM nginx:1.30.6-alpine3.24
RUN apk upgrade --no-cache
COPY --from=builder --chown=101:101 /app/dist /usr/share/nginx/html
COPY nginx.conf /etc/nginx/nginx.conf
EXPOSE 3000
USER 101:101
CMD ["nginx", "-g", "daemon off;"]
```

Notice the **frontend build-time configuration trade-off**: Vite compiles `VITE_*` API URLs directly into `/app/dist` JavaScript during `npm run build` (CI reads `config.viteUrls` from `stages/stage5/helm/apollo11/values.yaml`—and the corresponding Stage 6–7 chart values—so CI builds and `build-images.sh` match). Because those URLs are baked into the bundle, a frontend image only works against environments sharing `https://*.apollo.local`, whereas backend Go/Python services read `DATABASE_URL` and `*_SERVICE_URL` from Pod environment variables at startup.

## What CI does NOT do

| Boundary | What CI does | What CI does **NOT** do |
|---|---|---|
| **Cluster access & deployment** | Runs `test/ci.sh`, builds 18 images, scans with Trivy, and pushes to GHCR on `main`/`v*`. | Holds **zero** cluster credentials and **never** runs `kubectl apply` or `helm upgrade`. Pull-based deployment belongs to [Argo CD](./gitops-and-ownership). |
| **Vulnerability guarantees** | Fails on fixable `CRITICAL,HIGH` OS/library CVEs (`ignore-unfixed: true`). | Does **not** prove zero vulnerabilities exist—unfixed upstream CVEs are explicitly ignored by the gate. |
| **OCI provenance labels** | Computes `sha-<commit>`, `latest`, and release tag names via `metadata-action`. | Does **not** inject `org.opencontainers.image.revision` labels into the Dockerfile build; retain the CI run log and digest together as evidence. |
| **Local `--skip-build` isolation** | Local `scripts/build-images.sh` tags every stage's images as `apollo11/<service>:latest` by default. | Passing `--skip-build` after switching between Stage 5, Stage 6, and Stage 7 does **not** isolate images—you risk running Stage 5 binaries (without `/metrics`/OTEL or Redis cache) inside a Stage 6 or 7 cluster. |

## Image references, `imagePullPolicy`, and `kubelet`/CRI behavior

A complete image reference has four parts:

```text
ghcr.io / darshan-raul/apollo11/stage5/booking : sha-6bc371b @ sha256:9f86d0...
└─┬───┘   └──────────┬────────────────────────┘   └────┬────┘   └──────┬──────┘
registry           repository                         tag            digest
```

- **Omitted registry defaults to `docker.io`.** Writing `apollo11/booking:latest` resolves to `docker.io/apollo11/booking:latest`.
- **Tags are mutable pointers; digests are content hashes.** On `main`, `latest` moves on every merge. `sha-<commit>` is immutable by convention, whereas `@sha256:...` uniquely identifies exact manifest bytes.

Inspect the Kubernetes API fields governing pull behavior and runtime identity:

```bash
kubectl explain pod.spec.containers.imagePullPolicy
kubectl explain pod.status.containerStatuses.imageID
```

```text
FIELD: imagePullPolicy <string>
DESCRIPTION:
    Image pull policy. One of Always, Never, IfNotPresent. Defaults to Always if
    :latest tag is specified, or IfNotPresent otherwise.

FIELD: imageID <string>
DESCRIPTION:
    ImageID of the container's image.
```

How `kubelet` and `containerd` act on `imagePullPolicy` explains both production consistency and local `kind load`:

| Policy | `kubelet` / CRI action on container start | Apollo environment | Why |
|---|---|---|---|
| `IfNotPresent` | Checks `containerd`'s local image store first; contacts the registry only if the image is absent locally. | `dev` / `staging` local (`apollo11/*:latest`) | `scripts/build-images.sh` runs `kind load docker-image`, injecting the tarball straight into each kind node's `containerd`. There is no remote registry holding `apollo11/*`. |
| `Always` | Contacts the registry on every Pod start to resolve the tag's current digest; downloads only missing layers if the node already holds that digest. | `prod` (`ghcr.io/darshan-raul/apollo11/stage5/*:v1.0.0`) | Prevents the "stale cached `:latest` on Node A vs newer image on Node B" split across nodes. |

**Why `kind load` `imageID` looks different from GHCR `imageID`:** When `containerd` pulls from GHCR, it records the registry repo digest (`ghcr.io/darshan-raul/apollo11/stage5/booking@sha256:...`). When `kind load docker-image` imports a local `docker save` tarball directly into the node's CRI store without contacting a registry, `containerd` has no registry manifest digest and records either `docker.io/library/import-...` or a local `sha256:...` config ID in `status.containerStatuses[0].imageID`.

## Hands-on lab: run local CI, inspect `imageID`s, and trigger an `imagePullPolicy` failure

### 1. Offline validation (`test/ci.sh` and `test/review`)

Run Apollo's local CI entrypoint and image contract unit tests from the `Apollo11` root (requires `Helm v4.3.1+`, `kubectl`, `Go`, `shellcheck`, `PyYAML`):

```bash
python3 -m unittest discover -s test/review -v
bash test/ci.sh
```

Realistic verbatim output excerpt from `test/review`:

```text
test_build_context_is_filtered (test_images.ImageContractTests.test_build_context_is_filtered) ... ok
test_frontend_build_is_reproducible (test_images.ImageContractTests.test_frontend_build_is_reproducible) ... ok
test_images_run_as_numeric_non_root_user (test_images.ImageContractTests.test_images_run_as_numeric_non_root_user) ... ok
...
Ran 29 tests in 87.155s

OK
```

### 2. Inspect → Break → Recover → Prove Behavior (local `kind` cluster)

With Stage 5 deployed locally (`bash stages/stage5/scripts/apply.sh --mode helm --env dev`):

#### Inspect `ASKED` image vs. `RUNNING` `imageID` and pull policy

```bash
NS=apollo-airlines-apps
kubectl get pods -n "$NS" -l app=booking \
  -o custom-columns='POD:.metadata.name,NODE:.spec.nodeName,ASKED:.spec.containers[0].image,RUNNING:.status.containerStatuses[0].imageID'
kubectl get deploy booking -n "$NS" \
  -o custom-columns='NAME:.metadata.name,POLICY:.spec.template.spec.containers[0].imagePullPolicy'
```

Realistic output on a local `kind` cluster using `kind load`:

```text
POD                       NODE                 ASKED                     RUNNING
booking-7b8f6c9d4-xk4p2   kind-worker          apollo11/booking:latest   docker.io/library/import-2026-10-24@sha256:4a1e8c...

NAME      POLICY
booking   IfNotPresent
```

#### Break: force `imagePullPolicy: Always` on a `kind load`ed image

Patch `booking` so `kubelet` ignores the locally loaded image and queries Docker Hub for `docker.io/apollo11/booking:latest`:

```bash
kubectl patch deploy booking -n "$NS" --type='json' \
  -p='[{"op":"replace","path":"/spec/template/spec/containers/0/imagePullPolicy","value":"Always"}]'
kubectl get pods -n "$NS" -l app=booking
kubectl describe pod -n "$NS" -l app=booking | tail -n 10
```

```text
NAME                       READY   STATUS             RESTARTS   AGE
booking-5c9d7b6f8-m2q7r    0/1     ImagePullBackOff   0          25s
booking-7b8f6c9d4-xk4p2    1/1     Running            0          6m

Events:
  Warning  Failed     12s (x2 over 25s)  kubelet  Failed to pull image "apollo11/booking:latest": rpc error: code = Unknown desc = failed to pull and unpack image "docker.io/apollo11/booking:latest": pull access denied, repository does not exist or may require authorization
  Warning  Failed     12s (x2 over 25s)  kubelet  Error: ErrImagePull
  Normal   BackOff    1s  (x2 over 24s)  kubelet  BackOff pulling image "apollo11/booking:latest"
```

Notice that `booking-7b8f6c9d4-xk4p2` stays `1/1 Running` while the new ReplicaSet Pod fails in `ErrImagePull`/`ImagePullBackOff`.

#### Recover & Prove Behavior

Restore `imagePullPolicy: IfNotPresent`, wait for rollout completion, and verify live service health:

```bash
kubectl patch deploy booking -n "$NS" --type='json' \
  -p='[{"op":"replace","path":"/spec/template/spec/containers/0/imagePullPolicy","value":"IfNotPresent"}]'
kubectl rollout status deploy/booking -n "$NS" --timeout=90s
kubectl exec -n "$NS" deploy/search -- wget -qO- -T 5 http://booking:8082/healthz/ready
```

```text
deployment "booking" successfully rolled out
{"status":"ready"}
```

## Troubleshooting and failure modes

| Symptom | Root cause | Diagnostic command | Fix |
|---|---|---|---|
| `ErrImagePull` (`pull access denied`) on local `apollo11/*:latest` | `imagePullPolicy: Always` caused `kubelet` to query Docker Hub instead of using `kind load`ed image | `kubectl describe pod <pod> -n apollo-airlines-apps` | Set `imagePullPolicy: IfNotPresent` for `kind load` images, or point to `ghcr.io/darshan-raul/apollo11/stage5/*` with a published tag. |
| Two Pods with identical `image:` tag show different behavior across nodes | Mutable `:latest` tag + `IfNotPresent` cached an older image on one node | `kubectl get pods -n apollo-airlines-apps -o custom-columns='POD:.metadata.name,NODE:.spec.nodeName,IMAGEID:.status.containerStatuses[0].imageID'` | Deploy immutable `sha-<commit>` tags or digests, or use `imagePullPolicy: Always` on registry images. |
| Stage 6 or Stage 7 Pod lacks `/metrics`, OTEL, or Redis cache after `apply.sh --skip-build` | Local `build-images.sh` tags all stages as `apollo11/<svc>:latest`; `--skip-build` reused the previous stage's image | `kubectl exec -n apollo-airlines-apps deploy/search -- wget -qO- http://localhost:8083/metrics \| head -n 5` | Never use `--skip-build` when changing stages; rebuild with the target stage's `build-images.sh` (e.g., `stages/stage6/scripts/build-images.sh`). |
| `test/ci.sh` exits 1 immediately on Helm version | Local Helm is v3.x, which renders different whitespace than `overlays/base/generated.yaml` | `helm version --short` | Install Helm `v4.3.1+` matching `.github/workflows/main.yml`. |
| Trivy CI job exits 1 (`CRITICAL,HIGH`) | Base image or Go/Python/Node dependency has a fixable `HIGH` or `CRITICAL` CVE | Inspect the `Scan image with Trivy` table in GitHub Actions logs | Update the base image / `go.mod` / `package-lock.json` / `requirements.txt` and re-run CI. |
| `CreateContainerConfigError` / `container has runAsNonRoot and image will run as root` | Dockerfile `USER` is missing or uses a username string instead of a numeric UID | `python3 -m unittest discover -s test/review -v` | Set numeric `USER 10001:10001` (backends) or `USER 101:101` (NGINX frontend). |

## Common misconceptions

- **"Passing `bash test/ci.sh` or green PR CI means GHCR has new images."** PR builds never run the `publish` job; only pushes to `main` or `v*` tags push images to GHCR.
- **"`imagePullPolicy: Always` re-downloads every megabyte on every Pod restart."** `Always` queries the registry manifest digest first and downloads only layers missing from the node's `containerd` store.
- **"A passing Trivy scan means the image has zero CVEs."** Apollo sets `ignore-unfixed: true` and `severity: 'CRITICAL,HIGH'`; unfixed and `MEDIUM`/`LOW` vulnerabilities do not fail the gate.
- **"Rebuilding per environment is safer than promoting one image."** Rebuilding `prod` separately can pull different upstream `apk` or `pip` packages than `staging` tested.

## Check your understanding

<details>
<summary>1. Why does Apollo's <code>publish</code> job in <code>.github/workflows/main.yml</code> run <code>docker save</code> in <code>build</code> and <code>docker load</code> in <code>publish</code> instead of running <code>docker build</code> again?</summary>

Rebuilding in `publish` could pick up newly published Alpine/Python/Node patches after Trivy ran, breaking the link between the scanned image and the published image. Transferring the saved tarball guarantees the pushed bytes are identical to the scanned bytes.
</details>

<details>
<summary>2. Why does <code>test/review/test_images.py</code> require a numeric <code>USER 10001:10001</code> rather than <code>USER apollo</code>?</summary>

When a Pod enforces `runAsNonRoot: true`, `kubelet` verifies the container's UID from image metadata before starting the container without parsing `/etc/passwd`. A non-numeric username causes `kubelet` to reject the Pod with `CreateContainerConfigError`.
</details>

<details>
<summary>3. Why does <code>apply.sh --skip-build</code> break when switching from Stage 5 to Stage 6 on the same cluster?</summary>

Local builds via `build-images.sh` for Stages 5, 6, and 7 all default to `apollo11/<service>:latest`. Passing `--skip-build` to `apply.sh` skips calling Stage 6's `build-images.sh` and leaves Stage 5 images inside `kind`'s `containerd`, so Stage 6 workloads run binaries without Stage 6's `/metrics` or OpenTelemetry instrumentation. Always rebuild with the target stage's `build-images.sh` (or omit `--skip-build`) when switching stages.
</details>

<details>
<summary>4. You deploy <code>apollo11/booking:latest</code> with <code>kind load</code> and change <code>imagePullPolicy</code> to <code>Always</code>. Why does the new Pod hit <code>ErrImagePull</code> even though the image is already on the node?</summary>

`Always` forces `kubelet` to contact the registry (`docker.io/apollo11/booking:latest`) to verify the tag's digest. Because `apollo11/booking:latest` was only loaded locally via `kind load` and does not exist in Docker Hub, the pull fails.
</details>

<details>
<summary>5. Which GHCR tags exist from hosted run <code>40009537140</code>, and what must happen before <code>values-prod.yaml</code>'s default <code>:v1.0.0</code> tag resolves from GHCR?</summary>

Run `40009537140` published all 18 Stage 5–7 packages under `sha-<commit>` (`sha-6bc371b`) and `latest`. The `v1.0.0` tag requires pushing a Git `v1.0.0` tag (or overriding `image.tag` to a published `sha-<commit>`).
</details>

## Where this leads

CI now delivers scanned, traceable container images to GHCR, and Helm/Kustomize produce deterministic YAML. Someone—or something—still has to reconcile Git state and registry references into live cluster environments continuously without handing cluster admin credentials to CI. The next chapter—[GitOps and ownership](./gitops-and-ownership)—moves reconciliation inside the cluster with Argo CD.

## Official references

- [Kubernetes Documentation: Images (`imagePullPolicy`, Digests, `runAsNonRoot`)](https://kubernetes.io/docs/concepts/containers/images/)
- [GitHub Actions Documentation: Publishing Docker Images to GHCR](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry)
- [Aqua Security Trivy Documentation: Container Image Scanning](https://trivy.dev/latest/)

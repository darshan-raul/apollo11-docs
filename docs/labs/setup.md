---
title: "Prepare Your Launchpad"
---

# Prepare your launchpad

:::info[Page type · optional lab setup]
Use this page only for the hands-on route. The required chapters do not depend
on a local Docker or Kubernetes environment.
:::

- Labs are disposable: dedicated Apollo11 clone, local `kind` cluster, tear down at the end.

## Tools

| Tool | Needed for | Managed by `mise.toml`? |
|---|---|---|
| Git, Docker (+ Compose v2), curl, `jq` | Launchpad onward | Checked by `prep.sh` (Docker/Git/curl by OS; `jq` via `mise.toml`) |
| `kubectl`, `kind`, `helm`, `kustomize` | Ignition onward | Yes (`latest`) |
| `k9s` | [Flight deck](../flight-deck/k9s) after Stage 1, then any stage (optional) | Yes (`latest`) |
| Headlamp desktop app | [Flight deck](../flight-deck/headlamp) after Stage 1, then any stage (optional) | No (not installed by `prep.sh`) |
| `argocd` | Stages 5–7 GitOps demos | Yes (`latest`) |
| `gh` (GitHub CLI) | Stage 5 CI inspection and fork pipeline ([Operate GitHub Actions](../operate/github-actions.md)), optional | No (`mise use -g gh` or cli.github.com) |
| `actionlint` | Linting workflow edits on your fork, optional | No (`mise use -g actionlint`) |
| `k6` | Stage 7 load testing | Yes (`latest`) |
| `trivy` | Stage 5/8 vulnerability scanning | Yes (`latest`) |
| `task`, `k3d`, `minikube` | Task runner and alternative local clusters | Yes (`latest`) |
| `go`, `promtool`, `shellcheck`, `yq` | Local CI (`test/ci.sh`) and Stage 6 rule fixtures | Yes (pinned: Go `1.27.3`, promtool `3.15.0`, shellcheck `0.11.0`, yq `4.54.1`) |
| `amtool` | Stage 6 Alertmanager routing tests and silences ([Operate alerting](../operate/alerting.md)), optional | No: the Alertmanager image ships it, so `kubectl -n apollo-observability exec deploy/alertmanager -- amtool …` needs no install |
| Bash 4+, Python 3 / PyYAML, OpenSSL | Stage 2–7 TLS scripts, Stage 6–7 trace checks, `test/ci.sh` | No (OS package manager) |
| `awscli`, `terraform` | Optional AWS/EKS track (`stages/eks`) | On demand (`mise use -g awscli terraform`) |
| Node 20+ / npm | Running this docs site only | No |

- `k6` is resolved from `Apollo11/mise.toml`, so run it from inside the `Apollo11` directory (outside it the mise shim reports "No version is set for shim: k6"). Check with `k6 version`; the course pages were checked against `v2.3.0`.
- Windows: use WSL2 consistently.
- macOS includes Bash 3.2, which cannot run the trace verifier's `mapfile`. Install Bash 4+ with your package manager and check `bash --version` before Stage 6. `prep.sh` does not install Bash, Python, or OpenSSL.

### Host sizing and cluster topology

Resource requirements scale across the stages (see `Apollo11/README.md`):

| Stage range | Cluster / topology | Min / Rec RAM | Min / Rec CPU | `kind-apollo11-dev` (1-node) notes |
|---|---|---|---|---|
| Launchpad – Stage 3 | Compose or `kind-apollo11` / `kind-apollo11-dev` | 2–3 GB / 4 GB | 2 / 4 cores | Full support (Stage 3 multi-worker PV pinning proof uses 3-node `kind-apollo11`) |
| Stage 4 | 3-node `kind-apollo11` | 4 GB / 6 GB | 4 / 6 cores | **Partial**: `apply.sh` runs on 1 node, but worker-taint, `topologySpreadConstraints`, and drain labs need 3-node `kind-apollo11` |
| Stage 5 | `kind-apollo11` or `kind-apollo11-dev` | 4 GB / 6 GB (`dev`) | 4 / 6 cores | `dev` runs on 1 node (`1.3` CPU / `1.7 GiB` RAM); optional Argo CD Substage 5B converges on 6 cores / 16 GB |
| Stage 6 | `kind-apollo11` or `kind-apollo11-dev` | 8 GB / 16 GB | 4 / 6 cores (quiet host) | `dev` supported; pass `--without-observability` to cut from 18+ pods to the 10-pod baseline |
| Stage 7 | 3-node `kind-apollo11` | 8 GB / 16 GB (`>= 4 GiB` free headroom) | 4 / 6 cores (quiet host) | **Partial**: `--env dev` runs on 1 node (`--with-vpa` adds `Off`-mode VPA), but `scaling-lab.sh` and `DoNotSchedule` spread need `>= 2` workers |

- **Docker Desktop (macOS/Windows):** kind nodes run inside the Docker Desktop VM, so the VM's memory, CPU and disk limits (**Settings → Resources**), not the host's totals, are the real ceiling. Raise them to at least the "Rec" column above.
- Keep ~20 GB free disk for container images, kind nodes, and build caches. `docker system df` shows what is using it; see [Reclaim disk without losing data](../operate/docker-and-compose.md#task-12-reclaim-disk-without-losing-data).
- For Stages 6–7, use a quiet host and avoid concurrent `docker build` jobs during load measurements (host load above 30 caused startup timeouts on a 6-core / 16 GB test host).

## Prepare the verified workspace

Install Git and Docker with Compose v2 first:
[Docker Engine](https://docs.docker.com/engine/install/) on Linux, or
[Docker Desktop](https://docs.docker.com/desktop/) on macOS/Windows with WSL2.
Start the Docker daemon and verify `docker ps` succeeds.

:::tip[Linux: Docker daemon or socket permission denied]
If `docker ps` fails with `Cannot connect to the Docker daemon` or `permission denied while trying to connect to the Docker daemon socket`, enable the daemon and add your user to the `docker` group:

```bash
sudo systemctl enable --now docker
sudo usermod -aG docker "$USER"
newgrp docker            # or log out and back in for all shells
docker ps                # confirm an empty table or running containers, no error
```
:::

From the directory where you keep projects, run:

```bash
git clone https://github.com/darshan-raul/Apollo11.git
cd Apollo11
git checkout 18c887e6c2dde6f86cccc521686c636d0e3c3f34
git status --short       # expect empty
git rev-parse HEAD       # expect 18c887e6c2dde6f86cccc521686c636d0e3c3f34
```

```text
HEAD is now at 18c887e ...
18c887e6c2dde6f86cccc521686c636d0e3c3f34
```

- A detached-HEAD message is expected.
- Different revision? Paths, namespaces, and output will differ. Record the hash with your results.
- Run every lab from the repo root.

## Install the tools with the bootstrap script

Continue from the pinned repository root; it contains
[`prep.sh`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/prep.sh)
and [`mise.toml`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/mise.toml):

```bash
./prep.sh
exec "$SHELL"        # reload your shell; continue in the Apollo11 root
./prep.sh --verify
k9s version
```

`prep.sh` installs `mise`, activates it in your shell profile, and installs the tools from `mise.toml` into your global `mise` configuration:
- **12 CLI tools follow `"latest"`:** `kubectl`, `kind`, `helm`, `jq`, `kustomize`, `k9s`, `argocd`, `k6`, `trivy`, `task`, `k3d`, and `minikube`. Record actual versions with your results (`k9s version`, `kubectl version --client`).
- **Helm major version:** the course assumes **Helm 4** (`helm version` prints `v4.x`; CI pins `v4.3.1`). On Helm 3, use `--atomic` instead of `--rollback-on-failure`, expect client-side apply instead of server-side apply conflicts, and do not regenerate `overlays/base/generated.yaml` (Helm 3 emits different whitespace and `test/generated.py --check` fails).
- **4 CI and validation tools are pinned in `mise.toml`:** `go = "1.27.3"`, `promtool = "3.15.0"`, `shellcheck = "0.11.0"`, and `yq = "4.54.1"`. *(Hosted GitHub Actions CI in `.github/workflows/main.yml` additionally pins `Helm v4.3.1`, `kubectl v1.37.1`, and `Trivy v0.75.0` per `docs/ci-images.md`.)*
- **Not managed by `mise.toml`:** Docker Engine / Docker Desktop (must be installed separately), Python 3 / PyYAML, Bash 4+, and OpenSSL. AWS CLI and Terraform are optional and installed on demand (`mise use -g awscli terraform`).

Prefer your own package manager? Install the tools in the table above, then check them directly:

```bash
git --version && docker --version && docker compose version && docker ps
kind version && kubectl version --client && helm version && jq --version && k6 version
```

Each should print a version and `docker ps` must succeed. Before Stage 2, read [Local Gateway and browser access](./local-access) for native Linux versus Docker Desktop routing and certificate trust.

## Know the stage boundary

- Each stage is a snapshot, not a patch on the previous one. Confirm directory, cluster, and namespace before each stage.

| Part of journey | Primary application namespace | Extra namespaces |
| --- | --- | --- |
| Launchpad | Docker Compose; no namespace | None |
| Ignition | `default` (no namespace flag) | `kube-system` |
| Stage 1 (Liftoff) | `apollo-airlines` | `kube-system` |
| Networking onward (Stages 2–5) | `apollo-airlines-apps` | `apollo-airlines-ui`; `metallb-system`, `envoy-gateway-system` (plus `argocd` in 5B) |
| Observability (Stage 6) | `apollo-airlines-apps` | `apollo-observability`, `apollo-airlines-ui`, `metallb-system`, `envoy-gateway-system` |
| Scaling (Stage 7) | `apollo-airlines-apps` | `apollo-observability`, `apollo-airlines-ui`, `metallb-system`, `envoy-gateway-system` |

- The stage page wins if it names a more specific boundary.
- **Clean up between stages:** Before starting another stage, run the current stage's `scripts/teardown.sh` (pass `--purge` in Stages 5–7 to delete StatefulSet PVCs) and confirm its namespaces and PVCs are gone.
- **Rebuild images when switching stages:** Stages 1–7 all reuse the local tag `apollo11/<service>:latest`. **Never pass `--skip-build` on your first run in a new stage** (`docs/ci-images.md`), or the cluster will keep running stale `VITE_*` URLs or omit Stage 6 OpenTelemetry / Stage 7 Redis cache features.

## The `learner-work` Author-Before-Bootstrap labs

`Apollo11` ships tracked Author-Before-Bootstrap labs under `learner-work/` so you write and validate core manifests before running each stage's `apply.sh` script. Per `.gitignore`, `learner-work/EVIDENCE_TEMPLATE.md` and `learner-work/stage{1,3,4,5,6,7}/{README.md,starter/,solution/,check.sh}` are committed in Git, while your working directories (`learner-work/stage*/work/` and scratch folders like `learner-work/ignition/`) are git-ignored. *(Stage 2 has no `learner-work/stage2/` directory.)*

| Directory | What you author before running `apply.sh` |
|---|---|
| `learner-work/launchpad/` | *(Not yet in `Apollo11`: absent at the pin and on `main` as of 2026-12-11)* Containerise `search` (`Dockerfile`, `.dockerignore`, `compose.yaml`) for [Operate Docker & Compose Task 1](../operate/docker-and-compose.md#task-1-containerise-search-from-scratch) |
| `learner-work/stage1/` | `booking-cm.yaml`, `booking-dep.yaml`, and `ClusterIP` `booking-svc.yaml`. The objects reuse the live names (`booking`, `booking-config`), so run them next to the real airline with the Kustomize overlay in [Stage 1: Practice before bootstrapping](../stage-1#run-your-manifests-next-to-the-real-booking-after-step-2) |
| `learner-work/stage3/` | Convert `booking-db` from `Deployment` + `emptyDir` to `StatefulSet` + `volumeClaimTemplates` + headless `Service` |
| `learner-work/stage4/` | Upgrade `booking-dep.yaml` (`/healthz/{startup,live,ready}`, Guaranteed QoS, `preStop`, `terminationGracePeriodSeconds: 30`) + author `booking-pdb.yaml` |
| `learner-work/stage5/` | Helm `values.yaml`, `_helpers.tpl`, `booking.yaml`, `values.schema.json` + Kustomize `overlays/prod/` patch |
| `learner-work/stage6/` | `ServiceMonitor`, `PrometheusRule`, and `promtool test rules` (`rules_test.yaml`) for `flight` |
| `learner-work/stage7/` | `autoscaling/v2` `HorizontalPodAutoscaler` (`search-hpa.yaml`) |

Typical Author-Before-Bootstrap workflow (example for Stage 1):

```bash
mkdir -p learner-work/stage1/work
cp -r learner-work/stage1/starter/* learner-work/stage1/work/
# Inspect fields from the API schema before editing:
kubectl explain deployment.spec.template.spec.containers.ports
# Edit files in learner-work/stage1/work/, then run offline validation:
bash learner-work/stage1/check.sh
# Optional: compare against the reference solution:
bash learner-work/stage1/check.sh --solution
```

When recording a Break/Recover experiment or fault drill, copy `learner-work/EVIDENCE_TEMPLATE.md` into `learner-work/stageN/work/<lab>.md` to document the 5-Rung Evidence Ladder (`Status -> Events -> Detail -> Logs -> Behavior`).

## Run the first preflight

```bash
kind get clusters
k3d cluster list 2>/dev/null; minikube profile list 2>/dev/null || true
kubectl config current-context
docker ps
# Launchpad ports (3000, 8080-8084)
docker ps --format '{{.Names}} {{.Ports}}' | grep -E ':(3000|808[0-4])->' || true
ss -ltn 2>/dev/null | grep -E ':(3000|808[0-4])\s' || true          # Linux: any listener, Docker or not
# macOS: lsof -nP -iTCP -sTCP:LISTEN | grep -E ':(3000|808[0-4]) ' || true

# kind ports: API server 6443, NodePorts 30080-30084 and 30443 (stages/ignition/kind-config.yaml)
docker ps --format '{{.Names}} {{.Ports}}' | grep -E ':(6443|3008[0-4]|30443)->' || true
ss -ltn 2>/dev/null | grep -E ':(6443|3008[0-4]|30443)\b' || true    # macOS: lsof -iTCP:6443 -sTCP:LISTEN
```

- No clusters listed is fine. An old `apollo11` cluster: inspect it or delete it deliberately.
- Any other kind, k3d or minikube cluster (both are installed by `mise.toml`) can hold 6443 or the NodePorts and make `kind create cluster` fail with `port is already allocated`. Stop or delete it first, or note it so you recognise the error.
- Port commands print nothing: the Launchpad and kind ports are free. Output means something holds them: the `docker ps` lines find containers, and `ss`/`lsof` also find host processes such as a local dev server on 3000 or a Java app on 8080. Identify the holder (`ss -ltnp 'sport = :8080'`, `lsof -nP -iTCP:8080 -sTCP:LISTEN`, or an existing `apollo11` cluster holding kind ports) before stopping it. See [Operate kind clusters: Break and fix](../operate/kind-operations.md#break-and-fix).
- `apply` success = API accepted the objects. It says nothing about scheduling, endpoints, telemetry, or bookings.

## Order of stages

- [Launchpad](../launchpad) (Docker Compose) → [Ignition](../ignition) (kind) → Stages 1–7.
- Each stage names its own start state and cleanup. Do not mix commands across snapshots.

## When a command fails

Check in order:

1. `git rev-parse HEAD` is `18c887e6c2dde6f86cccc521686c636d0e3c3f34`.
2. `pwd` is the repo root.
3. `kubectl config current-context` is `kind-apollo11` (or `kind-apollo11-dev` for single-node labs).
4. `kubectl get namespaces` shows the stage's namespace.
5. The walkthrough's "When something looks wrong" table.

| Symptom | Usually |
|---|---|
| `NotFound` | Wrong stage or namespace |
| `connection refused` | Wrong address, or listener not ready |
| `Pending`, timeouts | Read events and conditions; do not re-apply blindly |

More: [Troubleshooting](../troubleshooting).

## Revision and verification boundary

- Documentation source revision: `18c887e6c2dde6f86cccc521686c636d0e3c3f34`. Includes Stage 1 `ClusterIP` alignment, Stage 2 `08`/`09` `HTTPRoute`s and `fault-drill.sh`, Stage 3 `pg-backup` CronJob and `wait-for-booking-db`, Stage 4 `LimitRange`/`ResourceQuota` and `fault-drill.sh`, Stage 5 `release-lab.sh`/`compare-lab.sh` and passing GHCR CI publication, Stage 6 `fault-drill.sh` and `SIGNALS.md`, `mise.toml` CI tool pins, `learner-work/` Author-Before-Bootstrap labs, `docs/maintainers/` relocation, and pruned legacy Stage 9–11 scaffolding. See [mission status](../status) for exact live evidence and remaining verification gaps.
- Before each stage: `git rev-parse HEAD` matches and `git status --short` is clean.

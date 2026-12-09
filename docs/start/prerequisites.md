---
title: "Mission Briefing — Before You Board"
sidebar_label: Before You Board
description: "Prerequisites, the two-repository layout (apollo11-docs and Apollo11), Docker and mise toolchain boundaries, and verification before starting Launchpad."
---

# Before you board

:::info[What you will learn]
- Confirm the minimal background required before starting (just basic terminal commands and HTTP).
- Understand the two-repository split (`apollo11-docs` for reading vs. `Apollo11` for running labs).
- Follow a simple 3-step setup if you want to run the hands-on `kind` labs (optional if you are reading only).
:::

## Assumed knowledge

- Run commands in a terminal (`cd`, `ls`, `cat`).
- Know that a browser sends HTTP requests to a server.
- Nothing else. Containers, YAML, DNS, storage, and signals are taught when needed.

:::tip[Just reading?]
You don't need Docker or any local setup to read the concepts and walkthroughs — skip straight to [How this course works](./how-to-use-this-course).
:::

## Two repositories

| Repo | Contains | Use it to |
|---|---|---|
| `apollo11-docs` | This site | Learn the concepts and follow the walkthroughs |
| `Apollo11` | App source, Dockerfiles, `stages/` manifests & scripts, `learner-work/` Author-Before-Bootstrap labs, `prep.sh`, `mise.toml` | Read the real code/YAML, author exercises in `learner-work/`, and run scripts |

## Setup for the hands-on route

Three steps get your machine ready to run Launchpad through Stage 7:

1. **Install Docker:** Install Docker Engine (Linux) or Docker Desktop (macOS / Windows + WSL2) with Compose v2, and confirm `docker ps` succeeds.
2. **Clone `Apollo11` and verify tools:** Follow [Prepare your launchpad](../labs/setup#prepare-the-verified-workspace) to check out the pinned course revision and run `./prep.sh --verify` from the `Apollo11` repo root.
3. **Check host access before Stage 2:** Review [Local Gateway access](../labs/local-access) — Docker Desktop routes to `kind` differently from native Linux.

<details>
<summary>Toolchain details (`mise.toml` binaries &amp; repo layout)</summary>

- **Why Docker is separate:** `mise.toml` explicitly excludes Docker because Docker requires a daemon. Confirm `docker ps` succeeds before running `./prep.sh`.
- **Toolchain pins in `mise.toml`:** `mise.toml` installs 12 cluster/CLI tools at `latest` (`kubectl`, `kind`, `helm`, `jq`, `kustomize`, `k9s`, `argocd`, `k6`, `trivy`, `task`, `k3d`, `minikube`) and **4 pinned CI/validation tools** (`go = "1.27.3"`, `promtool = "3.15.0"`, `shellcheck = "0.11.0"`, `yq = "4.54.1"`). Optional `awscli` and `terraform` are commented out.
- **Verify every dependency:** Run `./prep.sh --verify` from the `Apollo11` repo root to check `git`, `curl`, `docker`, `docker compose version`, `docker ps`, and every binary in `mise.toml`.
- **Working directories:** Run every walkthrough from the `Apollo11` repo root. Stage manifests and scripts live under `stages/`, while hands-on YAML authoring labs (`stage1`, `stage3`–`stage7`) and `EVIDENCE_TEMPLATE.md` live under `learner-work/`.

</details>

<details>
<summary>Optional: `apollo` helper CLI (advanced / requires `main`)</summary>

Prefer one command for host checks, workspace syncing, multi-node `kind` lifecycle, and clean stage transitions while still seeing every real `git`, `kind`, and stage script invocation? Install `apollo` from the `Apollo11` repo.

:::note[Requires commit `6cf135f` or newer (`main`)]
The pinned course baseline (`18c887e6c2dde6f86cccc521686c636d0e3c3f34`) does **not** include `cli/`—on that checkout, run `./prep.sh`, `kind`, and each stage's `scripts/*.sh` directly. `cli/` was added in commit `6cf135f` on `main`.
:::

To build `apollo`, use a separate worktree on `main` so your lab checkout stays on the pinned commit the walkthroughs quote:

```bash
cd Apollo11
git worktree add ../Apollo11-cli main   # cli/ requires commit 6cf135f or newer
cd ../Apollo11-cli/cli && make install  # builds & installs ~/.local/bin/apollo
```

Checking out `main` in your lab clone also works, but moves every stage folder off the pin.

Every `apollo` subcommand echoes each underlying command it executes (`→ ...`), and accepts `--dry-run` to preview without mutating anything:

```bash
apollo doctor                # Check Docker, RAM, tools, kind ports, and /etc/hosts
apollo init                  # Link or clone Apollo11 (pass --prep to run ./prep.sh)
apollo cluster up            # Create kind cluster from stages/ignition/kind-config.yaml (--single for low RAM)
apollo stage list            # Inspect stages, capabilities, and interactive labs
apollo stage switch stage3   # Cleanly teardown active stage, then build + apply stage3
apollo stage verify stage3   # Run verification checks (--tls for TLS checks)
apollo status                # Show repo path, active stage, and cluster nodes
```

`apollo` is an optional fast path for setup and switching — keep using raw `kubectl`, `helm`, and the walkthroughs directly to inspect resources and build muscle memory.

What `apollo` does **not** do for Launchpad (as of `6cf135f`):

| Command | Launchpad behaviour |
|---|---|
| `apollo doctor` | Checks only the kind ports (`6443`, `30080`–`30084`, `30443`), not Launchpad's `3000` and `8080`–`8084`. Use the preflight in [Prepare your launchpad](../labs/setup#run-the-first-preflight) |
| `apollo stage up launchpad` / `stage switch launchpad` | Fails with "does not yet have an automated apply script". Run `docker compose up --build --wait -d` in `stages/launchpad` |
| `apollo stage switch <stage>` from Launchpad | Does not stop the Compose stack. Run `docker compose down` in `stages/launchpad` first |
| `apollo stage verify launchpad` | Works: it runs `stages/launchpad/scripts/verify.sh` |

</details>

## Learning loop used throughout

<FlowStepper
  title="How Every Apollo Stage Teaches Kubernetes"
  subtitle="Follow the four-step learning loop across each stage: feel the failure first, study the mechanism, verify on your cluster, then spot the next gap."
  viewBox="0 0 760 220"
  nodes={[
    {id: "brief", label: "1. Briefing", sublabel: "What hurts now", x: 115, y: 60, width: 170, height: 64, tone: "warn"},
    {id: "chapters", label: "2. Chapters", sublabel: "The concepts", x: 645, y: 60, width: 170, height: 64, tone: "control"},
    {id: "walk", label: "3. Walkthrough", sublabel: "Run it, see why", x: 645, y: 165, width: 170, height: 64, tone: "workload"},
    {id: "missing", label: "4. Next Gap", sublabel: "What is still missing", x: 115, y: 165, width: 170, height: 64, tone: "danger"},
  ]}
  edges={[
    {id: "e1", from: "brief", to: "chapters", label: "Why it breaks", tone: "warn"},
    {id: "e2", from: "chapters", to: "walk", label: "Apply & observe", tone: "control"},
    {id: "e3", from: "walk", to: "missing", label: "Spot new trade-off", tone: "workload"},
    {id: "e4", from: "missing", to: "brief", label: "Next stage opens", dashed: true, tone: "danger"},
  ]}
  steps={[
    {
      title: "1. Start with what hurts now",
      badge: "Mission Briefing",
      description: "Inspect the live limitation in Apollo's current deployment before adding any new YAML.",
      activeNodes: ["brief"],
      activeEdges: ["e1"],
    },
    {
      title: "2. Learn the underlying mechanism",
      badge: "Concept Chapters",
      description: "Read the focused concept chapters that explain how Kubernetes objects, controllers, or networking solve that limitation.",
      activeNodes: ["chapters"],
      activeEdges: ["e2"],
    },
    {
      title: "3. Execute and observe the diff",
      badge: "Live Walkthrough",
      description: "Deploy the stage onto your kind cluster and prove the new behavior with kubectl and HTTP checks.",
      activeNodes: ["walk"],
      activeEdges: ["e3"],
    },
    {
      title: "4. Identify what is still missing",
      badge: "Repeat for next stage",
      description: "Every solved problem exposes the next production boundary (for example, stateless Pods work, so database state now needs a PVC), launching the next stage.",
      activeNodes: ["missing", "brief"],
      activeEdges: ["e4"],
    },
  ]}
/>

- Every stage starts from a limit of the previous one, and ends by naming the next one.
- Read each step's **Why this way** and **Compared with** bullets. They matter more than the commands.

Next: [How this course works](./how-to-use-this-course).

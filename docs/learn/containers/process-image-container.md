---
title: Process, image, and container
description: "How OCI images, OverlayFS layers, Linux namespaces, cgroups v2, and container lifecycle states work under the hood on Apollo's booking service."
---

# Process, image, and container

*Launchpad*

:::info[What you will learn]
- Separate an **image** (immutable OCI layers and config), a **container** (runtime metadata plus a private OverlayFS writable layer), and a **process** (live OS execution state in RAM).
- Identify the Linux kernel primitives behind a container: seven **namespaces** (`/proc/<pid>/ns/*`) and **cgroups v2** resource limits (`/sys/fs/cgroup/`).
- Predict what survives `docker compose stop`, `docker compose rm`, and `docker build`, and why rebuilding an image leaves existing containers on the old digest.
- Inspect, break, and recover Apollo's `booking` container and diagnose `Exited (137)` versus stale-image failures.
:::

## Why identical application code breaks across machines

A compiled or interpreted program never runs in a vacuum. Apollo's `identity` service needs Python 3.12, `fastapi`, `uvicorn`, `psycopg2`, and system CA certificates; `booking` needs `ca-certificates` and a Linux `amd64`/`arm64` runtime environment; `frontend` needs NGINX with matching configuration paths. When one laptop has Python 3.11, another has macOS system libraries, and a server lacks `ca-certificates`, the same source tree produces three different behaviors.

<ArchitectureCanvas
  title="Why 'Works on My Machine' Happens Without Container Images"
  subtitle="Identical application source runs differently when each host provides its own language runtime, shared libraries, and OS rootfs."
  zones={[
    {
      id: "laptop-you",
      title: "Your laptop",
      subtitle: "Linux / Docker VM",
      tone: "worker",
      items: [
        {
          id: "you-app",
          name: "App + Python 3.12",
          badge: "Passes",
          sublabel: "libssl 3.0 · CA bundle",
          tone: "workload",
          detail: "Matches local dependencies; TLS and bytecode target succeed as developed.",
        },
      ],
    },
    {
      id: "laptop-peer",
      title: "Teammate laptop",
      subtitle: "Ubuntu 22.04",
      tone: "warn",
      items: [
        {
          id: "peer-app",
          name: "App + Python 3.11",
          badge: "Version drift",
          sublabel: "libssl 1.1",
          tone: "warn",
          detail: "Older Python standard library & libssl 1.1 surface subtle compatibility bugs.",
        },
      ],
    },
    {
      id: "prod-server",
      title: "Target server",
      subtitle: "Debian 12 host",
      tone: "warn",
      items: [
        {
          id: "srv-app",
          name: "App + missing runtime",
          badge: "Broken on boot",
          sublabel: "libssl 3.0 · runtime absent",
          tone: "danger",
          detail: "Missing expected interpreter or system CA package causes immediate startup failure.",
        },
      ],
    },
  ]}
/>

Containers solve dependency drift by packaging the user-space filesystem (binaries, shared libraries, certificates, default entrypoint) into one immutable **image** and executing it on a shared Linux kernel inside kernel-enforced boundaries. Early confusion happens when three distinct concepts get called "the container": the **image** on disk, the **container** object + writable filesystem layer, and the **process** running in RAM.

## Process, image, and container: three separate artifacts

An OCI-compliant container image (such as `apollo11/booking:latest`) consists of three stored artifacts:

1. **Compressed read-only layer tarballs:** Each filesystem-mutating instruction in a `Dockerfile` (`FROM`, `RUN`, `COPY`) produces an immutable layer identified by a content-addressable `sha256` digest.
2. **Image config JSON:** Records runtime defaults (`Cmd`, `Entrypoint`, `Env`, `User`, `WorkingDir`, `ExposedPorts`) and the ordered list of layer `diff_ids`.
3. **Image manifest:** Binds the config JSON and layer blobs together under a single immutable manifest digest (`sha256:...`).

When Docker (`containerd` + `runc`) creates a container from that image, it does **not** copy the image layers. Instead, the kernel mounts an **OverlayFS** union filesystem combining:

- **`lowerdir`:** The stacked, read-only image layers (shared across every container started from that image).
- **`upperdir`:** One empty, private writable directory allocated for this specific container.
- **`workdir`:** An internal scratch directory required by OverlayFS for atomic file moves.
- **`merged`:** The unified directory tree mounted as `/` inside the container.

<LayerStack
  title="OverlayFS Union Mount: Shared Image Layers + Private Container upperdir"
  subtitle="Docker does not copy image files when creating containers—all containers share lowerdir layers and write only to their own upperdir."
  direction="top-down"
  layers={[
    {
      id: "upper",
      name: "Container Writable Layer (upperdir)",
      badge: "Per-container · RW",
      sublabel: "Copy-on-write edits + whiteout markers",
      tone: "warn",
      items: ["Container A upperdir", "Container B upperdir"],
      detail: "Reads check upperdir first, then fall through to lowerdir. Modifying an image file copies it into upperdir; deleting an image file creates a zero-byte whiteout marker. Deleted permanently on docker rm."
    },
    {
      id: "l3",
      name: "Image Layer 3 · Application Binary",
      badge: "Read-only (lowerdir)",
      sublabel: "COPY --from=builder /app/booking-service",
      tone: "workload",
      detail: "Immutable application layer built from Go/Python source. Rebuilding creates a new layer digest; existing containers stay bound to the old digest until recreated."
    },
    {
      id: "l2",
      name: "Image Layer 2 · Dependencies & Runtime User",
      badge: "Read-only (lowerdir)",
      sublabel: "ca-certificates + USER apollo",
      tone: "control",
      detail: "Intermediate layer shared across containers using the same base dependency stage."
    },
    {
      id: "l1",
      name: "Image Layer 1 · Base OS Rootfs",
      badge: "Read-only (lowerdir)",
      sublabel: "alpine:3.19 / python:3.12-slim",
      tone: "data",
      detail: "Stored once in containerd/Docker's content store regardless of whether 1 or 100 containers run from it."
    }
  ]}
/>

Reads traverse `upperdir` first, then `lowerdir` top-to-bottom. Writes go exclusively to `upperdir` (*copy-on-write*): modifying a file from the image copies it up into `upperdir`, and deleting an image file creates a zero-byte *whiteout* marker in `upperdir`. The shared image layers remain untouched.

| Artifact | Where it lives | What destroys it | What it does NOT do |
|---|---|---|---|
| **Image** | Local `containerd`/Docker content store or OCI registry | `docker rmi` / image prune | Does not execute code, allocate RAM, or auto-update running containers when rebuilt |
| **Container** | Runtime metadata + OverlayFS `upperdir` on host disk | `docker rm` / `docker compose down` | Does not guarantee a running process (`Created` and `Exited` containers still exist on disk) |
| **Process** | Host kernel process table, CPU registers, and RAM | Process exit, `SIGKILL`, or host reboot | Does not persist files written only to RAM/process heap or survive container removal |

## How the Linux kernel builds container isolation: namespaces and cgroups v2

A virtual machine emulates hardware through a hypervisor and boots a separate guest kernel per VM. A container runs no guest kernel: PID 1 inside `booking` is an ordinary Linux process scheduled by the **same host kernel** as every other container and host daemon.

<ComparisonView
  title="Virtual Machines vs. Linux Containers"
  subtitle="Containers run directly on the host Linux kernel—isolated by namespaces and cgroups v2 rather than a hypervisor and guest OS."
  left={{
    title: "Virtual Machines",
    badge: "Hardware Virtualization",
    tone: "warn",
    summary: "Each VM boots a complete guest kernel and OS on virtualized hardware via a hypervisor.",
    points: [
      {label: "Kernel boundary", value: "Separate guest kernel per VM (strongest isolation)"},
      {label: "Boot & footprint", value: "Seconds to minutes · GBs of RAM/disk per guest OS"},
      {label: "Process view", value: "Isolated inside guest kernel"}
    ],
    verdict: "Heavy per-instance kernel overhead; strong hardware boundary"
  }}
  right={{
    title: "Linux Containers",
    badge: "Shared Host Kernel",
    tone: "data",
    summary: "booking and flight are ordinary Linux processes scheduled by the same host kernel.",
    points: [
      {label: "Kernel boundary", value: "One shared host Linux kernel (namespaces + cgroups v2)"},
      {label: "Boot & footprint", value: "Milliseconds · shares host page cache and lowerdir layers"},
      {label: "Security note", value: "UID 0 inside container == UID 0 on host unless non-root USER is set"}
    ],
    verdict: "Near-native process speed; kernel isolation relies on non-root + seccomp + capabilities"
  }}
/>

The Linux kernel enforces two orthogonal boundaries around that process:

1. **Namespaces control visibility** (exposed under `/proc/<pid>/ns/` and inspectable with `lsns`):
   - `pid`: gives the container its own PID tree (`booking-service` sees itself as PID `1`, while the host kernel sees a normal host PID such as `41892`).
   - `net`: gives the container its own network interfaces (`lo`, `eth0`), routing table, IP address, and TCP/UDP port space.
   - `mnt`: scopes filesystem mount points to the container's OverlayFS `merged` root plus explicit volumes/tmpfs mounts.
   - `uts`: isolates hostname and domain name.
   - `ipc`: isolates System V IPC and POSIX message queues.
   - `cgroup`: hides host cgroup hierarchy paths outside the container's own cgroup subtree.
   - `user`: maps UIDs/GIDs if enabled (not enabled by default in standard Docker Engine/Compose—meaning UID `0` inside a container is UID `0` on the host kernel unless mapped or set to non-root).

2. **Control groups (cgroups v2) control resource consumption** (exposed under `/sys/fs/cgroup/`):
   - `memory.max` & `memory.current`: hard memory ceiling and current usage. Exceeding `memory.max` triggers the kernel OOM killer, terminating the process with `SIGKILL` (`Exit Code 137`).
   - `cpu.max`: CPU bandwidth quota per period (for example, `200000 100000` allows 2 CPU cores worth of time per 100ms).
   - `pids.max`: maximum number of processes/threads the container can fork, preventing fork bombs from exhausting host PIDs.

:::note[On macOS and Windows]
Linux namespaces and cgroups exist only in the Linux kernel. Docker Desktop runs a lightweight Linux VM transparently and runs every container inside that VM's kernel. All mechanics in this chapter apply identically inside that Linux VM.
:::

## Container lifecycle states: why rebuilding an image leaves old containers running

<FlowStepper
  title="Container Lifecycle States: Why Rebuilding an Image Leaves Old Containers Running"
  subtitle="Follow how a container binds to an immutable image sha256—and what survives docker stop vs. docker rm."
  viewBox="0 0 900 310"
  nodes={[
    {id: "img", label: "OCI Image", sublabel: "sha256:9d4f2c (immutable)", x: 20, y: 120, width: 164, height: 58, tone: "control"},
    {id: "created", label: "Created", sublabel: "upperdir allocated", x: 224, y: 120, width: 148, height: 58, tone: "edge"},
    {id: "running", label: "Running", sublabel: "PID 1 + namespaces + RAM", x: 420, y: 54, width: 184, height: 58, tone: "data"},
    {id: "exited", label: "Exited", sublabel: "RAM gone · upperdir kept", x: 420, y: 192, width: 184, height: 58, tone: "warn"},
    {id: "removed", label: "Removed", sublabel: "upperdir deleted · vols kept", x: 676, y: 192, width: 198, height: 58, tone: "danger"}
  ]}
  edges={[
    {id: "e1", from: "img", to: "created", label: "docker create"},
    {id: "e2", from: "created", to: "running", label: "docker start"},
    {id: "e3", from: "running", to: "exited", label: "stop / exit"},
    {id: "e4", from: "exited", to: "running", label: "docker start", dashed: true},
    {id: "e5", from: "exited", to: "removed", label: "docker rm"}
  ]}
  steps={[
    {
      badge: "Step 1 · Bind Digest",
      title: "docker create / run binds the container to a fixed image sha256",
      description: "Docker resolves apollo11/booking:latest to its immutable sha256 digest and allocates a writable OverlayFS upperdir. Rebuilding the tag later never mutates this container.",
      activeNodes: ["img", "created"],
      activeEdges: ["e1"]
    },
    {
      badge: "Step 2 · Running",
      title: "docker start launches PID 1 inside Linux namespaces + cgroups",
      description: "The container enters Running with isolated PID/network/mount namespaces. docker restart stops and starts PID 1 inside this same container and image digest.",
      activeNodes: ["created", "running"],
      activeEdges: ["e2"]
    },
    {
      badge: "Step 3 · Exited",
      title: "docker stop or crash clears RAM—but keeps upperdir on disk",
      description: "When PID 1 exits (or hits 137 OOMKilled), process memory vanishes, yet the container's OverlayFS writable upperdir remains intact until removed.",
      activeNodes: ["running", "exited"],
      activeEdges: ["e3"]
    },
    {
      badge: "Step 4 · Resume",
      title: "docker start can resume an Exited container with its upperdir",
      description: "Starting an Exited container spawns a new PID 1 against the same upperdir and same original image sha256—still ignoring any newer rebuilds.",
      activeNodes: ["exited", "running"],
      activeEdges: ["e4"]
    },
    {
      badge: "Step 5 · Removed",
      title: "docker rm deletes upperdir; image layers and volumes survive",
      description: "Removing the container deletes its writable upperdir permanently. Named volumes and read-only image layers stay on disk; recreating picks up the new build.",
      activeNodes: ["exited", "removed", "img"],
      activeEdges: ["e5"]
    }
  ]}
/>

When you create a container from `apollo11/booking:latest`, Docker resolves the tag to its immutable image ID (`sha256:...`) and binds the container to **that digest**. Rebuilding the image moves the tag `latest` to a new digest, leaving existing containers untouched:

- **`docker stop`** sends `SIGTERM` to PID 1 inside the container, waits for the grace period (10 seconds by default), and sends `SIGKILL` if PID 1 has not exited. Memory state vanishes, but the container enters `Exited` with its OverlayFS `upperdir` intact.
- **`docker rm`** (or `docker compose down`) removes the container metadata and destroys its OverlayFS `upperdir`. The underlying image and any external named volumes survive.

## Inspect, break, and recover on Apollo's booking container

<LabCard
  title="Inspect Image Layers, Trigger OOM Exit 137 & Recreate Container"
  badge="LAUNCHPAD LAB"
  directory="Apollo11/stages/launchpad"
  command="docker compose up -d && docker compose ps booking && docker inspect -f 'Image={{.Image}} PID={{.State.Pid}}' launchpad-booking-1"
  environment="Docker Engine + Compose v2"
  duration="15 min"
  verify="booking reports healthy and curl http://localhost:8082/readyz returns 200 OK."
  walkthroughTo="/docs/launchpad"
  walkthroughLabel="Open Launchpad walkthrough →"
/>

From `Apollo11/stages/launchpad/` with the Launchpad stack running (`docker compose up -d`):

### 1. Inspect the image digest, host PID, and OverlayFS mount

<TerminalOutput
  title="Inspect booking container image & PID"
  command={`cd stages/launchpad
docker compose ps booking
docker inspect -f 'Image={{.Image}} PID={{.State.Pid}} Driver={{.GraphDriver.Name}}' launchpad-booking-1
docker inspect -f '{{.GraphDriver.Data.UpperDir}}' launchpad-booking-1`}
  output={`NAME                  IMAGE               COMMAND                  SERVICE   STATUS                   PORTS
launchpad-booking-1   launchpad-booking   "/app/booking-service"   booking   Up 2 minutes (healthy)   0.0.0.0:8082->8082/tcp

Image=sha256:9d4f2c... PID=41892 Driver=overlay2
/var/lib/docker/overlay2/8c3e1b.../diff`}
/>

Verify the namespace boundary from the container versus the host kernel (on Linux, or inside the Docker Desktop VM):

```bash
docker compose exec booking ps -ef
lsns -p 41892   # Linux host: shows distinct mnt, uts, ipc, pid, net, cgroup namespaces
```

```text
PID   USER     TIME  COMMAND
    1 apollo    0:00 /app/booking-service
   19 apollo    0:00 ps -ef
```

Inspect the image layers and build history:

```bash
docker history --no-trunc launchpad-booking | head -n 6
```

*(If you have not started Launchpad yet, you can test the same namespace/writable-layer behavior standalone with `docker run -d --name demo alpine:3.20 sleep 600`.)*

### 2. Break: prove writable-layer loss and OOM kill (`Exit 137`)

First, observe how cgroups v2 enforce memory caps (`Exit 137`) using a bounded disposable container:

```bash
docker run --name oom-test --memory=16m --memory-swap=16m alpine:3.20 \
  sh -c 'head -c 32m /dev/zero | tail'
docker inspect -f 'Status={{.State.Status}} ExitCode={{.State.ExitCode}} OOMKilled={{.State.OOMKilled}}' oom-test
docker rm oom-test
```

```text
Status=exited ExitCode=137 OOMKilled=true
```

Second, verify that rebuilding an image does **not** mutate a running container: if you edit `stages/launchpad/code/booking/main.go` and run `docker compose build booking`, `docker compose ps booking` keeps its original container ID and old image digest until recreated.

### 3. Recover and prove behavioral readiness

Recreate the `booking` container against the freshly built image and verify live HTTP behavior—not just `Up` status:

```bash
docker compose up -d --build booking
curl -i http://localhost:8082/healthz
curl -i http://localhost:8082/readyz
```

```text
HTTP/1.1 200 OK
Content-Type: application/json; charset=utf-8
{"status":"ok"}
```

## Diagnosing container lifecycle failures

| Observed state / symptom | Underlying kernel or runtime cause | First diagnostic command | Fix |
|---|---|---|---|
| `Exited (137)` (`OOMKilled=true`) | Process exceeded cgroup `memory.max` or received `SIGKILL` | `docker inspect -f '{{.State.OOMKilled}} {{.State.ExitCode}}' <c>` | Raise memory limit or fix memory spike; never ignore `137` |
| `Exited (1)` or `Restarting` | Application process exited due to config/runtime error | `docker compose logs --tail=50 <service>` | Fix the config/dependency error logged by the app |
| Code change missing after `docker build` | Existing container still pinned to previous image `sha256` | `docker inspect -f '{{.Image}}' <c>` vs `docker images --no-trunc` | Replace container (`docker compose up -d --build <service>`) |
| Data vanished after `docker compose down` | Files were written to OverlayFS `upperdir`, not a volume | `docker inspect -f '{{json .Mounts}}' <c>` | Move persistent state into a named volume |

## Common misconceptions

- **"I rebuilt the image, so my container is updated."** `docker build` produces a new image and moves the tag. Running containers stay bound to the original `sha256` image ID until replaced.
- **"A container is a lightweight VM."** There is no guest kernel or hypervisor layer inside a Linux container. It is an ordinary host kernel process constrained by namespaces and cgroups.
- **"Stopping a container wipes its filesystem."** `docker stop` kills PID 1 and clears RAM, but keeps the OverlayFS `upperdir`. Only `docker rm` / `docker compose down` deletes the container's writable layer.
- **"Container `Up` means the application works."** Process status confirms only that PID 1 has not exited; application readiness requires checking `/readyz` and real requests.

## Check your understanding

<KnowledgeCheck
  title="Check your understanding: processes, images, and containers"
  questions={[
    {
      question: "You rebuild launchpad-booking while launchpad-booking-1 is running. Which image does the running container execute?",
      options: [
        "The newly rebuilt image immediately.",
        "The old image digest until the container is removed and recreated.",
        "Both images simultaneously."
      ],
      answer: 1,
      explanation: "A container binds to the immutable image sha256 resolved at creation time and does not switch until replaced."
    },
    {
      question: "A container exits with code 137 (OOMKilled=true) and has not been removed yet. What remains on disk?",
      options: [
        "Nothing—exit 137 auto-deletes the container and its writable layer.",
        "The read-only image layers and the container's OverlayFS upperdir remain until docker rm.",
        "Only RAM contents are preserved."
      ],
      answer: 1,
      explanation: "Process memory is cleared, while image layers and the container's upperdir stay on disk until container removal."
    },
    {
      question: "Ten containers start from the same 200 MB OCI image. How many times are the read-only image layers stored on disk?",
      options: [
        "Ten times (2 GB total).",
        "Once—OverlayFS shares lowerdir layers across all ten containers.",
        "Once per CPU core."
      ],
      answer: 1,
      explanation: "OverlayFS shares read-only lowerdir layers and allocates only a private upperdir per container."
    }
  ]}
/>

## Where this leads

An image must remain identical across your laptop, CI, and Kubernetes clusters, which means separating baked build artifacts from runtime configuration. [Images and runtime configuration](./images-and-configuration) inspects Apollo's real Dockerfiles, `.dockerignore` boundaries, and the build-time `VITE_*` trap, while [State and dependencies](./state-and-dependencies) and [Least privilege for containers](./least-privilege) examine persistent volumes and kernel security controls.

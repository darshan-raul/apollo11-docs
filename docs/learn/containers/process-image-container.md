---
title: Process, image, and container
description: "Run your first container, build a small image from scratch, and prove how images, containers, and processes behave differently through hands-on experiments."
---

# Process, image, and container

*Launchpad*

:::info[What you will build and learn]
- Run a container from scratch and see what makes it different from a VM (namespaces and resource caps).
- Build and run your own tiny `hello-apollo` container image from a 2-line `Dockerfile`.
- Prove the difference between an **image**, a **container**, and a **process** through three quick experiments (stop vs. remove, rebuild vs. recreate, and memory limit `Exit 137`).
- Connect that mental model to Apollo Airlines' `booking` service.
:::

## Why we need containers (in 30 seconds)

A program never runs alone. Apollo's `identity` service needs Python 3.12 and `fastapi`, `booking` needs `ca-certificates` on Linux, and `frontend` needs NGINX. When one laptop has Python 3.11, another runs macOS libraries, and a server is missing system certificates, the same source code breaks in three different ways. Containers solve this by bundling the program and its user-space dependencies into one portable **image** and running it inside an isolated Linux process.

## Step 1: Run a container and see what it actually is

You do not need the Apollo repository yet. Run a tiny Linux shell inside a container right now:

```bash
docker run -it --rm alpine:3.20 sh
```

Quick flag guide for `docker run` (used in Steps 1–2):
- **`-it`** (`-i` interactive stdin + `-t` pseudo-terminal): gives you a live shell prompt inside the container.
- **`--rm`**: automatically removes the container's writable disk record as soon as `sh` exits, leaving nothing behind.
- **`-d`** (*detached*): runs the container in the background and prints its container ID instead of tying up your terminal.
- **`-p 8088:80`** (*publish*): maps host port `8088` on your machine to container port `80` inside the container.

Inside that prompt, run three quick commands, then exit:

```sh
ps
hostname
ls /
exit
```

```text
PID   USER     TIME  COMMAND
    1 root      0:00 sh
    7 root      0:00 ps
```

Notice two things: it booted in under a second, and `sh` thinks it is **PID 1** on its own machine with its own hostname and root filesystem.

That speed is the biggest clue about what a container really is. There is **no virtual machine and no second operating system booting**. Your container is an ordinary Linux process running directly on the host kernel, wrapped in two kernel isolation boundaries:

- **Linux namespaces (what the process can *see*):** Give the container its own `PID 1` process tree, network interfaces/ports, filesystem mount points, and hostname (`uts`).
- **Cgroups v2 (how much it can *use*):** Enforce hard resource caps—exceeding `memory.max` triggers an OOM `SIGKILL` (`Exit 137`), `cpu.max` throttles CPU slices without killing `PID 1`, and `pids.max` stops fork bombs.
- **Shared host Linux kernel:** One kernel serves all containers (no guest OS boot), keeping startup under a second. *(See `Under the hood (optional)` below for `containerd-shim`, `runc`, all 7 namespace types, and `/proc/<pid>/ns/` paths.)*

**How Docker actually launches a container (`CLI → Daemon → Runtime`):** When you type `docker run`, the `docker` CLI does not start a container itself—it sends an HTTP API request over `/var/run/docker.sock` to the root-owned Docker daemon (`dockerd`). `dockerd` manages images, networks, and volumes, then asks `containerd` and the low-level OCI runtime `runc` to create the namespaces and cgroups and exec your process. (That is why giving a container access to `/var/run/docker.sock` is so sensitive, as you will see in [Least privilege for containers](./least-privilege).)

:::note[On macOS and Windows]
Namespaces and cgroups exist only in the Linux kernel. Docker Desktop runs a single lightweight Linux VM in the background, and all of your containers share that VM's kernel.
:::

<ComparisonView
  title="Virtual Machine vs. Container"
  subtitle="Both isolate workloads, but they draw the boundary at completely different layers."
  left={{
    title: "Virtual Machine",
    badge: "Hardware isolation",
    tone: "warn",
    summary: "A hypervisor emulates hardware so each workload boots its own complete guest operating system and kernel.",
    points: [
      {label: "Kernel", value: "Separate guest Linux/Windows kernel per VM"},
      {label: "Boot time", value: "Seconds to minutes"},
      {label: "Footprint", value: "GBs of RAM and disk per OS image"},
      {label: "Boundary", value: "Hardware virtualization (strongest tenant boundary)"}
    ],
    verdict: "Best when workloads need separate OS kernels or multi-tenant hardware isolation."
  }}
  right={{
    title: "Container",
    badge: "Kernel isolation",
    tone: "data",
    summary: "An ordinary host process wrapped in Linux namespaces (visibility) and cgroups (resource caps).",
    points: [
      {label: "Kernel", value: "Shares the single host Linux kernel"},
      {label: "Boot time", value: "Milliseconds"},
      {label: "Footprint", value: "MBs · shares read-only image layers on disk"},
      {label: "Boundary", value: "Kernel namespaces + cgroups + capabilities"}
    ],
    verdict: "Best for packaging microservices rapidly and densely on shared compute."
  }}
/>

## Step 2: Build your first container image

Now build a real image yourself. Create a temporary folder and write two small files—an HTML page and a 2-line `Dockerfile`:

```bash
mkdir -p /tmp/hello-apollo && cd /tmp/hello-apollo
echo '<h1>Apollo Airlines v1</h1>' > index.html
cat <<'EOF' > Dockerfile
FROM nginx:1.27-alpine
COPY index.html /usr/share/nginx/html/index.html
EOF
```

Turn those two files into an image, start a container from it on port `8088`, and test it with `curl`:

```bash
docker build -t hello-apollo:v1 .
docker run -d --name apollo-1 -p 8088:80 hello-apollo:v1
curl http://localhost:8088
```

```text
<h1>Apollo Airlines v1</h1>
```

Look at the three distinct things you just created:
1. **`hello-apollo:v1` (Image):** `docker build` froze the NGINX base filesystem plus your `index.html` into a read-only template on disk.
2. **`apollo-1` (Container):** `docker run` created a named instance from that image and gave it its own private writable space on disk.
3. **`nginx` (Process):** Inside `apollo-1`, the kernel started the actual running NGINX worker processes in RAM serving port `80`.

## Step 3: Three 1-minute experiments (image vs. container vs. process)

Most early container bugs come from mixing up those three words. Prove how each one behaves on `apollo-1`.

### Experiment A — Stop vs. Remove (where runtime changes live)

Write a file inside the running container, stop it, and start it again:

```bash
docker exec apollo-1 sh -c 'echo temp > /tmp/note.txt'
docker stop apollo-1
docker start apollo-1
docker exec apollo-1 cat /tmp/note.txt
```

`temp` is still there. `docker stop` killed the running **process** and cleared its RAM, but the **container** and its private writable filesystem stayed intact on disk.

Now remove the container and start a fresh one from the same image:

```bash
docker rm -f apollo-1
docker run -d --name apollo-1 -p 8088:80 hello-apollo:v1
docker exec apollo-1 cat /tmp/note.txt
```

```text
cat: can't open '/tmp/note.txt': No such file or directory
```

`docker rm` destroyed the container's writable layer permanently. The `hello-apollo:v1` **image** itself was untouched, so the new container booted clean.

### Experiment B — Rebuilding an image does not update running containers

Update `index.html` to `v2` and rebuild the exact same tag (`hello-apollo:v1`):

```bash
echo '<h1>Apollo Airlines v2</h1>' > index.html
docker build -t hello-apollo:v1 .
curl http://localhost:8088
```

```text
<h1>Apollo Airlines v1</h1>
```

It still serves `v1`. When `apollo-1` was created, Docker bound it to the exact image snapshot (`sha256` ID) that `hello-apollo:v1` pointed to at that moment. Rebuilding moved the tag to a new snapshot, leaving existing containers on the old one.

To pick up the new build, replace the container:

```bash
docker rm -f apollo-1
docker run -d --name apollo-1 -p 8088:80 hello-apollo:v1
curl http://localhost:8088
```

```text
<h1>Apollo Airlines v2</h1>
```

### Experiment C — Watch a memory limit kill a process (`Exit 137`)

Now see **cgroups** in action by giving a disposable container a strict 16 MB memory cap and trying to allocate 32 MB:

```bash
docker run --name oom-test --memory=16m --memory-swap=16m alpine:3.20 \
  sh -c 'head -c 32m /dev/zero | tail'
docker inspect -f 'Status={{.State.Status}} ExitCode={{.State.ExitCode}} OOMKilled={{.State.OOMKilled}}' oom-test
docker rm oom-test
```

```text
Status=exited ExitCode=137 OOMKilled=true
```

When the process crossed its 16 MB ceiling, the Linux kernel's Out-Of-Memory (OOM) killer terminated it with `SIGKILL` (signal `9`, reported as exit code `128 + 9 = 137`). Notice that the container stayed on disk as `exited` until `docker rm` cleaned it up.

## The mental model: image, container, process

| Artifact | What it is | What destroys it | Common trap |
|---|---|---|---|
| **Image** | Immutable read-only bundle of files + startup defaults | `docker rmi` | Does not run code or auto-update running containers when rebuilt |
| **Container** | Runtime record + private writable layer on disk | `docker rm` / `docker compose down` | `docker stop` leaves it (and its writable files) on disk |
| **Process** | Live OS execution state in RAM (`PID 1` inside container) | App exit, `docker stop`, or `SIGKILL` (`137`) | Process `Up` does not prove the app's database or API is ready |

<FlowStepper
  title="Container Lifecycle: Image → Container → Process"
  subtitle="Step through how a container binds to a specific image snapshot and what survives stop vs. remove."
  viewBox="0 0 900 310"
  nodes={[
    {id: "img", label: "Image", sublabel: "Immutable snapshot (sha256)", x: 20, y: 120, width: 172, height: 58, tone: "control"},
    {id: "created", label: "Created", sublabel: "Writable layer allocated", x: 232, y: 120, width: 158, height: 58, tone: "edge"},
    {id: "running", label: "Running", sublabel: "Live process + RAM", x: 432, y: 54, width: 176, height: 58, tone: "data"},
    {id: "exited", label: "Exited", sublabel: "RAM gone · disk kept", x: 432, y: 192, width: 176, height: 58, tone: "warn"},
    {id: "removed", label: "Removed", sublabel: "Container disk deleted", x: 676, y: 192, width: 192, height: 58, tone: "danger"}
  ]}
  edges={[
    {id: "e1", from: "img", to: "created", label: "docker create"},
    {id: "e2", from: "created", to: "running", label: "docker start"},
    {id: "e3", from: "running", to: "exited", label: "stop / crash"},
    {id: "e4", from: "exited", to: "running", label: "docker start", dashed: true},
    {id: "e5", from: "exited", to: "removed", label: "docker rm"}
  ]}
  steps={[
    {
      badge: "Step 1 · Bind",
      title: "Creating a container pins it to one image snapshot",
      description: "Docker resolves the tag (like hello-apollo:v1) to its immutable sha256 ID and gives the container an empty writable layer. Rebuilding the tag later does not touch this container.",
      activeNodes: ["img", "created"],
      activeEdges: ["e1"]
    },
    {
      badge: "Step 2 · Run",
      title: "Starting launches PID 1 inside namespaces and cgroups",
      description: "The kernel starts the process in RAM with isolated visibility (namespaces) and resource caps (cgroups).",
      activeNodes: ["created", "running"],
      activeEdges: ["e2"]
    },
    {
      badge: "Step 3 · Exit",
      title: "Stopping clears RAM—but keeps the container's writable files",
      description: "When the process stops or hits OOM (Exit 137), memory disappears, while files written inside the container stay on disk.",
      activeNodes: ["running", "exited"],
      activeEdges: ["e3"]
    },
    {
      badge: "Step 4 · Resume",
      title: "docker start resumes the same container and old image",
      description: "Restarting an Exited container launches a fresh process against the same writable layer and the same original image snapshot.",
      activeNodes: ["exited", "running"],
      activeEdges: ["e4"]
    },
    {
      badge: "Step 5 · Remove",
      title: "docker rm deletes the container's writable layer",
      description: "Removing the container deletes its writable disk space permanently. The underlying image and any external volumes stay intact; a new container picks up new builds.",
      activeNodes: ["exited", "removed", "img"],
      activeEdges: ["e5"]
    }
  ]}
/>

## How this maps to Apollo Airlines

In the [Launchpad walkthrough](../../launchpad), you will run all 10 Apollo Airlines services together with Docker Compose. Under the hood, every service uses the exact pattern you just built:

```dockerfile
# stages/launchpad/code/booking/Dockerfile (runtime stage)
FROM alpine:3.19
RUN apk --no-cache add ca-certificates \
    && addgroup -S apollo \
    && adduser -S -G apollo apollo
WORKDIR /app
COPY --from=builder --chown=apollo:apollo /booking-service /app/booking-service
ENV DATABASE_URL=postgresql://postgres:postgres@booking-db:5432/booking
EXPOSE 8082
USER apollo
CMD ["/app/booking-service"]
```

- Just like your `hello-apollo` `Dockerfile`, Apollo's `booking` image packages a Linux base (`alpine:3.19`), system certificates, the compiled binary, and a default startup command (`CMD`).
- When you edit `booking` code later and run `docker compose up -d --build booking`, Compose automates Experiment B for you: it builds a new image and replaces the old container so the running process actually updates.

## Logs (`stdout`/`stderr`) and live resource usage

Two everyday habits carry straight from Docker into Kubernetes:

- **Write logs to `stdout` and `stderr`, not files inside `/var/log`:** Docker captures every line a container prints to standard output (`docker logs <container>` or `docker compose logs <service>`). Writing log files inside the container's writable layer breaks under `read_only: true`, fills disk silently, and vanishes on `docker rm`. *(Remember: `docker rm` deletes container log files too—Stage 6 ships them off-node to Loki.)*
- **Inspect live RAM and CPU usage with `docker stats`:** Before guessing why a laptop slows down or a container hits `Exit 137`, check live cgroup usage without entering the container:

```bash
docker stats --no-stream
```

## PID 1, `ENTRYPOINT` vs. `CMD`, and graceful shutdown

How a container starts determines whether it shuts down cleanly without dropping passenger requests:

- **`ENTRYPOINT` vs. `CMD`:** `ENTRYPOINT` sets the fixed executable (not meant to be overridden casually); `CMD` provides default arguments to `ENTRYPOINT` (or the default command when no `ENTRYPOINT` is set).
- **Exec form vs. shell form:** Always write JSON **exec form** (`CMD ["./booking"]`) instead of string **shell form** (`CMD ./booking`). Shell form wraps your binary in `/bin/sh -c "./booking"`, making `sh` **PID 1**. Most shells do not forward Unix signals to child processes, so your app never learns it needs to finish in-flight HTTP requests before exiting.
- **`SIGTERM` (`143`) vs. `SIGKILL` (`137`):** When you run `docker stop` (or Kubernetes deletes a Pod), the runtime sends **`SIGTERM`** (`15`) to **PID 1** so the process can close database connections and exit cleanly (`Exit 143` if killed directly by `SIGTERM`). If PID 1 has not exited after the grace period (10 seconds in Docker, 30 seconds by default in Kubernetes), the runtime sends uncatchable **`SIGKILL`** (`9`, exiting with **`137`** = `128 + 9`).

<TimelineViz
  title="What Happens During docker stop (10-Second Grace Window)"
  subtitle="Step through or press Play to compare an exec-form / --init container against a PID 1 process that ignores SIGTERM."
  stages={[
    {
      id: "sigterm",
      time: "t = 0s",
      badge: "Signal Sent",
      title: "Docker sends SIGTERM (15) to PID 1",
      tone: "control",
      description: "docker stop asks PID 1 to drain in-flight HTTP requests, close database pools, and exit cleanly. Unlike normal Linux processes, PID 1 has no default terminate action—it only acts if it handles SIGTERM or uses --init.",
      metrics: [
        {label: "Signal", value: "SIGTERM (15)", percent: 100, tone: "control"},
        {label: "Grace Timer", value: "0s / 10s", percent: 0, tone: "edge"}
      ]
    },
    {
      id: "graceful",
      time: "t = 0–2s",
      badge: "Clean Exit (143)",
      title: "App handler or tini (--init) exits within the grace window",
      tone: "data",
      description: "With exec-form CMD and a signal handler (or docker run --init), the process drains open requests and exits before the 10s timer expires—returning exit code 143 (128 + 15) or 0.",
      metrics: [
        {label: "Stop Latency", value: "< 1–2s", percent: 15, tone: "data"},
        {label: "Exit Code", value: "143 / 0", percent: 100, tone: "data"}
      ]
    },
    {
      id: "sigkill",
      time: "t = 10s",
      badge: "Forced Kill (137)",
      title: "Grace window expires: kernel sends uncatchable SIGKILL (9)",
      tone: "danger",
      description: "If shell-form CMD (/bin/sh -c) swallowed SIGTERM or the app hung, Docker stops waiting at 10s and sends SIGKILL (9). Active requests drop mid-flight and the container exits with 137 (128 + 9).",
      metrics: [
        {label: "Stop Latency", value: "10.0s (timeout)", percent: 100, tone: "danger"},
        {label: "Exit Code", value: "137 (SIGKILL)", percent: 100, tone: "danger"}
      ]
    }
  ]}
/>

## Quick troubleshooting cheat sheet

| Symptom | Likely cause | First command to run | Fix |
|---|---|---|---|
| `Exited (137)` (`OOMKilled=true`) | Process exceeded its cgroup memory cap | `docker inspect -f '{{.State.OOMKilled}} {{.State.ExitCode}}' <c>` | Raise memory limit or fix the memory spike |
| `Exited (1)`, `Exited (3)` or `Restarting` | App crashed on startup (bad config, or a DB it must reach at boot, as with `identity`) | `docker compose logs --tail=50 <service>` | Fix the config or dependency error printed in logs |
| `Up (unhealthy)` | Process alive but `/readyz` failing (Apollo's Go services keep running when their DB is down) | `docker inspect -f '{{json .State.Health}}' <c>` | Fix the dependency the health log names |
| Code change missing after `docker build` | Old container is still pinned to the previous image | `docker inspect -f '{{.Image}}' <c>` | Recreate the container (`docker compose up -d --build <service>`) |
| Data vanished after `docker compose down` | Files were saved to the container's writable layer | `docker inspect -f '{{json .Mounts}}' <c>` | Store persistent data in a named volume |

## Under the hood (optional)

<details>
<summary>Under the hood (optional): OCI image structure, OverlayFS, and Linux kernel paths</summary>

If you want to know how Docker and `containerd` implement what you just observed:

1. **Inside an OCI image:** An image is made of (a) compressed read-only **layer tarballs** (the base image's layers, plus one per `RUN`/`COPY`/`ADD` instruction; `ENV`, `CMD`, `USER` and `EXPOSE` change only the config; each layer is content-addressed by `sha256`), (b) a **config JSON** storing defaults (`Cmd`, `Entrypoint`, `Env`, `User`, `WorkingDir`) and layer `diff_ids`, and (c) an **image manifest** binding them under one immutable digest.
2. **How OverlayFS shares image layers:** Rather than copying image files for every container, the kernel mounts an **OverlayFS** union filesystem combining:
   - `lowerdir`: the stacked, read-only image layers (stored once on disk and shared across 1 or 100 containers).
   - `upperdir`: one private writable directory per container. Modifying an image file copies it up into `upperdir` (*copy-on-write*); deleting an image file writes a zero-byte *whiteout* marker.
   - `workdir`: an internal scratch directory OverlayFS uses for atomic moves.
   - `merged`: the unified `/` tree seen inside the container.
3. **All 7 Linux namespaces, `runc`, `containerd-shim`, and cgroups v2 internals:** `containerd` delegates container setup to the OCI runtime **`runc`**, which configures all 7 namespaces (`pid`, `net`, `mnt`, `uts`, `ipc`, `cgroup`, and `user`—disabled by default in standard Docker Engine, which is why non-root `USER` matters) plus cgroups v2 (`cpu.max` CFS bandwidth quota in `100ms` slices causes tail-latency throttling without killing `PID 1`; `memory.max`; `pids.max`), starts `PID 1`, and exits. A lightweight **`containerd-shim`** remains per container to hold stdio and exit status so `containerd` upgrades don't kill running apps. On Linux, inspect namespaces via `lsns -p <host-pid>` or `/proc/<host-pid>/ns/`, and live cgroup counters (`memory.current`, `cpu.stat`) under `/sys/fs/cgroup/`.

</details>

## Check your understanding

<KnowledgeCheck
  title="Check your understanding: processes, images, and containers"
  questions={[
    {
      question: "You rebuild hello-apollo:v1 while apollo-1 is still running. What does curl http://localhost:8088 return?",
      options: [
        "The new v2 page immediately.",
        "The old v1 page, because apollo-1 stays bound to the image snapshot it was created from.",
        "A 502 error until Docker restarts itself."
      ],
      answer: 1,
      explanation: "Rebuilding moves the tag to a new image sha256, but running containers keep executing their original image until removed and recreated."
    },
    {
      question: "You write /tmp/note.txt inside a container, then run docker stop followed by docker start. What happens to /tmp/note.txt?",
      options: [
        "It is deleted as soon as the container stops.",
        "It survives, because stopping kills the process in RAM while keeping the container's writable layer on disk.",
        "It is baked permanently into the image."
      ],
      answer: 1,
      explanation: "Only docker rm (or docker compose down) deletes a container's writable layer; docker stop leaves the container and its disk changes intact."
    },
    {
      question: "A container exits with ExitCode=137 and OOMKilled=true. What happened?",
      options: [
        "The container's process hit its cgroup memory limit and the kernel killed it with SIGKILL.",
        "The Dockerfile had a syntax error.",
        "Docker automatically deleted the container's image."
      ],
      answer: 0,
      explanation: "Exceeding the cgroup memory limit triggers the Linux kernel OOM killer, sending SIGKILL (signal 9 -> exit code 128 + 9 = 137)."
    }
  ]}
/>

## Clean up & where this leads

Remove the temporary `hello-apollo` test container and folder when you are done:

```bash
docker rm -f apollo-1 && rm -rf /tmp/hello-apollo
```

To practise stop signals, exit codes and the container debugging ladder, see [Operate Docker and Compose](../../operate/docker-and-compose.md) (Tasks 5–7).

Next, [Images and runtime configuration](./images-and-configuration) shows how Apollo builds multi-stage Go, Python, and React images—and how to keep secrets and environment URLs out of baked images. Then [State and dependencies](./state-and-dependencies) and [Least privilege for containers](./least-privilege) cover persistent volumes and container hardening.

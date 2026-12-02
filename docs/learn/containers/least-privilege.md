---
title: "Least privilege for containers"
description: "Kernel mechanics of non-root UIDs, read_only MS_RDONLY rootfs, tmpfs, cap_drop ALL, no-new-privileges, NGINX /tmp paths, and Dozzle docker.sock risks in Launchpad."
---

# Least privilege for containers

*Launchpad*

:::info[What you will learn]
- Explain the Linux kernel mechanisms behind Launchpad's five hardening controls: non-root `USER`, `read_only: true` (`MS_RDONLY`), `tmpfs: [/tmp]`, `cap_drop: [ALL]` (`CapEff: 0000000000000000`), and `no-new-privileges:true` (`PR_SET_NO_NEW_PRIVS`).
- Trace why `frontend/nginx.conf` moves `pid` and temp directories to `/tmp`, and why Stages 5–7 switch from named `USER apollo` to numeric `USER 10001:10001` and `USER 101:101`.
- Explain why `dozzle` is isolated behind `--profile tools` even though `/var/run/docker.sock` is mounted `read_only: true`.
- Prove every control empirically on Launchpad's `booking` and `frontend` containers, and state clearly what these controls do **not** stop.
:::

## Default container privileges and the shared-kernel risk

As established in [Process, image, and container](./process-image-container), containers share the host Linux kernel rather than booting an isolated guest kernel. If an attacker exploits an application vulnerability (such as command injection or an unsafe library) inside a container running with Docker defaults, that process holds far more power than a web server needs:

1. **Default UID `0` (root):** Most base images execute as `root` unless a `USER` instruction switches identity. Because Docker Engine and Compose do **not** enable user-namespace UID remapping by default, UID `0` inside the container is UID `0` in the host kernel—turning any kernel vulnerability or unsafe host mount into host root compromise.
2. **Writable root filesystem:** OverlayFS `upperdir` is writable by default, allowing downloaded binaries or modified application scripts to be written next to `/app`.
3. **Default Linux capability set:** Root is split into ~40 kernel capabilities; Docker retains ~14 by default (`CAP_CHOWN`, `CAP_NET_RAW`, `CAP_SETUID`, `CAP_NET_BIND_SERVICE`, etc.), even though a web server listening on port `8082` needs none of them.
4. **Privilege escalation via `setuid`/`setgid`:** Any `setuid` binary in the base OS image can elevate effective UID during `execve` unless blocked by the kernel.

## How Apollo's five Launchpad hardening controls enforce kernel boundaries

Look at how `stages/launchpad/docker-compose.yml` configures all six application containers (`frontend`, `identity`, `flight`, `booking`, `search`, `notification`):

```yaml
# stages/launchpad/docker-compose.yml (booking & frontend excerpts)
services:
  booking:
    build:
      context: ./code/booking
      dockerfile: Dockerfile
    read_only: true
    tmpfs:
      - /tmp
    security_opt:
      - no-new-privileges:true
    cap_drop:
      - ALL

  frontend:
    build:
      context: ./code/frontend
      dockerfile: Dockerfile
    read_only: true
    tmpfs:
      - /tmp
    security_opt:
      - no-new-privileges:true
    cap_drop:
      - ALL
```

Notice that **`docker-compose.yml` does not set a `user:` override**. Non-root runtime identity comes directly from each Dockerfile's `USER` instruction:

- `stages/launchpad/code/booking/Dockerfile`: `addgroup -S apollo && adduser -S -G apollo apollo`, `COPY --from=builder --chown=apollo:apollo ...`, `USER apollo`.
- `stages/launchpad/code/identity/Dockerfile`: `addgroup --system apollo && adduser --system --ingroup apollo --no-create-home apollo`, `COPY --chown=apollo:apollo . .`, `USER apollo`.
- `stages/launchpad/code/frontend/Dockerfile`: `chown -R nginx:nginx /usr/share/nginx/html`, `USER nginx`.

<DefenseMatrix
  title="Launchpad Least-Privilege Kernel Boundaries"
  subtitle="Click any path or step through with Next → to see what Docker Compose flags stop—and what they do not."
  source={{
    label: "RCE or library exploit inside booking",
    detail: "Attacker gains code execution inside the running Go process"
  }}
  rows={[
    {
      id: "rootfs",
      attempt: "Write malware to /app or /usr/bin",
      attemptDetail: "Persist modified binary or script",
      control: "read_only: true",
      mechanism: "MS_RDONLY (EROFS)",
      status: "blocked",
      explanation: "The container root OverlayFS mount is read-only at the VFS layer, so attempts to modify /app or /usr/bin fail immediately with Read-only file system."
    },
    {
      id: "caps",
      attempt: "Call chown or open raw ICMP/packet socket",
      attemptDetail: "Abuse Linux root capabilities",
      control: "cap_drop: ALL",
      mechanism: "CapEff = 0000000000000000",
      status: "blocked",
      explanation: "Dropping all capabilities strips Docker's ~14 default privileges (such as CAP_CHOWN and CAP_NET_RAW), leaving an empty capability mask."
    },
    {
      id: "setuid",
      attempt: "Execute setuid binary to gain UID 0",
      attemptDetail: "Escalate privileges via execve()",
      control: "no-new-privileges: true",
      mechanism: "PR_SET_NO_NEW_PRIVS",
      status: "blocked",
      explanation: "The Linux kernel ignores setuid/setgid bits and file capabilities across execve(), blocking privilege escalation inside the container."
    },
    {
      id: "nonroot",
      attempt: "Kernel or host-mount escape as UID 0",
      attemptDetail: "Exploit host root equivalence",
      control: "USER apollo",
      mechanism: "UID != 0 (unprivileged)",
      status: "blocked",
      explanation: "Each Dockerfile runs under an unprivileged non-root UID, limiting blast radius against host files or kernel vulnerabilities."
    },
    {
      id: "db-creds",
      attempt: "Query booking-db using valid env creds",
      attemptDetail: "Read DATABASE_URL / JWT_SECRET from environ",
      control: "NOT blocked by container flags",
      mechanism: "Fix app code · rotate secrets · scope DB grants",
      status: "exposed",
      explanation: "Container hardening cannot distinguish a legitimate booking query from an exploited one using the same DATABASE_URL. App fixes, secret rotation, and least-privilege DB roles are still required."
    }
  ]}
/>

### How NGINX survives `read_only: true` + non-root `USER nginx`

Stock NGINX images fail immediately under `read_only: true` and non-root `USER nginx` because NGINX defaults to writing `/var/run/nginx.pid` and `/var/cache/nginx/*` on the root filesystem. Look at how `stages/launchpad/code/frontend/nginx.conf` moves every runtime write target into the RAM-backed `/tmp` `tmpfs` mount and streams logs to `stdout`/`stderr`:

```nginx
# stages/launchpad/code/frontend/nginx.conf (lines 1-21)
worker_processes auto;
pid /tmp/nginx.pid;
error_log /dev/stderr notice;

events {
    worker_connections 1024;
}

http {
    include /etc/nginx/mime.types;
    default_type application/octet-stream;

    access_log /dev/stdout;
    sendfile on;

    client_body_temp_path /tmp/client_temp;
    proxy_temp_path /tmp/proxy_temp;
    fastcgi_temp_path /tmp/fastcgi_temp;
    uwsgi_temp_path /tmp/uwsgi_temp;
    scgi_temp_path /tmp/scgi_temp;
```

### Kernel mechanisms and negative boundaries

| Control | Linux kernel enforcement | What it prevents | What it does NOT stop |
|---|---|---|---|
| **Non-root `USER`** | Kernel stores non-zero UID/GID on `task_struct` | Modifying system-owned files; reduces impact of kernel bugs or host mounts | Reading secrets in process `environ` or accessing databases the app is authorized to query |
| **`read_only: true`** | Mounts container `/` OverlayFS `merged` with `MS_RDONLY` (`EROFS`) | Modifying `/app/booking-service`, `/etc`, or writing persistent payloads to rootfs | Writing to `/tmp` (`tmpfs`) or any read-write volume mount |
| **`tmpfs: ["/tmp"]`** | Mounts private RAM-backed `tmpfs` at `/tmp` | Prevents app crashes (`nginx.pid`, temp files) on a read-only rootfs | Writing temporary files into `/tmp` while the container is running |
| **`cap_drop: ["ALL"]`** | Clears `CapEff`, `CapPrm`, `CapBnd` masks to `0000000000000000` | `CAP_CHOWN`, `CAP_NET_RAW`, `CAP_SETUID`, binding ports `< 1024` | Unprivileged TCP sockets on ports `>= 1024` (like `8080–8084` and `3000`) |
| **`no-new-privileges:true`** | Sets `PR_SET_NO_NEW_PRIVS` bit on task (`NoNewPrivs: 1`) | Gaining UID/capabilities across `execve` via `setuid` binaries or file caps | Any operation the current unprivileged UID can already perform |

## When containers drop hardening: databases and the Docker socket (`dozzle`)

Not every container can drop all five controls identically:

1. **PostgreSQL (`postgres:15-alpine`) & Redis (`redis:7-alpine`):** Database images often start entrypoint scripts as `root` to initialize ownership on mounted data directories before dropping to `postgres` or `redis` (Launchpad's `identity-db`, `flight-db`, `booking-db`, and `redis` do not apply `read_only: true` or `cap_drop: ALL` in `docker-compose.yml`).
2. **Docker socket access (`dozzle`):** `stages/launchpad/docker-compose.yml` places `dozzle` behind `profiles: ["tools"]`:

```yaml
# stages/launchpad/docker-compose.yml (lines 264-276)
services:
  dozzle:
    image: amir20/dozzle:latest
    profiles: ["tools"]
    restart: always
    ports:
      - "8085:8080"
    volumes:
      - type: bind
        source: /var/run/docker.sock
        target: /var/run/docker.sock
        read_only: true
    networks:
      - apollo-airlines
```

<FlowStepper
  title="Why Mounting docker.sock:ro Still Grants Root Host Access"
  subtitle="read_only: true protects the socket file path on disk—not the privileged HTTP API commands accepted over that socket."
  viewBox="0 0 900 260"
  nodes={[
    {id: "dozzle", label: "dozzle container", sublabel: "/var/run/docker.sock:ro", x: 24, y: 96, width: 220, height: 60, tone: "warn"},
    {id: "dockerd", label: "Docker Daemon (dockerd)", sublabel: "Runs as root on host", x: 336, y: 96, width: 224, height: 60, tone: "control"},
    {id: "host", label: "Full Host Root Access", sublabel: "--privileged -v /:/host", x: 650, y: 96, width: 226, height: 60, tone: "danger"}
  ]}
  edges={[
    {id: "e1", from: "dozzle", to: "dockerd", label: "POST /containers/create"},
    {id: "e2", from: "dockerd", to: "host", label: "Spawns root container"}
  ]}
  steps={[
    {
      badge: "Step 1 · Socket Mounted",
      title: "dozzle mounts /var/run/docker.sock with :ro",
      description: "The :ro flag stops the container from unlinking or overwriting the socket file inode, but still allows opening a UNIX socket stream to write API requests.",
      activeNodes: ["dozzle"],
      activeEdges: []
    },
    {
      badge: "Step 2 · Daemon API",
      title: "Any process with socket access can command dockerd",
      description: "An attacker inside that container sends HTTP POST /containers/create over the UNIX socket to the root-owned Docker daemon.",
      activeNodes: ["dozzle", "dockerd"],
      activeEdges: ["e1"]
    },
    {
      badge: "Step 3 · Host Compromise",
      title: "dockerd launches a privileged container mounting /",
      description: "Even though dozzle only reads logs by design, the socket gives equivalent root host control—which is why Launchpad isolates it behind --profile tools.",
      activeNodes: ["dockerd", "host"],
      activeEdges: ["e2"]
    }
  ]}
/>

Even with `read_only: true` on the bind mount, `read_only` restricts writing new bytes to the socket **inode path**—it does **not** restrict HTTP/API calls sent over that UNIX domain socket. Anyone who can send requests to `/var/run/docker.sock` can instruct the root-owned Docker daemon to start a privileged container mounting `/` on the host. That is why `dozzle` is excluded from Launchpad's default profile (`scripts/verify.sh` explicitly asserts `dozzle` is absent by default and present only under `--profile tools`).

## From Launchpad Compose flags to Kubernetes Stages 5–8

Security controls in Apollo11 evolve in two explicit phases:

- **Launchpad → Stage 4:** Dockerfiles use named users (`USER apollo`, `USER nginx`); Launchpad applies `read_only`, `tmpfs`, `cap_drop`, and `no-new-privileges` in Compose, while Stages 1–4 focus on Deployments, networking, storage, and reliability before enforcing Pod hardening.
- **Stages 5–7 (`stages/stage5/code/*/Dockerfile`):** Dockerfiles switch to **numeric UIDs** (`USER 10001:10001` for all five backend services, `USER 101:101` for `frontend`). Kubernetes `runAsNonRoot: true` checks the numeric UID before starting the container and rejects string usernames unless `/etc/passwd` lookup or `runAsUser` is satisfied.
- **Stage 8 (Planned):** Pod-level `securityContext` (`runAsNonRoot: true`, `readOnlyRootFilesystem: true`, `allowPrivilegeEscalation: false`, `capabilities.drop: ["ALL"]`, `seccompProfile: RuntimeDefault`) and Pod Security Admission (`restricted`) are planned in Stage 8 (not yet implemented in `stages/stage8/`).

## Inspect, break, and prove enforcement on Launchpad

From `Apollo11/stages/launchpad/` with the default stack up (`docker compose up -d`):

### 1. Inspect runtime UID, `ReadonlyRootfs`, `CapDrop`, `SecurityOpt`, and `/proc/1/status`

```bash
docker compose exec booking id
docker compose exec frontend id
docker inspect -f 'ReadOnly={{.HostConfig.ReadonlyRootfs}} CapDrop={{.HostConfig.CapDrop}} SecOpt={{.HostConfig.SecurityOpt}}' launchpad-booking-1
docker compose exec booking grep -E '^(NoNewPrivs|CapEff):' /proc/1/status
```

Expected output:

```text
uid=100(apollo) gid=101(apollo) groups=101(apollo)
uid=101(nginx) gid=101(nginx) groups=101(nginx)
ReadOnly=true CapDrop=[ALL] SecOpt=[no-new-privileges:true]
NoNewPrivs:	1
CapEff:	0000000000000000
```

Confirm `dozzle` is excluded from the default profile (`docker compose ps --services` omits `dozzle`), while `docker compose --profile tools ps --services` includes it.

### 2. Break / prove enforcement on rootfs, `/tmp`, and capabilities

```bash
# 1. Writing to /app fails with Read-only file system (MS_RDONLY)
docker compose exec booking touch /app/payload.sh || echo "blocked by read_only: true"

# 2. Writing to /tmp succeeds because tmpfs is mounted there
docker compose exec booking sh -c 'touch /tmp/scratch && ls -l /tmp/scratch && rm /tmp/scratch'

# 3. Dropping ALL capabilities blocks chown even for UID 0 in a test container
docker run --rm --cap-drop ALL alpine:3.20 sh -c 'touch /tmp/f && chown nobody /tmp/f' || echo "blocked by cap_drop: ALL"
```

```text
touch: /app/payload.sh: Read-only file system
blocked by read_only: true
-rw-r--r--    1 apollo   apollo           0 Nov 27 03:10 /tmp/scratch
chown: /tmp/f: Operation not permitted
blocked by cap_drop: ALL
```

Verify `booking` still serves normally after the failed write probes (`curl -s http://localhost:8082/readyz` → `{"status":"ok"}`).

## Troubleshooting least-privilege failures

| Symptom | Root cause | Diagnostic command | Fix |
|---|---|---|---|
| NGINX exits with `Permission denied` on `/var/run/nginx.pid` | `read_only: true` + `USER nginx` without `/tmp` directives | `docker compose logs frontend` | Set `pid /tmp/nginx.pid;` and `*_temp_path /tmp/*;` in `nginx.conf` |
| App cannot open config or binary after `USER apollo` | Files copied as `root` with `0700` permissions | `docker compose exec <svc> ls -la /app` | Use `COPY --chown=apollo:apollo` (or `--chown=10001:10001`) |
| `Operation not permitted` binding port `80` or `443` | `cap_drop: [ALL]` removed `CAP_NET_BIND_SERVICE` | `docker compose logs <svc>` | Listen on an unprivileged port (`>= 1024`, e.g., `3000`, `8080–8084`) |
| Kubernetes `CreateContainerConfigError` with `runAsNonRoot: true` | Image uses string `USER apollo` without numeric UID | `docker inspect -f '{{.Config.User}}' <img >` | Use numeric `USER 10001:10001` (as in Stages 5–7) or set `runAsUser` |

## Common misconceptions

- **"Inside a container, UID `0` cannot touch the host."** Without user-namespace remapping, UID `0` inside a container is UID `0` on the shared host kernel; kernel escapes or careless host mounts land as host root.
- **"`read_only: true` blocks all file writes inside the container."** It locks the rootfs (`MS_RDONLY`), while `tmpfs` (`/tmp`) and read-write volumes remain writable.
- **"Mounting `/var/run/docker.sock:ro` makes a logging tool safe."** Read-only applies to the socket file permissions, not the Docker API commands accepted over that socket.
- **"These five Compose settings make the app secure."** They bound post-exploitation OS damage; they do not fix SQL injection, broken auth, or leaked credentials.

## Check your understanding

<details>
<summary>An attacker gets shell execution inside <code>launchpad-booking-1</code>. Which two settings block downloading a binary into <code>/app/</code> and invoking a <code>setuid</code> helper to become root?</summary>

`read_only: true` blocks writing into `/app/` (`MS_RDONLY` returns `Read-only file system`), and `security_opt: ["no-new-privileges:true"]` sets `PR_SET_NO_NEW_PRIVS` so `setuid` binaries cannot elevate UID across `execve`.
</details>

<details>
<summary>Why does <code>stages/launchpad/code/frontend/nginx.conf</code> configure <code>pid /tmp/nginx.pid;</code> and five <code>*_temp_path /tmp/...;</code> lines?</summary>

Because `frontend` runs with `read_only: true`, `tmpfs: ["/tmp"]`, and non-root `USER nginx`; `/tmp` is the only writable location for NGINX's PID and request-buffering temp files.
</details>

<details>
<summary>Why does <code>stages/launchpad/scripts/verify.sh</code> check that <code>dozzle</code> is NOT running under the default Compose profile?</summary>

Because `dozzle` mounts `/var/run/docker.sock`, which grants root-equivalent control over the Docker daemon even when marked `read_only: true`. It must be opted into explicitly via `--profile tools`.
</details>

<details>
<summary>Why can an attacker inside a fully hardened <code>booking</code> container still query rows in <code>booking-db</code>?</summary>

Container OS hardening limits extra Linux privileges (`UID 0`, rootfs writes, capabilities), not the application's legitimate `DATABASE_URL` credentials and SQL network path.
</details>

## Where this leads

Kubernetes expresses these same kernel boundaries in a Pod's `securityContext` (`runAsNonRoot`, `readOnlyRootFilesystem`, `allowPrivilegeEscalation: false`, `capabilities.drop: ["ALL"]`, `seccompProfile`). [Stage 8](../../stage-8) *(planned clean rebuild)* introduces them across the cluster, and [Admission and runtime](../security/admission-and-runtime) explains Pod Security Admission enforcement.

You now have the complete single-host container model: OCI layers, namespaces and cgroups v2, build-time vs runtime configuration, bridge DNS and client perspectives, volume lifetimes and readiness checks, and least-privilege kernel boundaries. Next, run the [Launchpad walkthrough](../../launchpad) on all 10 containers, then move to multi-node orchestration with [Ignition: why orchestration?](../cluster/why-orchestration).

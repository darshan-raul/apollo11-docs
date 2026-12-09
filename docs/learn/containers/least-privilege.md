---
title: "Least privilege for containers"
description: "Test what a default container can modify, lock it down with 5 hardening flags, see how Apollo configures NGINX and Go/Python services, and understand the docker.sock trap."
---

# Least privilege for containers

*Launchpad*

:::info[What you will build and learn]
- See how much access a default container has on the shared host kernel—and lock a test container down with 5 flags.
- Read how Apollo applies non-root users, `read_only: true`, `/tmp` `tmpfs`, `cap_drop: ALL`, and `no-new-privileges` across its 6 app services.
- See how NGINX adapts to a read-only filesystem, and why `dozzle` is isolated even when mounting `docker.sock` read-only.
- Know clearly what container hardening stops—and what it does **not** protect against.
:::

## Step 1: See what a default container can do — then lock it down

Remember from [Process, image, and container](./process-image-container): containers share your host Linux kernel. By default, most images run as `root` (`uid=0`), allow writes anywhere inside the container's filesystem, and carry ~14 Linux root capabilities:

```bash
docker run --rm alpine:3.20 sh -c 'id; touch /etc/hacked && echo "wrote into /etc as root"'
```

```text
uid=0(root) gid=0(root) groups=0(root)...
wrote into /etc as root
```

Now apply Apollo's five hardening controls to the exact same `alpine:3.20` image and try the same write (plus a `chown` call):

```bash
docker run --rm \
  --user 1000:1000 \
  --read-only \
  --tmpfs /tmp \
  --cap-drop ALL \
  --security-opt no-new-privileges \
  alpine:3.20 sh -c 'id; touch /etc/hacked 2>&1 || true; touch /tmp/ok && echo "/tmp is writable"'

docker run --rm --cap-drop ALL alpine:3.20 sh -c 'touch /tmp/f && chown nobody /tmp/f' || echo "chown blocked"
```

```text
uid=1000 gid=1000
touch: /etc/hacked: Read-only file system
/tmp is writable
chown: /tmp/f: Operation not permitted
chown blocked
```

Notice two things:
1. Writing to `/etc` failed immediately, while `/tmp` stayed writable in memory for legitimate scratch files.
2. Dropping all capabilities blocked `chown` even when running as UID `0`.

## Step 2: How Apollo applies these 5 controls

In `stages/launchpad/docker-compose.yml`, every one of Apollo's six application services (`frontend`, `identity`, `flight`, `booking`, `search`, `notification`) sets the same four Compose flags, while each `Dockerfile` switches to a non-root `USER` (`USER apollo` or `USER nginx`):

```yaml
# stages/launchpad/docker-compose.yml (booking excerpt)
  booking:
    build: {context: ./code/booking}
    read_only: true
    tmpfs: [/tmp]
    security_opt: [no-new-privileges:true]
    cap_drop: [ALL]
```

<DefenseMatrix
  title="Launchpad Least-Privilege Boundaries"
  subtitle="Click any row or step through with Next → to see what Apollo's 5 controls block—and what still gets through."
  source={{
    label: "Code execution exploit inside booking",
    detail: "Attacker runs shell commands inside the running Go container"
  }}
  rows={[
    {
      id: "rootfs",
      attempt: "Overwrite /app binary or /usr/bin",
      attemptDetail: "Drop malware on disk inside container",
      control: "read_only: true",
      mechanism: "Read-only root filesystem",
      status: "blocked",
      explanation: "The container's root filesystem is mounted read-only, so writes outside /tmp fail with Read-only file system."
    },
    {
      id: "caps",
      attempt: "Call chown or open raw network sockets",
      attemptDetail: "Abuse Linux root capabilities",
      control: "cap_drop: ALL",
      mechanism: "Empty capability set",
      status: "blocked",
      explanation: "Strips Docker's ~14 default capabilities (such as CAP_CHOWN and CAP_NET_RAW), leaving only standard unprivileged syscalls."
    },
    {
      id: "setuid",
      attempt: "Run a setuid binary to become root",
      attemptDetail: "Escalate privileges via child process",
      control: "no-new-privileges: true",
      mechanism: "Ignore setuid/file caps",
      status: "blocked",
      explanation: "The kernel ignores setuid/setgid bits across exec calls, preventing privilege escalation inside the container."
    },
    {
      id: "nonroot",
      attempt: "Exploit host mount or kernel bug as UID 0",
      attemptDetail: "Abuse root equivalence on host kernel",
      control: "USER apollo / nginx",
      mechanism: "Non-root runtime UID",
      status: "blocked",
      explanation: "Running as an unprivileged UID limits blast radius if a volume or kernel bug is exposed."
    },
    {
      id: "db-creds",
      attempt: "Query booking-db using app env credentials",
      attemptDetail: "Read DATABASE_URL / JWT_SECRET from env",
      control: "NOT blocked by container flags",
      mechanism: "Fix app bugs · scope DB roles · rotate secrets",
      status: "exposed",
      explanation: "OS hardening cannot tell a legitimate SQL query apart from an exploited one using the same DATABASE_URL. You still need safe app code and least-privilege DB users."
    }
  ]}
/>

### How NGINX survives `read_only: true` + `USER nginx`

Stock NGINX fails immediately under `read_only: true` and a non-root user because it tries to write `/var/run/nginx.pid` and cache buffers onto the root filesystem. In `stages/launchpad/code/frontend/nginx.conf`, Apollo points every writable path into the RAM-backed `/tmp` mount and sends logs to stdout/stderr:

```nginx
# stages/launchpad/code/frontend/nginx.conf (excerpt)
pid /tmp/nginx.pid;
error_log /dev/stderr notice;
...
    access_log /dev/stdout;
    client_body_temp_path /tmp/client_temp;
    proxy_temp_path /tmp/proxy_temp;
    fastcgi_temp_path /tmp/fastcgi_temp;
```

## Step 3: Two exceptions in Launchpad (databases and Dozzle)

1. **PostgreSQL & Redis:** Official database images briefly start as `root` to initialize permissions on mounted data volumes before dropping to `postgres` or `redis`. That is why Launchpad leaves `read_only: true` and `cap_drop: ALL` off the database services.
2. **Dozzle (`profiles: ["tools"]`):** Dozzle is an optional log viewer in `stages/launchpad/docker-compose.yml` that mounts `/var/run/docker.sock` with `read_only: true`:

```yaml
# stages/launchpad/docker-compose.yml (lines 264-276)
  dozzle:
    image: amir20/dozzle:latest
    profiles: ["tools"]
    ports: ["8085:8080"]
    volumes:
      - type: bind
        source: /var/run/docker.sock
        target: /var/run/docker.sock
        read_only: true
```

**Why `read_only: true` on `docker.sock` is still dangerous:** Marking a socket bind mount `read_only` only stops the container from deleting or renaming the socket file path. Any process that can talk over `/var/run/docker.sock` can send HTTP API calls to the root-owned Docker daemon—for example, telling Docker to start a new privileged container with `/` mounted from your laptop. That is why `dozzle` stays disabled by default unless you explicitly pass `--profile tools`.

## Quick troubleshooting & common traps

| Symptom / Trap | Cause | Fix |
|---|---|---|
| NGINX crashes with `Permission denied` on `/var/run/nginx.pid` | `read_only: true` + `USER nginx` without `/tmp` paths | Move `pid` and `*_temp_path` into `/tmp` in `nginx.conf` and mount `tmpfs: [/tmp]` |
| App cannot read `/app` files after switching to `USER apollo` | Files were copied as `root` with restrictive permissions | Use `COPY --chown=apollo:apollo` in the `Dockerfile` |
| `Permission denied` binding port `80` or `443` (Kubernetes, host networking, or some runtimes) | Ports below 1024 need `CAP_NET_BIND_SERVICE`, which `cap_drop: ALL` removes. Docker Engine 20.10+ sets `net.ipv4.ip_unprivileged_port_start=0` in each container's network namespace, so plain Docker usually allows it anyway | Listen on an unprivileged port (`>= 1024`, like `3000` or `8080–8084`) so the image behaves the same everywhere |
| Assuming these 5 flags stop SQL injection or stolen env vars | Container flags restrict OS privileges, not valid app network calls | Secure application code, DB permissions, and secret management |

## Under the hood (optional)

<details>
<summary>Under the hood (optional): Linux kernel enforcement and Kubernetes evolution</summary>

1. **Kernel mechanisms:** `read_only: true` sets `MS_RDONLY` on the container's OverlayFS root (`EROFS`); `cap_drop: ALL` zeroes `CapEff`/`CapPrm`/`CapBnd` (`0000000000000000` in `/proc/1/status`); `no-new-privileges: true` sets `PR_SET_NO_NEW_PRIVS` (`NoNewPrivs: 1`) on `task_struct` across `execve()`; and standard Docker Engine does not remap UIDs with `user` namespaces by default, meaning container UID `0` equals host UID `0`.
2. **Numeric UIDs in Stages 5–7:** Later Apollo Dockerfiles switch from `USER apollo` to `USER 10001:10001` (`101:101` for `frontend`) so Kubernetes `runAsNonRoot: true` can verify non-root identity directly without needing `/etc/passwd` lookups.
3. **Kubernetes `securityContext` (Stage 8 planned):** In Kubernetes, four of the five controls become `securityContext` fields: `runAsNonRoot: true` (with a numeric `runAsUser`), `readOnlyRootFilesystem: true`, `allowPrivilegeEscalation: false` and `capabilities.drop: ["ALL"]`. The fifth, the `/tmp` `tmpfs`, becomes an `emptyDir` volume (`medium: Memory`) mounted at `/tmp`. Pod Security Admission's `restricted` level also requires `seccompProfile: RuntimeDefault`, which has no Launchpad equivalent; Docker applies its default seccomp profile automatically.

</details>

## Check your understanding

<KnowledgeCheck
  title="Check your understanding: least privilege for containers"
  questions={[
    {
      question: "Why does stages/launchpad/code/frontend/nginx.conf configure pid /tmp/nginx.pid and *_temp_path /tmp/...?",
      options: [
        "NGINX runs faster when configured in /tmp.",
        "Because frontend runs with read_only: true and USER nginx, so /tmp (mounted as tmpfs) is the only writable path.",
        "Docker Compose refuses to start NGINX unless pid is in /tmp."
      ],
      answer: 1,
      explanation: "With read_only: true, /var/run and /var/cache are locked read-only; pointing NGINX's PID and temp buffers to /tmp lets it run cleanly."
    },
    {
      question: "Why does Launchpad isolate dozzle behind --profile tools even though /var/run/docker.sock is mounted read_only: true?",
      options: [
        "read_only only protects the socket file path on disk; any container on the socket can still send API requests to the root-owned Docker daemon.",
        "dozzle uses too much RAM for the default profile.",
        "Docker Compose ignores read_only on alpine images."
      ],
      answer: 0,
      explanation: "Access to /var/run/docker.sock allows commanding dockerd to spawn privileged host containers, making it equivalent to host root access."
    },
    {
      question: "An attacker exploits a bug inside a fully hardened booking container. Can they still query rows from booking-db?",
      options: [
        "No—cap_drop: ALL blocks all database connections.",
        "Yes—OS hardening stops extra Linux privileges, not valid SQL queries using the app's own DATABASE_URL.",
        "No—read_only: true blocks outbound TCP sockets."
      ],
      answer: 1,
      explanation: "Container hardening limits post-exploitation OS damage (writing binaries, escalating to root), not authorized application credentials or network paths."
    }
  ]}
/>

## Where this leads

You now have the complete single-host container toolkit—built and verified one concept at a time: processes/images, build vs. runtime config, container networking, volumes and `/readyz` checks, and least-privilege hardening.

Next, run the full 10-container Apollo Airlines stack together in the [Launchpad walkthrough](../../launchpad), then move to multi-node orchestration with [Ignition: why orchestration?](../cluster/why-orchestration).

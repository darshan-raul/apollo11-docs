---
title: "Operate Docker and Docker Compose"
description: "Task runbook for Launchpad: containerise a service from scratch, read the build cache, rebuild one service, push and pull by digest, handle PID 1 and signals, follow a debugging ladder, and fix a crash-looping container, an unreachable database, a port clash and a read-only filesystem crash."
---

# Operate Docker and Docker Compose

*Runbook · Launchpad (`stages/launchpad`)*

The [Launchpad walkthrough](../launchpad.md) runs a working stack. This page covers what you do when you have to build, change or fix it yourself. Each task uses the real Launchpad services and files.

**You will be able to:**

- Containerise a service from source with a multi-stage Dockerfile, and run it as a hardened Compose service.
- Rebuild or reconfigure one service without restarting the rest, and know when Compose does *not* pick up a change.
- Tag, push and pull an image through a registry, and run it by digest.
- Diagnose a container that exits immediately, a service that cannot reach its database, and a port clash, using a fixed order of commands.
- Back up a database volume and reclaim disk without deleting data you need.

:::caution[Unverified]
The commands and expected output on this page were written against `stages/launchpad` at the pinned commit (`18c887e`). They have not yet been run end to end on a live Docker Engine. Expected output is abbreviated. Exact error wording varies between Docker Engine, Docker Desktop and Compose versions, and image sizes depend on whether Docker uses the containerd image store.
:::

## Before you start

- **Stack:** Launchpad is up and healthy. From the `Apollo11` repo root:

  ```bash
  cd stages/launchpad
  cp -n .env.example .env
  docker compose up --build --wait -d
  docker compose ps
  ```

- **Run commands from:** `stages/launchpad` unless a task says otherwise.
- **Compose version:** Check `docker compose version` — Compose `v2.24` or newer is required for the `!override` and `!reset` YAML tags in Tasks 8–10 (older Compose versions can edit a temporary copy of `docker-compose.yml` and `git restore` afterwards).
- **Names Compose generates:**

  | Thing | Name pattern | Example |
  |---|---|---|
  | Project | the folder name | `launchpad` |
  | Container | `<project>-<service>-<n>` | `launchpad-booking-1` |
  | Built image | `<project>-<service>` | `launchpad-booking` |
  | Network | `<project>_<network>` | `launchpad_apollo-airlines` |
  | Volume | `<project>_<volume>` | `launchpad_booking-db-data` |

- **Fault injection without editing tracked files:** Tasks 7–10 put each fault in a small override file under `/tmp` and pass it with a second `-f`. Compose merges the files in order and resolves relative paths from the first file's folder. To undo a fault, run `docker compose up -d <service>` with the base file only. Compose sees the config differs and recreates the container.
- **Three layers you operate:** `docker compose up -d` is idempotent and selective—it hashes each service's resolved config into a container label and recreates only services whose definition or image changed. Validate the merged YAML before touching containers with `docker compose config --quiet && echo valid` (or list active services/profiles with `docker compose config --services` and `--profiles`).

  | Layer | What it is | Your main commands | What it does not do |
  |---|---|---|---|
  | **Compose file** | Desired state for a project (`launchpad`): services, networks, volumes | `docker compose config`, `git diff` | Nothing runs until `up` reads it |
  | **Compose CLI** | Diffs the file against containers labelled `com.docker.compose.project=launchpad` | `up`, `ps`, `logs`, `exec`, `down` | No background reconcile loop: removing a container does not recreate it ([Launchpad Step 8](../launchpad.md#step-8-see-what-restart-always-does-and-does-not-do)) |
  | **Docker daemon** | Runs containers, applies `restart:` policies, runs healthchecks, owns images and build cache | `docker inspect`, `docker system df`, `docker events` | Knows nothing about the Compose file |

## Task 1: Containerise `search` from scratch

`search` (Go/Gin) depends only on `flight` (`code/search/main.go:23`), so it needs no database. You write its Dockerfile, `.dockerignore` and Compose service, and run your copy next to the real stack on host port `18083`.

The lab files and checker live in `Apollo11/learner-work/launchpad/`. Set it up from the repo root:

```bash
mkdir -p learner-work/launchpad/work
cp -R stages/launchpad/code/search learner-work/launchpad/work/search
rm learner-work/launchpad/work/search/Dockerfile learner-work/launchpad/work/search/.dockerignore
cp learner-work/launchpad/starter/search/Dockerfile learner-work/launchpad/starter/search/.dockerignore \
   learner-work/launchpad/work/search/
cp learner-work/launchpad/starter/compose.yaml learner-work/launchpad/work/
```

:::note
`learner-work/launchpad/` is newer than the pinned commit. If your checkout does not have it, create `work/search/` the same way (copy the source and delete its `Dockerfile`), then write the three files from the requirements below.
:::

Requirements:

| File | Must have |
|---|---|
| `work/search/Dockerfile` | a named Go builder stage; `COPY go.mod go.sum` + `go mod download` **before** `COPY . .`; `CGO_ENABLED=0 go build`; a small Alpine runtime stage; `COPY --from=builder`; non-root `USER`; `EXPOSE 8083`; exec-form `CMD`; no secrets in `ENV`/`ARG` |
| `work/search/.dockerignore` | at least `.git` and `.env` |
| `work/compose.yaml` | service `search-lab`: `build: ./search`, `ports: ["18083:8083"]`, `FLIGHT_SERVICE_URL: http://flight:8081`, `PORT: "8083"`, the four hardening keys, a `wget` healthcheck on `/readyz`, and the external network `launchpad_apollo-airlines` |

Build and run it:

```bash
bash learner-work/launchpad/check.sh            # offline checks
cd learner-work/launchpad/work
docker compose -p search-lab up -d --build --wait
docker compose -p search-lab ps
curl -s localhost:18083/readyz
curl -s 'localhost:18083/api/search?origin=JFK' | jq '.total'
docker image ls search-lab-search-lab
```

Expected:

```text
Offline checks: 28 passed, 0 failed
NAME                      IMAGE                   STATUS                    PORTS
search-lab-search-lab-1   search-lab-search-lab   Up 10 seconds (healthy)   0.0.0.0:18083->8083/tcp
{"status":"ok"}
<a number>
REPOSITORY              TAG      IMAGE ID       CREATED          SIZE
search-lab-search-lab   latest   …              30 seconds ago   ~20–30MB
```

- **Why `-p search-lab`:** it is a separate Compose project, so `down` here cannot touch Launchpad's containers.
- **Why an external network instead of `depends_on`:** `depends_on` only sees services in the same project. Joining `launchpad_apollo-airlines` gives you Docker DNS for `flight`. `/readyz` returns `503` until `flight` answers.
- `bash learner-work/launchpad/check.sh --live` does the same build and probes, then removes the container.

<details>
<summary>Reference solution</summary>

```dockerfile
# work/search/Dockerfile
FROM golang:1.22-alpine AS builder
WORKDIR /app
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 GOOS=linux go build -o /search-service

FROM alpine:3.19
RUN apk --no-cache add ca-certificates \
    && addgroup -S apollo \
    && adduser -S -G apollo apollo
WORKDIR /app
COPY --from=builder --chown=apollo:apollo /search-service /app/search-service
EXPOSE 8083
USER apollo
CMD ["/app/search-service"]
```

```yaml
# work/compose.yaml
services:
  search-lab:
    build:
      context: ./search
    ports: ["18083:8083"]
    environment:
      FLIGHT_SERVICE_URL: http://flight:8081
      PORT: "8083"
    read_only: true
    tmpfs: [/tmp]
    security_opt: [no-new-privileges:true]
    cap_drop: [ALL]
    healthcheck:
      test: ["CMD", "wget", "-q", "-O", "-", "http://127.0.0.1:8083/readyz"]
      interval: 5s
      timeout: 3s
      retries: 10
    networks: [launchpad]

networks:
  launchpad:
    external: true
    name: launchpad_apollo-airlines
```

</details>

If it fails:

| You see | Likely cause | First command |
|---|---|---|
| `network launchpad_apollo-airlines declared as external, but could not be found` | Launchpad is not running | `docker network ls \| grep apollo` |
| `go: go.mod file not found` during build | Build context is wrong, or `.dockerignore` excludes `go.mod` | `cat work/search/.dockerignore` |
| `exec /app/search-service: no such file or directory` | Binary built with CGO (dynamic libc) or copied to a different path | Check `CGO_ENABLED=0` and the `COPY --from` destination |
| `(health: starting)` then `unhealthy`; `/readyz` 503 | `FLIGHT_SERVICE_URL` uses `localhost`, or the network is wrong | `docker compose -p search-lab exec search-lab wget -qO- http://flight:8081/healthz` |
| `port is already allocated` on 18083 | Something else uses the port | Task 9 |

Clean up: `docker compose -p search-lab down --rmi local`.

## Task 2: Watch the build cache and inspect the image

Build the real `booking` image twice from its folder and read which steps run:

```bash
docker build --progress=plain -t booking-cache:1 code/booking 2>&1 | grep -E 'CACHED|go mod download|go build'
docker build --progress=plain -t booking-cache:1 code/booking 2>&1 | grep -E 'CACHED|go mod download|go build'
```

Expected on the second run: every step reports `CACHED`.

Now change only source code, then only the module list. Use a throwaway copy so the stage stays clean:

```bash
cp -R code/booking /tmp/booking-cache && cd /tmp/booking-cache
echo '// cache test' >> main.go
docker build --progress=plain -t booking-cache:2 . 2>&1 | grep -E 'CACHED|RUN'
echo '// cache test' >> go.mod
docker build --progress=plain -t booking-cache:3 . 2>&1 | grep -E 'CACHED|RUN'
```

Expected:

| Change | `go mod download` | `go build` |
|---|---|---|
| `main.go` only | `CACHED` | runs |
| `go.mod` | runs | runs |

Compare stage sizes and read the layers:

```bash
docker build -q --target builder -t booking-cache:builder .
docker image ls booking-cache
docker history booking-cache:1
docker image inspect -f '{{json .Config.Env}}' booking-cache:1
cd - >/dev/null && rm -rf /tmp/booking-cache
```

Expected:

```text
booking-cache   builder   …   hundreds of MB   (Go toolchain + module cache)
booking-cache   1         …   ~20–30MB         (Alpine + one binary)
["PATH=…","DATABASE_URL=postgresql://postgres:postgres@booking-db:5432/booking"]
```

- **`--target builder`** stops at the named stage. Use it to debug a failing build stage.
- **`touch` is not enough:** BuildKit keys `COPY` layers on file content, not modification time, so `touch main.go` leaves every step `CACHED`. Change file contents to test invalidation.
- **`docker history`** lists one row per instruction. `COPY` and `RUN` rows have a size. `ENV`, `EXPOSE`, `USER` and `CMD` rows are `0B` because they only change image config.
- **The `ENV DATABASE_URL` in `code/booking/Dockerfile:22` is visible to anyone who pulls the image.** It holds only a local default password, and Compose overrides it at runtime. Stage 5 removes it.
- **`--no-cache`** forces every step to run. Use it when a `RUN apk add` or `go mod download` must fetch fresh packages.

If it fails:

| You see | Likely cause | First command |
|---|---|---|
| Nothing is ever `CACHED` | `.dockerignore` misses a file that changes on every build, so `COPY . .` busts the cache | `docker build --progress=plain …` and find the first non-cached step |
| `go mod download` runs on every source edit | `COPY . .` comes before `go mod download` | Reorder the Dockerfile |
| `failed to solve: … not found` for `--target` | Stage name typo | `grep -n ' AS ' Dockerfile` |

Clean up: `docker image rm booking-cache:1 booking-cache:2 booking-cache:3 booking-cache:builder`.

## Task 3: Rebuild or reconfigure one service

**Rebuild one service after a code change.** Edit a log string in `code/booking/main.go` (undo it afterwards with `git restore stages/launchpad/code/booking/main.go`), then:

```bash
docker compose ps -q > /tmp/before.txt
docker compose up -d --build --no-deps --wait booking
docker compose ps -q > /tmp/after.txt
diff /tmp/before.txt /tmp/after.txt
```

Expected: exactly one container ID changed (booking's).

- **`--build`** rebuilds the image before starting. Without it, `up` reuses the existing `launchpad-booking` image.
- **`--no-deps`** stops Compose from also starting or recreating booking's `depends_on` services.
- `docker compose build booking` followed by `docker compose up -d booking` does the same thing in two steps. To update a pulled base image tag (such as `redis:7-alpine`), run `docker compose pull redis && docker compose up -d redis`.
- Inspect running processes inside a service without opening a shell using `docker compose top <svc>`.

**Change configuration.** Compose has three commands that look alike but do different things:

| Command | Re-reads `docker-compose.yml` and `.env`? | Replaces the container? |
|---|---|---|
| `docker compose restart booking` | **No** | No (same container, process restarted) |
| `docker compose up -d booking` | Yes | Only if the resolved config or image changed |
| `docker compose up -d --force-recreate booking` | Yes | Always |

Prove it with `JWT_SECRET`:

```bash
docker compose exec booking printenv JWT_SECRET
sed -i.bak 's/^JWT_SECRET=.*/JWT_SECRET=rotated-local-secret/' .env
docker compose restart booking && docker compose exec booking printenv JWT_SECRET    # old value
docker compose up -d --wait && docker compose exec booking printenv JWT_SECRET       # new value
mv .env.bak .env && docker compose up -d --wait                                      # put it back
```

- `up -d` recreates **every** service whose resolved config uses `JWT_SECRET` (`identity`, `flight`, `booking`). Tokens issued before the change stop working.
- **See what Compose will actually run:** `docker compose config booking` prints the merged YAML with `.env` values filled in. It prints secrets, so never paste its output into a ticket.

**Two different env files:**

| Mechanism | Where it lives | What it does |
|---|---|---|
| `.env` next to the compose file (or `--env-file`) | Project folder | Fills `${VAR}` placeholders **in the YAML**. The container sees only what `environment:` passes through |
| `env_file:` under a service | Service definition | Injects every `KEY=value` line **into that container's environment** |

Launchpad uses only the first one.

If it fails:

| You see | Likely cause | First command |
|---|---|---|
| Code change not visible after `up -d` | No `--build`, so the old image was reused | `docker compose up -d --build booking` |
| Env change not visible | Used `restart` | `docker compose up -d booking` |
| `up -d booking` also restarted the databases | Missing `--no-deps` | Add `--no-deps` |

## Task 4: Tag, push, pull and run by digest

A **registry** stores images by name. A **tag** (`:0.1.0`) is a movable pointer to an image. A **digest** (`@sha256:…`) is the hash of its manifest and never moves. Run a throwaway registry on port `5001`:

```bash
docker run -d --name apollo-registry -p 5001:5000 registry:2
docker tag launchpad-booking localhost:5001/apollo/booking:0.1.0
docker push localhost:5001/apollo/booking:0.1.0
```

Expected (last line):

```text
0.1.0: digest: sha256:… size: …
```

Delete the local copy, pull it back, and pin the digest:

```bash
docker image rm localhost:5001/apollo/booking:0.1.0
docker pull localhost:5001/apollo/booking:0.1.0
DIGEST=$(docker image inspect -f '{{index .RepoDigests 0}}' localhost:5001/apollo/booking:0.1.0)
echo "$DIGEST"
docker run --rm --entrypoint /app/booking-service "$DIGEST" --help 2>&1 | head -n 2 || true
```

Prove that tags move and digests do not:

```bash
docker tag launchpad-search localhost:5001/apollo/booking:0.1.0     # wrong image, same tag
docker push localhost:5001/apollo/booking:0.1.0
docker pull "$DIGEST"                                               # still the original booking image
```

- **Pushing to `localhost`** works without TLS because Docker trusts `127.0.0.0/8` registries as insecure by default. Any other host needs TLS or an `insecure-registries` daemon setting.
- **Remote registries** need `docker login <registry>` first. Docker Hub rate-limits anonymous pulls.
- **Where this comes back:** Ignition loads images into kind with `kind load docker-image` instead of a registry. Stage 5 pushes to GHCR from CI and deploys by tag.

If it fails:

| You see | Likely cause | First command |
|---|---|---|
| `An image does not exist locally with the tag` | Wrong source name | `docker image ls \| grep launchpad` |
| `http: server gave HTTP response to HTTPS client` | Registry host is not `localhost` / `127.0.0.1` | Use `localhost:5001` |
| `no basic auth credentials` / `denied` | Not logged in to a remote registry | `docker login <registry>` |
| `RepoDigests` is empty | Image was never pushed or pulled | Push it, then inspect again |

Clean up: `docker rm -f apollo-registry && docker image rm localhost:5001/apollo/booking:0.1.0`.

## Task 5: Start commands, PID 1 and stop signals

An image's config holds two start fields:

| Field | Role | Override with |
|---|---|---|
| `ENTRYPOINT` | The program that always runs | `docker run --entrypoint …`, Compose `entrypoint:` |
| `CMD` | Default arguments (or the whole command if there is no `ENTRYPOINT`) | Arguments after the image name, Compose `command:` |

Each field can be written in one of two forms:

- **Exec form**, `CMD ["/app/booking-service"]`: the binary itself is **PID 1**.
- **Shell form**, `CMD /app/booking-service`: `/bin/sh -c` is PID 1 and your program is its child.

**PID 1 is special.** The kernel does not apply a signal's default action ("terminate") to PID 1. A process there only stops on `SIGTERM` if it installs a handler. `docker stop` sends `SIGTERM`, waits 10 seconds, then sends `SIGKILL`.

```bash
docker run -d --name pid1-test alpine:3.20 sleep 300
time docker stop pid1-test
docker inspect -f 'ExitCode={{.State.ExitCode}}' pid1-test
docker rm pid1-test

docker run -d --init --name pid1-test alpine:3.20 sleep 300
time docker stop pid1-test
docker inspect -f 'ExitCode={{.State.ExitCode}}' pid1-test
docker rm pid1-test
```

Expected:

| Run | `docker stop` takes | Exit code | Why |
|---|---|---|---|
| plain | ~10 s | `137` (128 + SIGKILL 9) | `sleep` as PID 1 ignores `SIGTERM`, so Docker escalates to `SIGKILL` |
| `--init` | under 1 s | `143` (128 + SIGTERM 15) | `tini` is PID 1, forwards `SIGTERM`, and `sleep` dies by default action |

Read the start commands Launchpad actually uses:

```bash
for s in booking identity frontend; do
  docker image inspect -f "$s entrypoint={{json .Config.Entrypoint}} cmd={{json .Config.Cmd}}" launchpad-$s
done
time docker compose stop booking && docker compose start booking
```

- All six Apollo images use exec form, for example `["uvicorn","main:app",…]` and `["nginx","-g","daemon off;"]`.
- **`daemon off;`** keeps nginx in the foreground. A foreground process is what keeps a container alive; a program that forks into the background exits PID 1 and the container stops with code `0`.
- **Debug an image that will not start:** run `docker compose run --rm --no-deps --entrypoint sh booking`. You get a shell with the service's image, env and mounts, and none of its start command.
- **Where this comes back:** Kubernetes sends the same `SIGTERM` and waits `terminationGracePeriodSeconds` (Stage 4).

:::caution[Unverified]
Whether the Go and Python services stop well before the 10-second timeout depends on how Gin and uvicorn handle `SIGTERM` as PID 1. Time `docker compose stop booking` yourself and record the result.
:::

If it fails:

| You see | Likely cause | First command |
|---|---|---|
| Every `docker stop` takes 10 s, exit `137` | PID 1 ignores `SIGTERM` (shell form, or no handler) | `docker inspect -f '{{json .Config.Cmd}}' <image>`; use exec form or `--init` |
| Container exits `0` straight after start | Main process went to the background or finished | `docker logs <c>`; run it in the foreground |
| `--entrypoint` ignored your arguments | Arguments after the image become `CMD`, appended to the new entrypoint | Put the full command after the image name |

## Task 6: The container debugging ladder

Use the same order every time, and stop when you know the cause. It mirrors the course's Kubernetes evidence ladder.

<DiagnosticTree
  title="Container Debugging Triage (Tasks 6–10)"
  subtitle="Pick the symptom you see to jump straight to the owner, first diagnostic command, and fix."
  branches={[
    {
      id: "restarting",
      symptom: "Restarting (3)",
      badge: "uvicorn exit",
      tone: "danger",
      owner: "Startup config or DB auth (identity)",
      command: "docker compose logs --tail=40 -t identity",
      lookFor: "psycopg2.OperationalError or Application startup failed before uvicorn binds :8080.",
      fix: "Fix DATABASE_URL / .env credentials and run docker compose up -d --wait identity."
    },
    {
      id: "unhealthy",
      symptom: "Up (unhealthy)",
      badge: "/readyz 503",
      tone: "warn",
      owner: "Downstream dependency (Go services)",
      command: "docker inspect -f '{{json .State.Health}}' launchpad-booking-1 | jq '{Status, FailingStreak, last: .Log[-1].Output}'",
      lookFor: "503 Service Unavailable JSON detail naming the unreachable DB or upstream service.",
      fix: "Run getent hosts + nc -zv against the named dependency, then restore that DB or service."
    },
    {
      id: "oom-137",
      symptom: "Exited (137)",
      badge: "SIGKILL",
      tone: "danger",
      owner: "OOM kill or 10s stop timeout",
      command: "docker inspect -f 'OOM={{.State.OOMKilled}} Exit={{.State.ExitCode}}' <container>",
      lookFor: "OOMKilled=true (hit cgroup memory cap) or OOMKilled=false after docker stop (PID 1 ignored SIGTERM).",
      fix: "Raise memory limit / fix leak for OOM, or use exec-form CMD / --init so PID 1 handles SIGTERM."
    },
    {
      id: "port-in-use",
      symptom: "address already in use",
      badge: "Host port clash",
      tone: "control",
      owner: "Host process or other container",
      command: "docker ps --filter publish=8081 --format '{{.Names}} {{.Ports}}' && ss -ltnp 'sport = :8081'",
      lookFor: "A squatter container in docker ps or a host PID in ss (Linux) / lsof (macOS).",
      fix: "Stop the conflicting listener or remap the host port with ports: !override in an override file."
    },
    {
      id: "ro-fs",
      symptom: "Read-only file system",
      badge: "Exited (1)",
      tone: "warn",
      owner: "Missing tmpfs or wrong log/temp path",
      command: "docker compose logs --tail=20 frontend",
      lookFor: "Permission denied or Read-only file system (errno 30) on /var/run or /tmp/*_temp.",
      fix: "Keep read_only: true and point writable paths to /tmp backed by tmpfs: [/tmp]."
    }
  ]}
/>

| Rung | Command | Answers |
|---|---|---|
| 1 Status | `docker compose ps -a` | Running, restarting, exited (with code), healthy or unhealthy? |
| 2 Events | `docker events --since 10m --filter label=com.docker.compose.service=<svc>` | Is it dying and restarting in a loop? How often? |
| 3 State | `docker inspect -f '{{json .State}}' <container> \| jq` | `ExitCode`, `OOMKilled`, `Error`, `RestartCount`, last health probe output |
| 4 Logs | `docker compose logs --tail=80 -t <svc>` | What did the process print before it died? Works on exited containers too |
| 5 Behaviour | `curl` from the host, then `docker compose exec <peer> wget -qO- http://<svc>:<port>/readyz` | Does a real request work from each place? |

Read the last health probe directly:

```bash
docker inspect -f '{{json .State.Health}}' launchpad-booking-1 | jq '{Status, FailingStreak, last: .Log[-1].Output}'
```

Common healthcheck outputs and what they prove:

- `503 Service Unavailable`: the probe tool ran and reached the process, but `/readyz` failed a dependency check (check upstream services).
- `connection refused`: the app is not listening yet or exited.
- `executable file not found`: the probe binary (e.g. `wget`) is missing from the image.
- Timeout: the app is hung or overloaded.
- **`depends_on: condition: service_healthy`** only orders the *first* start. A dependency becoming unhealthy later does not stop dependents.

Exit codes you will see:

| Code | Meaning | Typical Launchpad cause |
|---|---|---|
| `0` | Main process finished normally | A command that is not a long-running server |
| `1` | Application error | nginx `[emerg]` config or filesystem error |
| `3` | uvicorn startup failure | `identity` could not connect to its database (Task 7) |
| `126` | Command found but not executable | Missing `+x` on a copied script |
| `127` | Command not found | Wrong path in `CMD` / `--entrypoint` |
| `137` | `SIGKILL` | OOM kill (`OOMKilled=true`) or `docker stop` timeout |
| `143` | `SIGTERM` | Clean stop |

When the container restarts too fast to `exec` into, start a shell with the same config instead:

```bash
docker compose run --rm --no-deps --entrypoint sh <svc>
```

If `exec` fails with `exec: "sh": not found` on a minimal image without a shell, run tools already inside the image (`docker compose exec <svc> wget …`) or attach a helper container on the project network (`docker run --rm --network launchpad_apollo-airlines busybox …`).

## Task 7: Fault — a container that exits immediately

How a service reacts to a bad database setting depends on its code:

| Service | On startup, if the database is unreachable | What Compose shows |
|---|---|---|
| `identity` (Python) | The FastAPI `lifespan` opens a connection (`code/identity/main.py:62-66`). If that fails, uvicorn aborts and the process exits | `Restarting (3)`, `RestartCount` climbing |
| `flight`, `booking` (Go) | `initDB()` retries for 15 s, logs `DB connection timeout`, and **keeps serving** (`code/booking/main.go:83-106`) | `Up (unhealthy)`, `/readyz` 503 (Task 8) |

Inject a wrong password into `identity`:

```bash
cat > /tmp/fault-identity.yaml <<'EOF'
services:
  identity:
    environment:
      DATABASE_URL: postgresql://${POSTGRES_USER}:wrong-password@identity-db:5432/identity
EOF
docker compose -f docker-compose.yml -f /tmp/fault-identity.yaml up -d --no-deps identity
sleep 15
```

Work the ladder:

```bash
docker compose ps -a identity
docker inspect -f 'restarts={{.RestartCount}} exit={{.State.ExitCode}}' launchpad-identity-1
docker compose logs --tail=20 identity
curl -s localhost:8082/readyz
```

Expected:

```text
launchpad-identity-1   …   Restarting (3) 2 seconds ago
restarts=4 exit=3
… psycopg2.OperationalError: connection to server at "identity-db" (172.…), port 5432 failed: FATAL:  password authentication failed for user "postgres"
… ERROR:    Application startup failed. Exiting.
{"detail":"identity not ready: …","status":"error"}
```

- `restart: always` restarts the container after each exit, with a growing back-off delay. It cannot fix a bad config.
- `booking` turns unready because its `/readyz` checks `identity`.

Restore: `docker compose up -d --wait identity` (base file only, so Compose recreates it with the right `DATABASE_URL`).

Two more quick exits to recognise:

```bash
docker run --name quick alpine:3.20 echo hi; docker ps -a --filter name=quick      # Exited (0)
docker run --rm --entrypoint /app/booking launchpad-booking; echo "exit=$?"        # wrong path: exit=127
docker rm quick
```

If it fails:

| You see | Likely cause | First command |
|---|---|---|
| `Restarting (3)` on `identity` | Database URL, password or host wrong, or database not ready | `docker compose logs --tail=40 identity` |
| `Exited (0)` straight away | Command is not a long-running server | `docker inspect -f '{{json .Config.Cmd}}' <image>` |
| `Exited (127)` | Wrong command path | `docker compose run --rm --no-deps --entrypoint sh <svc> -c 'ls -l /app'` |
| `Exited (137)` with `OOMKilled=true` | Memory limit | `docker inspect -f '{{.State.OOMKilled}}' <c>` |

## Task 8: Fault — a service that cannot reach its database

Inject a hostname typo into `booking`:

```bash
cat > /tmp/fault-booking.yaml <<'EOF'
services:
  booking:
    environment:
      DATABASE_URL: postgresql://${POSTGRES_USER}:${POSTGRES_PASSWORD}@bookingdb:5432/booking
EOF
docker compose -f docker-compose.yml -f /tmp/fault-booking.yaml up -d --no-deps booking
sleep 60
```

Work the ladder:

```bash
docker compose ps booking
docker compose logs --tail=10 booking
curl -s localhost:8082/healthz; echo; curl -s localhost:8082/readyz; echo
docker compose exec booking getent hosts bookingdb || echo "bookingdb: no such name"
docker compose exec booking getent hosts booking-db
docker compose exec booking nc -zv -w 2 booking-db 5432
```

Expected:

```text
launchpad-booking-1   …   Up About a minute (unhealthy)   0.0.0.0:8082->8082/tcp
… "DB not ready (will retry): dial tcp: lookup bookingdb on 127.0.0.11:53: no such host"
… "DB connection timeout: context deadline exceeded"
{"status":"ok"}
{"detail":"DB not reachable","status":"error"}
bookingdb: no such name
172.…  booking-db
booking-db (172.…:5432) open
```

- **No restart loop:** the Go service keeps running, so `restart: always` never fires. Look at the health column and `/readyz`, not only "Up".
- **Health takes ~50 s to turn `unhealthy`**: `interval: 5s` × `retries: 10`. Before that it shows `(health: starting)`.
- **Split the problem in three:** does the name resolve (`getent`)? Is the port open (`nc -zv`)? Does the database accept the login?

Variants to try (restore between each):

| Change in the override | Log line you get | Fix |
|---|---|---|
| Host `bookingdb` | `lookup bookingdb … no such host` | Use the Compose service name `booking-db` |
| Password `wrong-password` | `password authentication failed for user "postgres"` | Match `.env`. If you changed `.env` *after* the volume was created, Postgres keeps the old password (see the walkthrough's troubleshooting table) |
| Host `localhost` | `dial tcp 127.0.0.1:5432: connect: connection refused` | `localhost` is the booking container itself |
| `networks: !override [default]` on booking | `no such host` for **every** service name | Put both containers on `apollo-airlines` |

Restore: `docker compose up -d --wait booking`.

If it fails:

| You see | Likely cause | First command |
|---|---|---|
| `getent` finds nothing for the right name | Containers are on different networks | `docker inspect -f '{{json .NetworkSettings.Networks}}' <c> \| jq 'keys'` |
| `nc` says `Connection refused` | Database is stopped or still starting | `docker compose ps booking-db` |
| `nc` open but login fails | Credentials mismatch | `docker compose logs --tail=20 booking-db` |

## Task 9: Fault — a port clash

Docker publishes `8081:8081` by binding host port 8081. Only one process can hold it, so whichever binds first wins.

**Case A: a host process holds the port.**

```bash
docker compose stop flight
python3 -m http.server 8081 --bind 0.0.0.0 >/dev/null 2>&1 &
SQUATTER=$!
docker compose start flight
```

Expected (wording varies by version):

```text
Error response from daemon: … failed to bind host port for 0.0.0.0:8081 …: address already in use
```

Find the holder with an OS tool. `docker compose ps` cannot see it:

```bash
ss -ltnp 'sport = :8081'                        # Linux (add sudo to see other users' processes)
lsof -nP -iTCP:8081 -sTCP:LISTEN                # macOS
kill "$SQUATTER" && docker compose start flight
```

**Case B: a container from another project holds the port.**

```bash
docker compose stop flight
docker run -d --name squatter -p 8081:80 nginx:1.27-alpine
docker compose start flight                      # … Bind for 0.0.0.0:8081 failed: port is already allocated
docker ps --filter publish=8081 --format '{{.Names}} {{.Ports}}'
docker rm -f squatter && docker compose start flight
```

- On Linux, `ss` shows a Docker-published port as owned by `docker-proxy` (or shows no process at all), so use `docker ps --filter publish=<port>` to name the container.
- On Docker Desktop, the host side of a published port belongs to the Desktop backend process, not to `docker-proxy`.

**Remap instead of stopping the other program.** Compose merges `ports:` lists, so a plain override *adds* a mapping. Use `!override` (Compose 2.24 or newer) to replace the list:

```bash
cat > /tmp/ports.yaml <<'EOF'
services:
  flight:
    ports: !override
      - "18081:8081"
EOF
docker compose -f docker-compose.yml -f /tmp/ports.yaml up -d --no-deps --wait flight
curl -s localhost:18081/healthz
docker compose exec booking wget -qO- http://flight:8081/healthz
```

Expected: both return `{"status":"ok"}`.

- Containers still use `flight:8081`. Remapping changes only the **host** side.
- **The browser UI now fails to load flights.** The frontend bundle has `http://localhost:8081` compiled in (`VITE_FLIGHT_URL`, `docker-compose.yml:9`). To fix the UI, rebuild `frontend` with the new `args:` value too.

Restore: `docker compose up -d --wait flight`.

If it fails:

| You see | Likely cause | First command |
|---|---|---|
| `address already in use` | A host process holds the port | `ss -ltnp 'sport = :<port>'` / `lsof -nP -iTCP:<port> -sTCP:LISTEN` |
| `port is already allocated` | Another container holds it | `docker ps --filter publish=<port>` |
| Override added a second mapping instead of replacing | No `!override` tag | `docker compose -f … -f … config flight` |
| API works on the new port, UI does not | `VITE_*` baked at build time | `docker compose up -d --build frontend` after changing its `args:` |

## Task 10: Fault — a read-only filesystem crash

`frontend` runs nginx with `read_only: true`. nginx writes its pid and temp files under `/tmp` (`code/frontend/nginx.conf:2,16-20`), which is a `tmpfs`. Remove the `tmpfs` with `!reset`:

```bash
cat > /tmp/fault-frontend.yaml <<'EOF'
services:
  frontend:
    tmpfs: !reset []
EOF
docker compose -f docker-compose.yml -f /tmp/fault-frontend.yaml up -d --no-deps frontend
sleep 10
docker compose ps -a frontend
docker compose logs --tail=5 frontend
```

Expected:

```text
launchpad-frontend-1   …   Restarting (1) …
nginx: [emerg] mkdir() "/tmp/client_temp" failed (30: Read-only file system)
```

- The fix is to give the process a writable place for scratch files (a `tmpfs`), not to drop `read_only`.

Restore: `docker compose up -d --wait frontend`.

If it fails:

| You see | Likely cause | First command |
|---|---|---|
| `Read-only file system` naming a path outside `/tmp` | The app writes somewhere other than `/tmp` | Point that path at `/tmp` in the app's config, or mount a `tmpfs` there |
| `Permission denied` on `/tmp/...` | `/tmp` exists but the non-root user cannot write it | `docker compose exec <svc> ls -ld /tmp` |

## Task 11: Back up and restore a database volume

A named volume survives container removal, but not `down -v`, `docker volume rm` or a dead disk. Take a logical backup first:

```bash
docker compose exec -T booking-db sh -c 'pg_dump -U "$POSTGRES_USER" --clean --if-exists booking' > /tmp/booking.sql
docker compose exec -T booking-db sh -c 'psql -U "$POSTGRES_USER" -d booking -tAc "SELECT count(*) FROM bookings;"'
```

Destroy only `booking-db`'s data:

```bash
docker compose stop booking && docker compose rm -sf booking-db
docker volume rm launchpad_booking-db-data
docker compose up -d --wait booking-db          # empty volume: init.sql runs again
docker compose exec -T booking-db sh -c 'psql -U "$POSTGRES_USER" -d booking -q' < /tmp/booking.sql
docker compose exec -T booking-db sh -c 'psql -U "$POSTGRES_USER" -d booking -tAc "SELECT count(*) FROM bookings;"'
docker compose up -d --wait booking
```

Expected: the second count equals the first.

- **`--clean --if-exists`** makes the dump drop each table before recreating it. Without it, the replay collides with the tables `init.sql` just created.
- **`exec -T`** turns off the pseudo-terminal so redirecting with `<` and `>` works.
- **Where the volume lives:** `docker volume inspect launchpad_booking-db-data` shows its `Mountpoint`. On Docker Desktop, that path is inside the Desktop VM.

If it fails:

| You see | Likely cause | First command |
|---|---|---|
| `volume is in use` | A container (even a stopped one) still references it | `docker ps -a --filter volume=launchpad_booking-db-data` |
| `relation "bookings" already exists` | Dump taken without `--clean` | Re-dump with `--clean --if-exists` |
| Garbled dump file | Used `exec` without `-T` | Add `-T` |

## Task 12: Reclaim disk without losing data

```bash
docker system df
docker compose down --rmi local            # removes project containers, network, and locally built images
docker image prune                         # dangling (untagged) images only
docker builder prune --filter until=72h    # BuildKit cache older than 3 days (or omit --filter to clear all)
docker image prune -a                      # every image no container uses (re-pulls and rebuilds later)
docker volume ls
```

| Command | Removes | Safe during the course? |
|---|---|---|
| `docker compose down` | Containers, project network (keeps images and named database volumes) | Yes |
| `docker compose down -v` | Containers, network, **and named volumes** | **No**, destroys database rows |
| `docker compose down --rmi local` | Containers, network, locally built images (keeps pulled images and volumes) | Yes |
| `docker image prune` | Untagged leftovers from rebuilds | Yes |
| `docker builder prune` | Build cache | Yes; costs build time |
| `docker image prune -a` | Images not used by any container, including stopped stages' images | Yes, but kind node images and `apollo11/*` builds must be pulled or rebuilt |
| `docker volume prune` | Volumes not used by a container. On current Engine versions only *anonymous* volumes unless you add `-a` | Check `docker volume ls` first |
| `docker system prune -a --volumes` | Everything unused, including **named database volumes** of stopped stacks | **No**: this is `down -v` for every project at once |

- Run `docker compose down` (without `-v`) before pruning images. A running stack keeps its images, but stopped containers also keep theirs.
- **Docker Desktop (macOS/Windows):** the disk and memory limits that apply to `df` and builds are the Docker Desktop VM's (**Settings → Resources**), not the host's.

## Task 13: Optional services with Compose profiles

`dozzle` (a container log viewer) defines `profiles: ["tools"]`, so a plain `docker compose up -d` or `docker compose config --services` skips it.

```bash
docker compose config --profiles                    # tools
docker compose --profile tools up -d dozzle         # http://localhost:8085
docker compose --profile tools ps dozzle
docker compose --profile tools rm -sf dozzle
```

- **Security note:** `dozzle` mounts `/var/run/docker.sock` read-only. Marking the socket file `:ro` does **not** make the Docker API read-only; any process that can speak to that socket can control the daemon. That is why `dozzle` is opt-in via a profile.

## Break and fix

Restore with `git restore docker-compose.yml && docker compose up -d --wait` unless a challenge says otherwise.

1. **Second `search` instance without a rebuild.** Add a service `search-2` to `docker-compose.yml` that reuses the `launchpad-search` *image* (no second build), listens on host port `8093`, and passes the same hardening and healthcheck as `search`.
2. **Isolate Redis.** Put `redis` on a new Compose network `cache` that only `notification` joins, while everything else in Launchpad stays healthy.
3. **Trace a dependency failure without logs.** Run `docker compose stop flight-db`. Using only `docker inspect` `.State.Health` data (no `docker compose logs`), identify which services turn unhealthy and in what order. Restore with `docker compose start flight-db`.
4. **Reclaim space without losing database rows.** Free Launchpad's locally built images and build cache without deleting `identity-db-data`, then prove the volume and its rows survive a restart.
5. **Containerise `identity` (Python/FastAPI) from scratch.** Copy `stages/launchpad/code/identity` to `/tmp/identity-lab`, delete its `Dockerfile`, write a clean `Dockerfile` (with `requirements.txt` cached before `COPY . .`, `PYTHONUNBUFFERED=1`, non-root `USER apollo`, `--host 0.0.0.0`, and `EXPOSE 8080`) plus `.dockerignore`, build it, and verify it passes `--read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges` (clean up `/tmp/identity-lab` and the test image afterward).

<details>
<summary>How to check / solutions</summary>

1. Add under `services:` a block with `image: launchpad-search`, `ports: ["8093:8083"]`, and the same `environment`, `read_only`, `tmpfs`, `security_opt`, `cap_drop`, `healthcheck`, `networks`, and `depends_on` as `search`. Check: `docker compose up -d --wait search-2 && curl -s localhost:8093/readyz` returns `200` and `docker compose ps search-2` shows `(healthy)`. Using `image:` instead of `build:` avoids building a second copy.
2. Add `networks: { cache: {} }` at the top level; set `redis.networks: [cache]` and `notification.networks: [apollo-airlines, cache]`. Check: `docker compose exec notification wget -qO- localhost:8084/readyz` succeeds, and `docker compose exec booking getent hosts redis` returns nothing (exit `2`).
3. `flight-db` stops → `flight`'s `/readyz` returns `503` → `search` and `booking` (which call `flight`'s readiness) follow. `.State.Health.Log[-1].Output` shows `503` for each and `FailingStreak` climbs from `flight` first; `identity`, `notification` and `frontend` stay healthy.
4. Run `docker compose down --rmi local` then `docker builder prune`. Check: `docker volume ls | grep identity-db-data` still lists the volume; `docker compose up -d --build --wait` and the identity row query from [Launchpad Step 6](../launchpad.md#step-6-see-which-data-survives-a-restart-and-a-recreate) still return your user.
5. In `/tmp/identity-lab/Dockerfile`: start from `python:3.12-slim`, set `ENV PYTHONUNBUFFERED=1`, `COPY requirements.txt .` and `RUN pip install --no-cache-dir -r requirements.txt` before `COPY . .`, create user `apollo` with `chown`, set `USER apollo`, and end with `CMD ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8080"]`. Verify `docker build -t identity-lab:1 /tmp/identity-lab` succeeds and `docker run --rm --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges identity-lab:1 python -c "import fastapi, uvicorn; print('ok')"` prints `ok`, then clean up `rm -rf /tmp/identity-lab && docker image rm identity-lab:1`.

</details>

## Check yourself

<details>
<summary>You edit <code>JWT_SECRET</code> in <code>.env</code> and run <code>docker compose restart</code>. Logins still use the old secret. Why, and what is the fix?</summary>

`restart` restarts the existing container with its existing config and never re-reads `.env`. Run `docker compose up -d`, which re-resolves the config and recreates every service whose environment changed.
</details>

<details>
<summary><code>identity</code> shows <code>Restarting (3)</code> but <code>booking</code> with the same kind of database error shows <code>Up (unhealthy)</code>. Why the difference?</summary>

`identity` connects in its FastAPI `lifespan` and exits when that fails, so `restart: always` loops it. The Go services retry for 15 s, log a timeout and keep serving, so the process never exits. Their `/readyz` returns 503 and the healthcheck marks them unhealthy.
</details>

<details>
<summary><code>docker compose up</code> fails with <code>address already in use</code> on 8081, and <code>docker compose ps</code> shows nothing on that port. What do you run next?</summary>

`ss -ltnp 'sport = :8081'` (Linux) or `lsof -nP -iTCP:8081 -sTCP:LISTEN` (macOS) to find the host process, and `docker ps --filter publish=8081` for containers in other projects. `docker compose ps` only lists this project's containers.
</details>

<details>
<summary>You move <code>flight</code> to host port 18081. <code>curl localhost:18081</code> works, but the UI cannot list flights. Why?</summary>

The frontend's JavaScript was built with `VITE_FLIGHT_URL=http://localhost:8081` and runs in the browser on the host. Rebuild `frontend` with the new URL in its build `args:`.
</details>

<details>
<summary>Why does <code>docker stop</code> take 10 seconds on <code>alpine sleep 300</code> and end with exit code 137?</summary>

`sleep` is PID 1 with no `SIGTERM` handler, and the kernel does not apply default signal actions to PID 1. Docker waits the 10-second timeout and sends `SIGKILL` (128 + 9 = 137). `--init`, or a program that handles `SIGTERM`, stops it cleanly with 143.
</details>

<details>
<summary>You re-push a different image as <code>apollo/booking:0.1.0</code>. Which reference still gives you the original?</summary>

The digest, `localhost:5001/apollo/booking@sha256:…`. Tags are movable pointers; a digest is the content hash.
</details>

<details>
<summary>A service shows <code>Up 2 minutes (unhealthy)</code>. Is the process dead?</summary>

No. The process is still running, and the healthcheck command is failing. Read `.State.Health.Log[-1]` to see whether the probe hit connection refused, could not run, timed out, or got an error status such as `503` from `/readyz`.
</details>

<details>
<summary>Which <code>down</code> flag destroys database rows?</summary>

`-v` removes named volumes, which hold the Postgres data. `--rmi local` removes locally built images only.
</details>

Related: [Launchpad walkthrough](../launchpad.md) · [Process, image, and container](../learn/containers/process-image-container.md) · [Images and runtime configuration](../learn/containers/images-and-configuration.md) · [Networks and clients](../learn/containers/networks-and-clients.md) · [State and dependencies](../learn/containers/state-and-dependencies.md)

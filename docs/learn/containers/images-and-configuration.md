---
title: "Images and runtime configuration"
description: "Build-time vs runtime boundaries in Apollo11 Dockerfiles, .dockerignore build context, layer caching, Vite build args, and Compose .env substitution."
---

# Images and runtime configuration

*Launchpad*

:::info[What you will learn]
- Separate immutable image contents (`Dockerfile` `COPY`/`RUN`) from per-environment runtime inputs (`environment:`, `.env`, mounted files).
- Read Apollo's actual Launchpad and Stage 5 Dockerfiles, explain `.dockerignore` build-context filtering, and predict layer cache invalidation.
- Explain why `frontend/Dockerfile` bakes `ARG VITE_*` URLs into compiled JavaScript at build time while Go/Python backends read `ENV` variables at container startup.
- Diagnose why editing `.env` leaves a running container unchanged until Compose recreates it.
:::

## Separating immutable application artifacts from per-environment settings

If you hard-code a database password or host URL inside an image, that image works in only one environment and exposes credentials to anyone who can pull or run `docker history` on it. Conversely, if an image lacks its runtime binary, dependencies, or CA certificates, it cannot boot anywhere.

The engineering boundary splits inputs into two phases:

- **Build time (`docker build`):** Assembles the application code, language dependencies, system certificates, non-root user, and entrypoint binary into one immutable digest (`sha256:...`).
- **Run time (`docker run` / `docker compose up`):** Injects environment-specific URLs, credentials, ports, and feature flags when starting a container from that exact image.

<ComparisonView
  title="Build-Time Artifacts vs. Run-Time Environment Injection"
  subtitle="One immutable apollo11/booking@sha256 image runs unchanged from Launchpad Compose through Stage 5 prod—only injected configuration changes."
  left={{
    title: "Build Time (Once per Release)",
    badge: "docker build",
    tone: "control",
    summary: "Everything baked into immutable OCI layers shared identically across every cluster.",
    points: [
      {label: "Inputs", value: "Source code (.dockerignore filtered), locked deps, pinned base image"},
      {label: "Output", value: "Immutable image digest (apollo11/booking@sha256:...)"},
      {label: "React trap", value: "Vite VITE_* vars bake into JS bundles at build time—never use for runtime secrets"}
    ],
    verdict: "Never bake environment URLs, passwords, or JWT_SECRET into image layers"
  }}
  right={{
    title: "Run Time (Per Environment)",
    badge: "env / ConfigMap / Secret",
    tone: "data",
    summary: "Injected into container environ when the container starts—without rebuilding the image.",
    points: [
      {label: "Launchpad Compose", value: "booking-db:5432 + .env secrets"},
      {label: "Stage 5 Staging", value: "apollo-airlines-staging-apps ConfigMap + Secret"},
      {label: "Stage 5 Prod", value: "apollo-airlines-prod-apps ConfigMap + Secret"}
    ],
    verdict: "Same image digest promoted across environments; only runtime bindings change"
  }}
/>

| Input | Phase | Reason |
|---|---|---|
| Compiled binary, Python packages, `ca-certificates` | **Build time** (image) | Identical across every environment |
| Default listening port (`EXPOSE` / default `PORT`) | **Build time** (overridable default) | Sensible fallback; runtime `ENV` can override |
| `DATABASE_URL`, `FLIGHT_SERVICE_URL`, `REDIS_URL` | **Run time** (`environment:` / `ConfigMap`) | Service hostnames differ across Compose and Kubernetes namespaces |
| `JWT_SECRET`, `POSTGRES_PASSWORD` | **Run time** (`.env` / Kubernetes `Secret`) | Never baked into pullable OCI layers |
| Compiled SPA API endpoints (`VITE_*`) | **Build time** (`ARG`) in Vite SPAs | Bundled into static `.js` files by `npm run build` |

## Reading Apollo's real Dockerfiles and build context

Before Docker runs line 1 of a `Dockerfile`, the CLI packs the **build context** directory (for example, `./code/booking`) into a tar stream and sends it to the Docker daemon. Every `.dockerignore` file in `stages/launchpad/code/*/.dockerignore` trims this tar context so local secrets and build artifacts never leak into layers or slow down builds:

```text
# stages/launchpad/code/booking/.dockerignore
.git
.gitignore
Dockerfile
README.md
*.log
.env
```

```text
# stages/launchpad/code/frontend/.dockerignore
node_modules
dist
.git
.gitignore
.dockerignore
Dockerfile
README.md
*.log
.DS_Store
.env
.env.local
```

Without `.dockerignore`, `COPY . .` would copy host `.env` files into image layers and force Docker to send hundreds of megabytes of host `node_modules` to the daemon on every build.

### Multi-stage Go build and layer caching (`booking/Dockerfile`)

Here is Apollo's actual `stages/launchpad/code/booking/Dockerfile`:

```dockerfile
FROM golang:1.22-alpine AS builder

WORKDIR /app

COPY go.mod go.sum ./
RUN go mod download

COPY . .

RUN CGO_ENABLED=0 GOOS=linux go build -o /booking-service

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

Notice four deliberate design choices:

1. **Cache ordering:** `COPY go.mod go.sum ./` and `RUN go mod download` precede `COPY . .`. Docker hashes each instruction and its input files; editing `main.go` invalidates `COPY . .` and `go build`, while reusing the cached `go mod download` layer. Once any step misses cache, **every subsequent step in that stage rebuilds**.
2. **Multi-stage isolation:** Stage 1 (`golang:1.22-alpine`) compiles a static binary (`CGO_ENABLED=0`). Stage 2 (`alpine:3.19`) copies only `/booking-service`, leaving the Go compiler and source tree behind—shrinking image size and attack surface.
3. **Non-root identity:** Stage 2 creates `apollo` and sets `USER apollo`.
4. **Why `ENV DATABASE_URL` in Launchpad is only a fallback:** `stages/launchpad/docker-compose.yml` overrides `DATABASE_URL` at runtime from `.env` (`POSTGRES_USER`/`POSTGRES_PASSWORD`). Putting credentials in `ENV` inside a Dockerfile is discouraged; **Stages 5–7 remove `ENV DATABASE_URL` entirely** from `booking/Dockerfile` and `flight/Dockerfile`.

### Python runtime image (`identity/Dockerfile`)

```dockerfile
# stages/launchpad/code/identity/Dockerfile
FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

WORKDIR /app

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

RUN addgroup --system apollo \
    && adduser --system --ingroup apollo --no-create-home apollo

COPY --chown=apollo:apollo . .

EXPOSE 8080

USER apollo

CMD ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8080"]
```

`COPY requirements.txt .` + `pip install --no-cache-dir` follows the same least-frequently-changed cache ordering, while `PYTHONUNBUFFERED=1` ensures logs stream immediately to stdout for `docker compose logs` and Kubernetes log collectors.

### How Apollo images harden from Launchpad to Stages 5–7

Stages 1–4 use floating minor/patch tags (`golang:1.22-alpine`, `alpine:3.19`, `python:3.12-slim`, `node:20-alpine`, `nginx:alpine`) and named users (`USER apollo`, `USER nginx`). Starting in Stage 5 (`stages/stage5/code/`), Dockerfiles pin exact patch versions, run `apk upgrade --no-cache` at build time, and switch to **numeric UIDs** (`USER 10001:10001` for backends, `USER 101:101` for `frontend`) so Kubernetes `runAsNonRoot: true` can verify non-root identity directly without `/etc/passwd` lookups:

```dockerfile
# stages/stage5/code/booking/Dockerfile (Stage 2 excerpt)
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

For production/CI repeatability, tags like `:latest` can move over time; GHCR publishes immutable commit tags (`ghcr.io/darshan-raul/apollo11/stage5/booking:sha-<commit>`) backed by content-addressable `sha256` digests.

## Build-time `ARG` versus runtime `ENV`: Apollo's frontend trap

`ARG` exists **only during `docker build`**; `ENV` persists into the image config JSON and running container environment. Apollo's `stages/launchpad/code/frontend/Dockerfile` demonstrates why this distinction causes real bugs:

```dockerfile
# Stage 1: Build React app
FROM node:20-alpine AS builder

ARG VITE_IDENTITY_URL
ARG VITE_FLIGHT_URL
ARG VITE_BOOKING_URL
ARG VITE_SEARCH_URL

ENV VITE_IDENTITY_URL=$VITE_IDENTITY_URL
ENV VITE_FLIGHT_URL=$VITE_FLIGHT_URL
ENV VITE_BOOKING_URL=$VITE_BOOKING_URL
ENV VITE_SEARCH_URL=$VITE_SEARCH_URL

WORKDIR /app

COPY package.json ./
COPY package-lock.json ./
RUN npm ci

COPY . .
RUN npm run build

# Stage 2: Serve with NGINX
FROM nginx:alpine

COPY --from=builder /app/dist /usr/share/nginx/html
COPY nginx.conf /etc/nginx/nginx.conf

RUN chown -R nginx:nginx /usr/share/nginx/html

EXPOSE 3000

USER nginx

CMD ["nginx", "-g", "daemon off;"]
```

When `RUN npm run build` runs during `docker build`, Vite inlines `VITE_IDENTITY_URL`, `VITE_FLIGHT_URL`, `VITE_BOOKING_URL`, and `VITE_SEARCH_URL` directly as string literals inside `/app/dist/assets/*.js`. By the time NGINX starts in Stage 2, Node is gone and the JavaScript bundle is static text. Passing `-e VITE_BOOKING_URL=http://booking.apollo.local` at container startup **has zero effect**—which is why Stage 2 and Stage 5 rebuild `frontend` with different `--build-arg` values when switching between NodePort, Ingress, and Gateway hostnames.

| Property | `ARG` | `ENV` |
|---|---|---|
| Lifetime | Build steps inside that stage only | Persisted in OCI config JSON and running containers |
| Supplied via | `docker build --build-arg` / Compose `args:` | `ENV` in Dockerfile, `-e`, Compose `environment:` / `.env` |
| Secret safety | **Unsafe:** visible in `docker history` / build metadata | **Unsafe if set in `Dockerfile`**; inject at runtime only |

## How Compose delivers runtime configuration

`stages/launchpad/.env.example` defines the required runtime variables (copied to git-ignored `.env`):

```dotenv
POSTGRES_USER=postgres
POSTGRES_PASSWORD=apollo_local_postgres
JWT_SECRET=replace-with-a-long-random-development-secret
```

`stages/launchpad/docker-compose.yml` combines build-time `args:` for `frontend` with fail-fast runtime `${VAR:?error}` interpolation for backends:

```yaml
# stages/launchpad/docker-compose.yml (excerpts)
  frontend:
    build:
      context: ./code/frontend
      dockerfile: Dockerfile
      args:
        VITE_IDENTITY_URL: http://localhost:8080
        VITE_FLIGHT_URL: http://localhost:8081
        VITE_BOOKING_URL: http://localhost:8082
        VITE_SEARCH_URL: http://localhost:8083
    environment:
      PORT: "3000"

  booking:
    build:
      context: ./code/booking
      dockerfile: Dockerfile
    environment:
      DATABASE_URL: postgresql://${POSTGRES_USER:?Copy .env.example to .env}:${POSTGRES_PASSWORD:?Copy .env.example to .env}@booking-db:5432/booking
      FLIGHT_SERVICE_URL: http://flight:8081
      IDENTITY_SERVICE_URL: http://identity:8080
      NOTIFICATION_SERVICE_URL: http://notification:8084
      JWT_SECRET: ${JWT_SECRET:?Copy .env.example to .env}
      PORT: "8082"
```

### What image and Dockerfile directives do NOT do

- **`EXPOSE 8082` does NOT publish a port or open a firewall.** It is OCI metadata only; host port mapping requires `ports:` / `-p`.
- **`ARG` does NOT hide build arguments.** Any `ARG` used in a `RUN` command or `ENV` becomes visible in `docker history` and intermediate layer metadata.
- **Editing `.env` does NOT mutate a running process.** Linux processes read `environ` at `execve` startup; Compose only injects new values when it replaces the container (`docker compose up -d`).
- **Runtime `environment:` does NOT recompile static frontend assets.** Changing `VITE_*` requires rebuilding `frontend` (`docker compose build frontend`).

## Inspect, break, and recover: configuration propagation in Launchpad

### 1. Inspect build history and resolved Compose config

From `Apollo11/stages/launchpad/`:

```bash
docker compose config --services
docker history launchpad-booking | head -n 6
docker compose exec frontend sh -c 'grep -o "http://localhost:808[0-9]" /usr/share/nginx/html/assets/*.js | sort -u'
```

Expected output excerpt:

```text
http://localhost:8080
http://localhost:8081
http://localhost:8082
http://localhost:8083
```

Notice those four URLs live inside the static `.js` file on disk—not in `frontend`'s process environment.

### 2. Break: edit `.env` without recreating the container (and inspect a bad `PORT` or `FLIGHT_SERVICE_URL` trap)

Suppose you verify `booking`'s current `JWT_SECRET` length or `FLIGHT_SERVICE_URL` inside the running container:

```bash
docker compose exec booking env | grep -E 'PORT=|FLIGHT_SERVICE_URL='
```

```text
PORT=8082
FLIGHT_SERVICE_URL=http://flight:8081
```

If you change `JWT_SECRET` in `.env` (or edit `FLIGHT_SERVICE_URL` in `docker-compose.yml`) **without** running `docker compose up -d`, the already-running `launchpad-booking-1` process keeps its old startup `environ` in RAM—causing token verification mismatches if `identity` was recreated with the new `.env` while `booking` was not.

### 3. Recover and prove the updated runtime state

Running `docker compose up -d` detects the changed config hash on affected services, removes old containers, and starts replacement containers with the updated environment:

```bash
docker compose up -d
docker compose ps booking identity
curl -i http://localhost:8082/readyz
```

```text
HTTP/1.1 200 OK
Content-Type: application/json; charset=utf-8
{"status":"ok"}
```

## Troubleshooting image build and config drift

| Symptom | Likely cause | Diagnostic command | Fix |
|---|---|---|---|
| Browser still dials `localhost:8082` after changing frontend env | `VITE_*` was baked at `docker build` time | `docker compose exec frontend grep -rn "localhost:8082" /usr/share/nginx/html/` | Rebuild `frontend` with updated `--build-arg` / `args:` |
| `Copy .env.example to .env` error on `docker compose up` | Missing `.env` file in `stages/launchpad/` | `ls -la stages/launchpad/.env` | `cp .env.example .env` before `docker compose up` |
| Edited `.env` ignored by running container | Process read `environ` once at container start | `docker compose exec <svc> env` | Run `docker compose up -d` to recreate affected containers |
| `docker build` transfers gigabytes of `node_modules` | Missing or bypassed `.dockerignore` | `cat code/frontend/.dockerignore` | Exclude `node_modules`, `dist`, `.git`, `.env` in `.dockerignore` |

## Common misconceptions

- **"A secret inside a private image is safe."** Every registry pull, CI runner cache, and `docker history` call receives those layers until every old digest is purged.
- **"`EXPOSE 8082` opens port 8082 on my laptop."** `EXPOSE` is metadata inside the OCI config JSON; only `ports:` (`-p`) programs host port forwarding.
- **"Editing `.env` updates running containers live."** Compose must replace the container (`docker compose up -d`) for the new process to receive updated environment variables.
- **"`ARG` values disappear completely after the build."** Values embedded into `ENV`, files, or `RUN` shell history remain inspectable via `docker history`.

## Check your understanding

<details>
<summary>Why does <code>stages/launchpad/code/booking/Dockerfile</code> copy <code>go.mod</code> and <code>go.sum</code> before <code>COPY . .</code>?</summary>

So Docker caches the `go mod download` layer across Go source edits. As long as `go.mod` and `go.sum` do not change, Docker skips re-downloading modules and invalidates cache only at `COPY . .`.
</details>

<details>
<summary>You update <code>VITE_BOOKING_URL</code> in <code>environment:</code> and run <code>docker compose up -d frontend</code>, yet the browser still calls <code>http://localhost:8082</code>. Why?</summary>

Vite inlines `VITE_*` variables into static JavaScript during `RUN npm run build` inside `frontend/Dockerfile`. Runtime environment variables inside the NGINX stage are never read by the compiled `.js` bundle; you must pass new `args:` and rebuild the `frontend` image.
</details>

<details>
<summary>What breaks if you omit <code>.env</code> from <code>.dockerignore</code> and run <code>COPY . .</code> in <code>identity/Dockerfile</code>?</summary>

The local `.env` file is copied into the build context and baked directly into an immutable OCI layer, leaking development credentials into the image.
</details>

<details>
<summary>Why do Stages 5–7 change <code>USER apollo</code> to <code>USER 10001:10001</code>?</summary>

Kubernetes `runAsNonRoot: true` checks the image's numeric UID before starting the container and rejects string usernames unless a numeric UID is resolved or overridden in `securityContext`.
</details>

## Where this leads

Now that images carry code and Compose delivers runtime URLs, containers need to reach each other—and your browser needs to reach both the SPA and APIs. Next, [Networks and clients](./networks-and-clients) examines Linux `net` namespaces, Docker's embedded DNS at `127.0.0.11`, and why `localhost` means two completely different endpoints depending on who sends the request. Later, [ConfigMaps and Secrets](../workloads/configmaps-and-secrets) replaces `.env` with Kubernetes `ConfigMap` and `Secret` objects.

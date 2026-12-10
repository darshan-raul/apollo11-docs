---
title: "Images and runtime configuration"
description: "Prove build-time ARG vs runtime ENV yourself, read Apollo's Dockerfiles and .dockerignore boundaries, avoid the Vite build-time trap, and see how Compose injects .env."
---

# Images and runtime configuration

*Launchpad*

:::info[What you will build and learn]
- Separate what gets baked at **build time** (`Dockerfile`) from what gets injected at **run time** (`-e`, `.env`, Compose `environment:`).
- Prove the difference between `ARG` and `ENV` in a 30-second container build.
- Read Apollo's real `.dockerignore` and multi-stage Dockerfiles—and understand why `VITE_*` frontend URLs must be rebuilt rather than passed at runtime.
- Know why editing `.env` leaves running containers unchanged until Compose recreates them.
:::

## The rule: bake code, inject config

If you bake a database password or a service URL into an image, that image works in only one environment and leaks credentials to anyone who pulls it or inspects `docker history`. The clean rule is: **bake code and dependencies once at build time; inject environment-specific settings at run time.**

<ComparisonView
  title="Build Time vs. Run Time Configuration"
  subtitle="Bake immutable code once during docker build; inject environment URLs and secrets when containers start."
  left={{
    title: "Build Time (Dockerfile / ARG)",
    badge: "Immutable layer",
    tone: "control",
    summary: "Baked into the image snapshot once so the exact same artifact can move from your laptop to CI and clusters.",
    points: [
      {label: "App artifacts", value: "Compiled binaries, Python wheels, ca-certificates"},
      {label: "Defaults", value: "Default listening port (EXPOSE / fallback PORT)"},
      {label: "Vite SPAs", value: "VITE_* endpoints (compiled into static .js files)"},
      {label: "Never bake", value: "Passwords, JWT secrets, or cluster-specific DB URLs"}
    ],
    verdict: "Changing any build-time input (like VITE_BOOKING_URL) requires rebuilding the image."
  }}
  right={{
    title: "Run Time (-e / .env / Secret)",
    badge: "Injected at boot",
    tone: "data",
    summary: "Supplied when creating the container so one immutable image works across Compose, staging, and Kubernetes.",
    points: [
      {label: "Service URLs", value: "DATABASE_URL, FLIGHT_SERVICE_URL, REDIS_URL"},
      {label: "Secrets", value: "JWT_SECRET, POSTGRES_PASSWORD via .env or Secret"},
      {label: "Overrides", value: "ENV defaults can be overridden without rebuilding"},
      {label: "Reload rule", value: "Processes read env once at boot—recreate on edit"}
    ],
    verdict: "Editing .env leaves running containers unchanged until Compose recreates them."
  }}
/>

## Step 1: Prove build-time `ARG` vs. run-time `ENV` yourself

You do not need the Apollo repo yet. Create a tiny test image in `/tmp/config-lab` with one build-time `ARG` and one run-time `ENV`:

```bash
mkdir -p /tmp/config-lab && cd /tmp/config-lab
cat <<'EOF' > Dockerfile
FROM alpine:3.20
ARG BAKED_ENV=dev
RUN echo "$BAKED_ENV" > /baked.txt
ENV APP_MODE=default
CMD ["sh", "-c", "echo baked=$(cat /baked.txt) runtime=$APP_MODE"]
EOF
```

Build the image with `--build-arg BAKED_ENV=staging`, then run it twice:

```bash
docker build --build-arg BAKED_ENV=staging -t config-lab:v1 .
docker run --rm -e APP_MODE=prod config-lab:v1
docker run --rm -e BAKED_ENV=prod -e APP_MODE=prod config-lab:v1
```

```text
baked=staging runtime=prod
baked=staging runtime=prod
```

Notice what happened on the second run: passing `-e BAKED_ENV=prod` at runtime did **nothing** to `/baked.txt`. `ARG` only existed while `docker build` ran. `ENV` (`APP_MODE`) persisted into the container environment so `-e APP_MODE=prod` overrode it cleanly without rebuilding the image.

## Step 2: See how Apollo structures real Dockerfiles

Now look at how Apollo applies this exact split across its services in `stages/launchpad/code/`.

### 1. Keep local junk and secrets out with `.dockerignore`

Before Docker runs line 1 of a `Dockerfile`, it packages the build context directory (such as `./code/booking`) and sends it to the Docker daemon. Without `.dockerignore`, `COPY . .` can sweep local `.env` secrets or gigabytes of `node_modules` into the image:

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

### 2. Multi-stage builds and layer caching (`booking/Dockerfile` & `identity/Dockerfile`)

```dockerfile
# stages/launchpad/code/booking/Dockerfile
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

Three habits to copy in your own Dockerfiles:
- **Copy dependency manifests before source code:** `COPY go.mod go.sum ./` + `RUN go mod download` sits above `COPY . .`. When you edit Go source files, Docker reuses the cached dependency layer instead of re-downloading modules on every build. (Once any line misses cache, every line below it rebuilds.)
- **Use multi-stage builds:** Stage 1 (`golang:1.22-alpine`) compiles the binary; Stage 2 (`alpine:3.19`) copies only `/booking-service`, leaving the Go compiler and source files behind.
- **Build static binaries for Alpine (`CGO_ENABLED=0 GOOS=linux`):** Standard Go builds dynamically link against `glibc`, which is missing in Alpine's `musl`-based user space—causing a confusing `exec /app/booking-service: no such file or directory` at runtime. Setting `CGO_ENABLED=0` produces a self-contained static Linux binary that runs on Alpine or `distroless` without extra C libraries.
- **Avoid hardcoding credentials in `ENV`:** Launchpad sets a local fallback `DATABASE_URL` in `booking/Dockerfile` and overrides it from `.env` in `docker-compose.yml`—later stages remove `ENV DATABASE_URL` from the Dockerfile completely.

<LayerStack
  title="Inside booking/Dockerfile: Multi-Stage Build & Cache Boundary"
  subtitle="Click any layer or press Next → to see what stays cached on a Go code edit vs. what ships in the final image."
  direction="bottom-up"
  layers={[
    {
      id: "stage2-bin",
      name: "Stage 2 · COPY --from=builder /booking-service + USER apollo",
      badge: "~25 MB final",
      sublabel: "Only ca-certificates + compiled static binary",
      tone: "data",
      items: ["COPY --from=builder", "USER apollo", "CMD [\"/app/booking-service\"]"],
      detail: "The final runtime image starts fresh from alpine:3.19, installs ca-certificates, switches to non-root USER apollo, and copies only the compiled binary from the builder stage—no Go compiler or source code ships."
    },
    {
      id: "stage1-src",
      name: "Stage 1 · COPY . . + RUN CGO_ENABLED=0 go build",
      badge: "Rebuilds on edit",
      sublabel: "Cache invalidates here when main.go changes",
      tone: "warn",
      items: ["COPY . .", "CGO_ENABLED=0 GOOS=linux go build"],
      detail: "Because source files change often, placing COPY . . below go mod download ensures only this compile step re-runs on code edits."
    },
    {
      id: "stage1-deps",
      name: "Stage 1 · COPY go.mod go.sum ./ + RUN go mod download",
      badge: "CACHED",
      sublabel: "Skipped on source-only edits",
      tone: "control",
      items: ["COPY go.mod go.sum ./", "RUN go mod download"],
      detail: "Docker hashes go.mod and go.sum. As long as dependencies do not change, BuildKit reuses this cached layer instead of re-downloading Go modules on every build."
    },
    {
      id: "stage1-base",
      name: "Stage 1 Base · FROM golang:1.22-alpine AS builder",
      badge: "Discarded",
      sublabel: "Hundreds of MB (compiler + toolchain)",
      tone: "edge",
      items: ["Go 1.22 toolchain", "Build-only stage"],
      detail: "Provides the Go compiler and build tools for Stage 1, then gets left behind so your runtime image stays small with a minimal attack surface."
    }
  ]}
/>

Python's `identity/Dockerfile` uses the same dependency-first caching (`COPY requirements.txt .` before `COPY --chown=apollo:apollo . .`) and sets `PYTHONUNBUFFERED=1` so logs stream straight to `docker compose logs` instead of buffering in Python.

### 3. The Vite build-time trap (`frontend/Dockerfile`)

Apollo's React UI shows why the `ARG` vs. `ENV` experiment from Step 1 matters in real life:

```dockerfile
# stages/launchpad/code/frontend/Dockerfile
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

FROM nginx:alpine
COPY --from=builder /app/dist /usr/share/nginx/html
COPY nginx.conf /etc/nginx/nginx.conf
RUN chown -R nginx:nginx /usr/share/nginx/html
EXPOSE 3000
USER nginx
CMD ["nginx", "-g", "daemon off;"]
```

When `RUN npm run build` runs, Vite replaces `VITE_*` variables with literal strings inside `/app/dist/assets/*.js`. By the time NGINX starts in the final build stage, Node is gone and the JavaScript bundle is static text. Passing `-e VITE_BOOKING_URL=...` at runtime has **zero effect**—to point the browser at a new URL (like an Ingress hostname in Stage 2), you have to rebuild `frontend` with new `--build-arg` values. Never put secrets in `VITE_*`: they are shipped to every visitor's browser.

## Step 3: How Launchpad injects runtime config (`.env`)

In `stages/launchpad/`, secrets live in a git-ignored `.env` file copied from `.env.example` (`POSTGRES_USER`, `POSTGRES_PASSWORD`, `JWT_SECRET`). `docker-compose.yml` wires both build-time `args:` for `frontend` and fail-fast runtime `environment:` variables for backends:

```yaml
# stages/launchpad/docker-compose.yml (excerpts)
  frontend:
    build:
      context: ./code/frontend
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
    environment:
      DATABASE_URL: postgresql://${POSTGRES_USER:?Copy .env.example to .env}:${POSTGRES_PASSWORD:?Copy .env.example to .env}@booking-db:5432/booking
      FLIGHT_SERVICE_URL: http://flight:8081
      JWT_SECRET: ${JWT_SECRET:?Copy .env.example to .env}
      PORT: "8082"
```

The `${VAR:?message}` syntax stops Compose immediately with a clear error if `.env` is missing, rather than booting with empty passwords. Just remember: **processes read environment variables once when they start.** If you edit `.env` while containers are running, nothing changes until you run `docker compose up -d` so Compose recreates the affected containers.

## Registries, mutable tags, and immutable digests

When an image leaves your laptop (Docker Hub, GitHub Container Registry, Amazon ECR), it carries a full reference such as `ghcr.io/darshan-raul/apollo11/stage5/booking:sha-abc123`:

- **`registry/org/repo:tag`:** Without a registry hostname, Docker assumes Docker Hub (`docker.io/library/...` for official images like `postgres:15-alpine`).
- **Tags are mutable pointers:** A tag like `:latest` or `:v1` can be pushed to twice—two worker nodes pulling `:latest` ten minutes apart can quietly run completely different bytes. *(Launchpad leaves `frontend/Dockerfile`'s `FROM nginx:alpine` and optional `dozzle:latest` unpinned for local convenience; production stages pin exact versions and digests.)*
- **Digests (`@sha256:...`) are immutable:** Every OCI image manifest has a content hash (`docker inspect --format='{{index .RepoDigests 0}}' <image>`). Production GitOps pipelines pin Git commit tags (`:sha-abc123`) or full `@sha256:...` digests so rollbacks and multi-node scale-outs always run identical bytes.
- **CPU architecture (`linux/amd64` vs. `linux/arm64`):** `docker build` builds for your laptop's CPU architecture by default. Building an image on an Apple Silicon Mac (`arm64`) and pushing it to an `amd64` Linux server fails at startup with `exec format error` unless you cross-build with `--platform linux/amd64` (or publish a multi-arch manifest with `docker buildx`).

## Quick troubleshooting & common traps

| Symptom / Trap | Cause | Fix |
|---|---|---|
| Browser still calls `localhost:8082` after changing frontend env | `VITE_*` was compiled into static `.js` at build time | Pass updated `args:` and rebuild (`docker compose up -d --build frontend`) |
| `Copy .env.example to .env` error on `docker compose up` | Missing `.env` file in `stages/launchpad/` | `cp .env.example .env` before starting Compose |
| Edited `.env` ignored by running container | Running processes keep their startup environment in RAM | Run `docker compose up -d` so Compose recreates changed services |
| `EXPOSE 8082` did not open port `8082` on your laptop | `EXPOSE` is documentation/metadata only | Add `ports: ["8082:8082"]` (or `-p 8082:8082`) |
| `docker build` sends huge `node_modules` or `.env` | Missing `.dockerignore` entries | Add `node_modules`, `dist`, `.git`, `.env` to `.dockerignore` |

## Under the hood (optional)

<details>
<summary>Under the hood (optional): ARG visibility in docker history and numeric UIDs for Kubernetes</summary>

1. **Why `ARG` is not secret-safe:** Any `ARG` referenced in a `RUN` command or promoted to `ENV` is recorded in image build metadata and visible via `docker history --no-trunc <image>`. Always pass runtime secrets via `.env` / Kubernetes `Secret` (or BuildKit `--mount=type=secret` for build-time tokens).
2. **How Apollo images evolve for Kubernetes (Stages 5–7):** Launchpad uses named users (`USER apollo`, `USER nginx`). Starting in Stage 5, Apollo Dockerfiles pin exact Alpine/Python patch versions and switch to numeric UIDs (`USER 10001:10001` for backends, `USER 101:101` for `frontend`) so Kubernetes `runAsNonRoot: true` can verify non-root identity directly without `/etc/passwd` lookups.

</details>

## Check your understanding

<KnowledgeCheck
  title="Check your understanding: images and runtime configuration"
  questions={[
    {
      question: "Why does stages/launchpad/code/booking/Dockerfile copy go.mod and go.sum before COPY . .?",
      options: [
        "Go refuses to compile if go.mod is copied at the end.",
        "So Docker caches the go mod download layer and skips re-downloading modules when only Go source files change.",
        "To prevent go.mod from being included in the final image."
      ],
      answer: 1,
      explanation: "Docker invalidates layer cache from the first changed instruction downward. Putting go.mod + go mod download first keeps dependency downloads cached across code edits."
    },
    {
      question: "You add VITE_BOOKING_URL=http://booking.example.com under environment: in docker-compose.yml and restart frontend. Why does the browser still call localhost:8082?",
      options: [
        "VITE_* values are compiled into static JavaScript during npm run build inside Dockerfile, not read by NGINX at runtime.",
        "NGINX caches environment variables for 24 hours.",
        "You forgot to add EXPOSE 8082 to frontend/Dockerfile."
      ],
      answer: 0,
      explanation: "Vite bakes VITE_* values as literal strings during docker build. You must pass updated build args: and rebuild the frontend image."
    },
    {
      question: "You change JWT_SECRET in .env while Launchpad is running, without running docker compose up -d. What happens?",
      options: [
        "Running containers reload .env automatically on the next HTTP request.",
        "Running containers keep the old JWT_SECRET in memory until Compose recreates them.",
        "Docker Compose immediately stops all containers."
      ],
      answer: 1,
      explanation: "Processes read environment variables once at startup. Run docker compose up -d so Compose detects the changed config and replaces affected containers."
    }
  ]}
/>

## Clean up & where this leads

Remove the temporary `config-lab` files and image:

```bash
docker rmi config-lab:v1 && rm -rf /tmp/config-lab
```

To write a multi-stage Dockerfile yourself, watch the build cache, and push an image to a registry, see [Operate Docker and Compose](../../operate/docker-and-compose.md) (Tasks 1–4).

Next, [Networks and clients](./networks-and-clients) shows why `localhost:8081` works from your laptop browser while `booking` must dial `http://flight:8081` inside Docker's network.

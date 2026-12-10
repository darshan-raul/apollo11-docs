---
title: "State and dependencies"
description: "Prove named-volume persistence in 60 seconds, learn Postgres init.sql rules, understand why depends_on is startup-only, and separate /healthz from /readyz."
---

# State and dependencies

*Launchpad*

:::info[What you will build and learn]
- Prove in 60 seconds what survives container removal (named volumes) vs. what disappears (the container's writable layer).
- Understand PostgreSQL's first-start-only `init.sql` rule so schema edits don't mysteriously fail.
- See why Compose `depends_on` only checks dependencies once at boot—not when a database drops later.
- Separate **liveness** (`/healthz`) from **readiness** (`/readyz`) in Apollo's Go handlers.
:::

## Step 1: Prove what survives container removal (60-second volume lab)

Containers get replaced constantly—whenever you rebuild an image, edit `.env`, or run `docker compose down`. Create a Docker named volume and watch the difference between writing inside a container vs. writing to a volume:

```bash
docker volume create demo-data
docker run --rm -v demo-data:/data alpine:3.20 \
  sh -c 'echo gone > /tmp/ephemeral.txt; echo saved > /data/persisted.txt'
```

Because `--rm` deleted that container as soon as it exited, start a brand-new container mounting the same `demo-data` volume:

```bash
docker run --rm -v demo-data:/data alpine:3.20 \
  sh -c 'ls /tmp/ephemeral.txt 2>&1; cat /data/persisted.txt'
```

```text
ls: /tmp/ephemeral.txt: No such file or directory
saved
```

`/tmp/ephemeral.txt` vanished with the first container, while `/data/persisted.txt` survived inside `demo-data`.

## Where container data lives

<LayerStack
  title="Five Container Storage Lifetimes (Fastest/Shortest → Durable)"
  subtitle="Click any tier or press Next → to see what survives stop, container replacement, and docker compose down -v."
  direction="top-down"
  layers={[
    {
      id: "ram",
      name: "1. Process RAM & tmpfs mounts (/tmp)",
      badge: "Lost on stop",
      sublabel: "Never touches disk · cleared when process exits",
      tone: "danger",
      items: ["tmpfs: [/tmp]", "NGINX pid & temp buffers"],
      detail: "RAM and Compose tmpfs mounts vanish as soon as the container stops or crashes. Ideal for temporary scratch files inside read_only containers."
    },
    {
      id: "layer",
      name: "2. Container writable layer (OverlayFS upperdir)",
      badge: "Lost on rm / down",
      sublabel: "Survives docker stop/start · deleted by docker rm",
      tone: "warn",
      items: ["docker stop keeps it", "docker compose down deletes it"],
      detail: "Every container gets a private writable disk layer that outlives a stop/start, but disappears permanently when the container is removed or recreated."
    },
    {
      id: "volume",
      name: "3. Docker named volume (flight-db-data)",
      badge: "Survives compose down",
      sublabel: "Deleted only by docker compose down -v or volume rm",
      tone: "data",
      items: ["Managed by Docker", "Persists across image upgrades"],
      detail: "Named volumes live outside the container lifecycle so database tables survive container replacement and docker compose down. Still lives on one host disk."
    },
    {
      id: "bind",
      name: "4. Host bind mount (./code/flight/init.sql)",
      badge: "Host path",
      sublabel: "Maps a host file/dir directly into the container",
      tone: "control",
      items: ["Live host edits", "Can mask image files if dir overlaps"],
      detail: "Binds a host file or directory straight into the container filesystem. Great for local config or init SQL, but watch out for host/container UID permission mismatches."
    },
    {
      id: "backup",
      name: "5. Off-host backup (pg_dump / snapshot)",
      badge: "Survives host loss",
      sublabel: "Lives outside the Docker host",
      tone: "edge",
      items: ["Tested restore required", "Survives down -v & disk failure"],
      detail: "A named volume protects against container replacement, not host disk failure or accidental down -v. Only off-host backups and tested restores protect against data loss."
    }
  ]}
/>

Notice the crucial boundary: **a named volume is not a backup.** It protects data across container upgrades on one machine, but `docker compose down -v` or a dead disk still wipes it.

### Quick 30-second bind-mount check (and two traps)

Unlike named volumes (managed by Docker), a **bind mount** maps a specific path from your laptop directly into the container:

```bash
echo 'hello from host' > /tmp/msg.txt
docker run --rm -v /tmp/msg.txt:/app/msg.txt:ro alpine:3.20 cat /app/msg.txt
rm /tmp/msg.txt
```

Two bind-mount traps to avoid:
- **Directory masking:** Mounting a host folder onto `/app` hides whatever files were already inside the image's `/app` directory. Mount single files (like `init.sql`) or dedicated subpaths instead.
- **UID permission mismatches:** Files created on your laptop carry your host UID; if a container runs as a non-root `USER` with a different UID, writes to a read-write bind mount fail with `Permission denied`.

## Step 2: How Apollo persists PostgreSQL (and the `init.sql` trap)

In `stages/launchpad/docker-compose.yml`, all three PostgreSQL databases (`identity-db`, `flight-db`, `booking-db`) pair a **named volume** for database tables with a **bind mount** for initial schema SQL:

```yaml
# stages/launchpad/docker-compose.yml (flight-db excerpt)
  flight-db:
    image: postgres:15-alpine
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U \"$$POSTGRES_USER\" -d flight"]
      interval: 5s
      timeout: 5s
      retries: 10
    environment:
      POSTGRES_USER: ${POSTGRES_USER:?Copy .env.example to .env}
      POSTGRES_PASSWORD: ${POSTGRES_PASSWORD:?Copy .env.example to .env}
      POSTGRES_DB: flight
    volumes:
      - type: volume
        source: flight-db-data
        target: /var/lib/postgresql/data
      - type: bind
        source: ./code/flight/init.sql
        target: /docker-entrypoint-initdb.d/init.sql
    networks:
      - apollo-airlines
```

Watch out for three Compose/Postgres details here:
1. **`init.sql` runs only on an empty volume:** On first boot, when `/var/lib/postgresql/data` is empty, `postgres:15-alpine` runs `/docker-entrypoint-initdb.d/init.sql` (creating tables and seeding 186 flights). Once `flight-db-data` is initialized, Postgres **skips `init.sql` forever**. If you edit `init.sql` later, recreating the container does nothing unless you wipe the volume first (`docker compose down -v`).
2. **Why `$$POSTGRES_USER` uses a double dollar sign:** Compose treats a single `$VAR` as host/dotenv interpolation when parsing `docker-compose.yml`. Writing `$$POSTGRES_USER` escapes it into a literal `$POSTGRES_USER` so the shell *inside* the `flight-db` container expands its own `POSTGRES_USER` environment variable when the healthcheck runs.
3. **Launchpad's `redis` has no volume:** In Launchpad, `redis` runs strictly in memory (persistent Redis storage arrives in Stage 3).

## Step 3: Startup order vs. runtime health (`/healthz` vs. `/readyz`)

`booking` depends on `booking-db`, `flight`, `identity`, and `notification`. Compose lets you declare startup order with health checks:

```yaml
# stages/launchpad/docker-compose.yml (booking excerpt)
  booking:
    healthcheck:
      test: ["CMD", "wget", "-q", "-O", "-", "http://127.0.0.1:8082/readyz"]
      interval: 5s
      timeout: 3s
      retries: 10
    depends_on:
      booking-db:   {condition: service_healthy}
      flight:       {condition: service_healthy}
      identity:     {condition: service_healthy}
      notification: {condition: service_healthy}
```

**Why `depends_on` is not enough:** Compose evaluates `depends_on` **only once before starting `booking`**. If `flight-db` crashes 10 minutes later, Compose marks `flight` and `booking` as `(unhealthy)` in `docker compose ps`—but does **not** restart them and does **not** stop traffic from hitting published host ports. (Automated traffic removal and restarts arrive with Kubernetes in Stages 1 and 4.)

To handle runtime failures cleanly, Apollo's services separate two endpoints:
- **`/healthz` (Liveness — "Is this process alive?"):** Returns `200 OK` as long as the HTTP server is running.
- **`/readyz` (Readiness — "Can this service do its job right now?"):** Checks downstream dependencies (`db.Ping()` and peer `/readyz` endpoints) and returns `503 Service Unavailable` if any dependency is down.

```go
// stages/launchpad/code/flight/main.go (lines 170-180)
	r.GET("/healthz", func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{"status": "ok"})
	})

	r.GET("/readyz", func(c *gin.Context) {
		if err := db.Ping(); err != nil {
			c.JSON(http.StatusServiceUnavailable, gin.H{"status": "error", "detail": "DB not reachable"})
			return
		}
		c.JSON(http.StatusOK, gin.H{"status": "ok"})
	})
```

`booking`'s `/readyz` handler (`stages/launchpad/code/booking/main.go:190-210`) checks `booking-db` and also calls `/readyz` on `identity`, `flight`, and `notification`.

<FlowStepper
  title="Cascading Readiness Failure vs. Process Liveness"
  subtitle="Stopping flight-db flips flight, search, and booking /readyz to HTTP 503—while /healthz stays 200 so healthy processes don't restart-loop."
  viewBox="0 0 900 280"
  nodes={[
    {id: "fdb", label: "flight-db", sublabel: "Stopped (unreachable)", x: 30, y: 112, width: 176, height: 58, tone: "danger"},
    {id: "flight", label: "flight", sublabel: "/healthz 200 · /readyz 503", x: 280, y: 112, width: 204, height: 58, tone: "warn"},
    {id: "search", label: "search", sublabel: "/readyz 503 (depends on flight)", x: 580, y: 54, width: 286, height: 56, tone: "warn"},
    {id: "booking", label: "booking", sublabel: "/readyz 503 (depends on flight)", x: 580, y: 174, width: 286, height: 56, tone: "warn"}
  ]}
  edges={[
    {id: "e1", from: "flight", to: "fdb", label: "db.Ping() fails"},
    {id: "e2", from: "search", to: "flight", label: "flight /readyz"},
    {id: "e3", from: "booking", to: "flight", label: "flight /readyz"}
  ]}
  steps={[
    {
      badge: "Step 1 · Root Fault",
      title: "flight-db stops; flight's db.Ping() fails",
      description: "flight's /healthz still returns 200 OK (the Go process is healthy), while /readyz immediately returns HTTP 503 Service Unavailable.",
      activeNodes: ["fdb", "flight"],
      activeEdges: ["e1"]
    },
    {
      badge: "Step 2 · Upstream Propagation",
      title: "search and booking report 503 on their /readyz checks",
      description: "Because search and booking check flight /readyz as part of readiness, both report unready without crashing or restarting.",
      activeNodes: ["flight", "search", "booking"],
      activeEdges: ["e2", "e3"]
    },
    {
      badge: "Step 3 · Recovery",
      title: "Restarting flight-db heals all three services with 0 restarts",
      description: "Never put db.Ping() in /healthz: restarting flight cannot fix a stopped database, and keeping them separate lets everything recover automatically.",
      activeNodes: ["fdb", "flight", "search", "booking"],
      activeEdges: ["e1", "e2", "e3"]
    }
  ]}
/>

**Never put `db.Ping()` inside `/healthz`:** Restarting `flight` or `booking` cannot fix a stopped database. If liveness checked the database, Kubernetes would endlessly crash-loop healthy app processes during every brief DB restart.

When you run Step 7 of the [Launchpad walkthrough](../../launchpad) and stop `flight-db`, you will observe this separation live: `flight`'s `/healthz` stays `200 {"status":"ok"}`, while `/readyz` returns `503 {"detail":"DB not reachable","status":"error"}`, cascading to `search` and `booking` until `flight-db` starts back up.

## Quick troubleshooting & common traps

| Symptom / Trap | Cause | Diagnostic / Fix |
|---|---|---|
| Edits to `init.sql` have no effect | Named volume already initialized | Run `docker compose down -v` when intentionally resetting dev seed data |
| `booking /readyz` returns `503` while container is `Up` | A downstream DB or service is down | Read `"detail"` in `curl -s http://localhost:8082/readyz` and check that service's logs |
| Database rows vanish after `docker compose down` | Used `-v` or forgot to mount a named volume | Check `docker inspect -f '{{json .Mounts}}' <c>`; avoid `down -v` unless resetting |
| `flight` stays `unhealthy` forever in Compose | Compose records health status but never restarts `unhealthy` containers | Fix the underlying dependency (`flight-db`); Kubernetes automates recovery in Stage 4 |
| Need to see *why* a container is `unhealthy` | The healthcheck output is stored on the container | `docker inspect -f '{{json .State.Health}}' launchpad-flight-1 \| jq '.Log[-1]'` |

## Check your understanding

<KnowledgeCheck
  title="Check your understanding: state and dependencies"
  questions={[
    {
      question: "When flight-db is stopped, why does flight /healthz return 200 while booking /readyz returns 503?",
      options: [
        "flight's Go process is still alive (/healthz = 200), while its readiness check fails db.Ping() (503) and cascades to booking /readyz.",
        "booking's process crashed when flight-db stopped.",
        "Docker Compose blocks /readyz on all containers whenever any DB stops."
      ],
      answer: 0,
      explanation: "Liveness (/healthz) checks only whether the process is alive so healthy apps don't restart-loop; readiness (/readyz) checks downstream dependencies."
    },
    {
      question: "You edit stages/launchpad/code/flight/init.sql and recreate flight-db, yet the new seed rows do not appear. Why?",
      options: [
        "Bind mounts are read-only for SQL files.",
        "Postgres only runs /docker-entrypoint-initdb.d/ scripts when its data volume is empty.",
        "init.sql only runs when booking starts first."
      ],
      answer: 1,
      explanation: "Because flight-db-data already holds an initialized database, postgres:15-alpine skips initdb and init.sql on restart."
    },
    {
      question: "What is the difference between docker compose down and docker compose down -v?",
      options: [
        "down stops containers without removing them; down -v removes containers.",
        "down keeps named volumes intact; down -v deletes named volumes and wipes all database rows.",
        "There is no difference; both delete volumes."
      ],
      answer: 1,
      explanation: "Plain docker compose down removes containers and networks while preserving named volumes. Adding -v deletes the volumes too."
    }
  ]}
/>

## Clean up & where this leads

Remove the temporary `demo-data` test volume:

```bash
docker volume rm demo-data
```

To back up and restore a database volume, and to prune disk without deleting named volumes, see [Operate Docker and Compose](../../operate/docker-and-compose.md) (Tasks 11–12).

Next, [Least privilege for containers](./least-privilege) wraps up single-host containers by showing how Apollo strips root permissions and locks down the root filesystem—and where those settings still aren't enough.

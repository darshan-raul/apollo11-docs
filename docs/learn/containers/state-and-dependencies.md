---
title: "State and dependencies"
description: "Container storage lifetimes, PostgreSQL initdb rules, bounded retries, Compose healthcheck limits, and /healthz vs /readyz failure payloads in Launchpad."
---

# State and dependencies

*Launchpad*

:::info[What you will learn]
- Map every Launchpad storage tier (`tmpfs`, OverlayFS `upperdir`, Docker named volumes, host bind mounts, and off-host backups) to the exact events that destroy it.
- Explain why PostgreSQL `/docker-entrypoint-initdb.d/` runs only on an empty data directory, and why `depends_on: condition: service_healthy` does not protect dependencies after startup.
- Trace Apollo's `/healthz` (process alive) versus `/readyz` (DB and downstream reachability) Go/Python handlers and predict exact HTTP `503` JSON payloads during a database outage.
- Run Launchpad's `docker compose stop flight-db` failure drill and named-volume persistence proof.
:::

## Where container state lives—and which failure destroys each tier

Containers are replaced routinely—on image upgrades, environment edits, or crashes. Treating every path inside a container as equally durable leads to lost database rows whenever `docker compose up -d` swaps a container.

<LayerStack
  title="Container Storage Persistence Hierarchy (Increasing Blast Radius)"
  subtitle="Moving down the stack increases durability—until off-host backups are the only protection against disk or host loss."
  direction="top-down"
  layers={[
    {
      id: "ram",
      name: "Process RAM & tmpfs (/tmp)",
      badge: "Lost on stop",
      sublabel: "Kernel memory pages & NGINX temp files",
      tone: "danger",
      detail: "Cleared immediately the moment a container stops or exits (docker stop / crash)."
    },
    {
      id: "upper",
      name: "OverlayFS upperdir (Container Writable Layer)",
      badge: "Lost on rm / down",
      sublabel: "/var/lib/docker/overlay2/<id>/diff",
      tone: "warn",
      detail: "Survives docker stop + start, but is destroyed permanently when docker rm or docker compose down removes the container."
    },
    {
      id: "vol",
      name: "Docker Named Volume",
      badge: "Lost on down -v",
      sublabel: "/var/lib/docker/volumes/ -> /var/lib/postgresql/data",
      tone: "data",
      detail: "Survives container removal and image rebuilds across docker compose down/up—deleted only by explicit docker compose down -v or disk loss."
    },
    {
      id: "backup",
      name: "Off-Host Tested Backups",
      badge: "Survives host loss",
      sublabel: "Logical pg_dump / snapshots stored off-host",
      tone: "control",
      detail: "Only off-host, restore-verified backups survive destruction of the host machine or underlying disk."
    }
  ]}
/>

Docker provides three mount mechanisms outside the container's OverlayFS `upperdir`, each managed differently by the host kernel and Docker daemon:

<ArchitectureCanvas
  title="Three Host-to-Container Mount Mechanisms"
  subtitle="Compare how Docker maps named volumes, bind mounts, and RAM-backed tmpfs into a container's mount namespace."
  zones={[
    {
      id: "host",
      title: "Host Backing Storage",
      subtitle: "Managed outside container upperdir",
      tone: "data",
      items: [
        {
          id: "dv",
          name: "Docker Volume Store",
          badge: "Named Volume",
          sublabel: "/var/lib/docker/volumes/",
          tone: "data",
          connectsTo: ["m1"],
          detail: "Managed by Docker; decouples PostgreSQL data from host repo paths and survives container replacement."
        },
        {
          id: "hd",
          name: "Repo Config / SQL File",
          badge: "Bind Mount",
          sublabel: "./code/flight/init.sql",
          tone: "edge",
          connectsTo: ["m2"],
          detail: "Maps an exact host path directly into the container—useful for config or seed files in local development."
        },
        {
          id: "ram",
          name: "Host Kernel RAM",
          badge: "tmpfs",
          sublabel: "No disk writes",
          tone: "warn",
          connectsTo: ["m3"],
          detail: "Fast volatile RAM filesystem used for /tmp when rootfs is mounted read_only: true."
        }
      ]
    },
    {
      id: "container",
      title: "Container Mount Namespace",
      subtitle: "Paths seen inside container",
      tone: "worker",
      items: [
        {
          id: "m1",
          name: "/var/lib/postgresql/data",
          badge: "Persist",
          sublabel: "Database tables & WAL",
          tone: "data",
          detail: "Retains Apollo Airlines bookings across container recreations until docker compose down -v."
        },
        {
          id: "m2",
          name: "/docker-entrypoint-initdb.d/",
          badge: "Init SQL",
          sublabel: "Runs once on empty volume",
          tone: "edge",
          detail: "Postgres executes mounted init.sql only when PGDATA is initialized for the first time."
        },
        {
          id: "m3",
          name: "/tmp",
          badge: "Volatile",
          sublabel: "nginx.pid & temp buffers",
          tone: "warn",
          detail: "Lets hardened read-only containers write runtime PIDs/scratch files cleanly without writing to OverlayFS."
        }
      ]
    }
  ]}
/>

| Storage tier | Backing mechanism | Survives `stop` + `start`? | Survives `rm` / `docker compose down`? | Lost when |
|---|---|---|---|---|
| **Process memory** | Host RAM pages | No | No | Process exits or restarts |
| **`tmpfs` (`/tmp`)** | Kernel RAM-backed `tmpfs` mount | No | No | Container stops |
| **OverlayFS `upperdir`** | Host disk under `/var/lib/docker/overlay2` | Yes | **No** | Container is removed or recreated |
| **Named volume** | Docker-managed volume (`/var/lib/docker/volumes/...`) | Yes | **Yes** | `docker compose down -v`, `docker volume rm`, or host disk failure |
| **Bind mount** | Host path mapped directly into container | Yes | Yes (files stay on host) | Host path is modified, deleted, or host fails |
| **Off-host backup** | Remote object storage / dump | Yes | Yes | Untested restore procedure or stale snapshot |

## How Launchpad persists PostgreSQL data and initializes schemas once

In `stages/launchpad/docker-compose.yml`, all three PostgreSQL databases mount a **named volume** for table files and a **bind mount** for initial schema SQL:

```yaml
# stages/launchpad/docker-compose.yml (excerpts)
services:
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

volumes:
  identity-db-data:
  flight-db-data:
  booking-db-data:
```

Notice two critical details in Launchpad:

1. **PostgreSQL `/docker-entrypoint-initdb.d/` first-start-only rule:** The official `postgres:15-alpine` entrypoint inspects `/var/lib/postgresql/data`. **Only when that data directory is empty** does it run `initdb` and execute `init.sql` (creating `airports`, `flights`, and seeding 186 rows). On subsequent container recreations where `flight-db-data` already holds `PG_VERSION`, PostgreSQL skips `/docker-entrypoint-initdb.d/` completely. Editing `init.sql` has no effect until you delete the volume (`docker compose down -v`).
2. **Launchpad `redis` has no named volume:** Look at lines 253–261 of `stages/launchpad/docker-compose.yml`—`redis` runs in memory without a volume in Launchpad. Persistent Redis AOF (`--appendonly yes` on a `1Gi` PVC) arrives in Stage 3.

## Why startup order (`depends_on`) is not runtime resilience

`booking` depends on `booking-db`, `flight`, `identity`, and `notification`. In `stages/launchpad/docker-compose.yml`, Compose declares startup ordering with health checks:

```yaml
# stages/launchpad/docker-compose.yml (booking excerpt)
services:
  booking:
    tmpfs:
      - /tmp
    healthcheck:
      test: ["CMD", "wget", "-q", "-O", "-", "http://127.0.0.1:8082/readyz"]
      interval: 5s
      timeout: 3s
      retries: 10
    depends_on:
      booking-db:
        condition: service_healthy
      flight:
        condition: service_healthy
      identity:
        condition: service_healthy
      notification:
        condition: service_healthy
```

Compose waits until `booking-db` passes `pg_isready` and `flight`/`identity`/`notification` pass `/readyz` before starting `booking`. Inside `stages/launchpad/code/booking/main.go`, `initDB()` also enforces a bounded startup timeout (`15s` via `context.WithTimeout` and `db.PingContext`) with explicit `?sslmode=disable` appended by `addSSLMode()`.

### What `depends_on` and Docker Compose `healthcheck` do NOT do

- **`depends_on: condition: service_healthy` is startup-only.** Once `booking` starts, Compose never re-evaluates `depends_on` if `flight-db` or `flight` stops five minutes later.
- **Docker Compose does NOT stop routing traffic or restart `unhealthy` containers.** If `booking`'s `healthcheck` fails three times, Docker updates `State.Health.Status` to `unhealthy`, yet PID 1 keeps running and host port `8082` keeps accepting connections. Automated traffic removal (`EndpointSlice`) and automated restarts (`kubelet`) require an orchestrator such as Kubernetes (Stages 1 and 4).

<TimelineViz
  title="Why Compose depends_on Is Startup-Only (Not Runtime Recovery)"
  subtitle="Compose waits for flight-db healthcheck only once before starting flight—later database outages require /readyz."
  stages={[
    {
      id: "t1",
      time: "t = 0s",
      title: "Compose starts flight-db and polls pg_isready",
      badge: "Startup",
      tone: "edge",
      description: "Compose holds flight back while flight-db initializes and passes its pg_isready healthcheck.",
      metrics: [
        {label: "flight-db", value: "starting", percent: 50, tone: "warn"},
        {label: "flight", value: "waiting", percent: 0, tone: "control"}
      ]
    },
    {
      id: "t2",
      time: "t = 5s",
      title: "flight-db healthy -> Compose starts flight once",
      badge: "depends_on met",
      tone: "data",
      description: "Once condition: service_healthy succeeds, Compose starts flight. Compose will not evaluate depends_on again for running containers.",
      metrics: [
        {label: "flight-db", value: "healthy", percent: 100, tone: "data"},
        {label: "flight", value: "healthy", percent: 100, tone: "data"}
      ]
    },
    {
      id: "t3",
      time: "Later",
      title: "flight-db stops -> flight stays Running, flips unhealthy",
      badge: "Runtime outage",
      tone: "danger",
      description: "flight's PID 1 stays alive (/healthz = 200) while /readyz returns HTTP 503—signaling callers and load balancers without crash-looping.",
      metrics: [
        {label: "flight-db", value: "stopped", percent: 0, tone: "danger"},
        {label: "flight /readyz", value: "503 unhealthy", percent: 25, tone: "warn"}
      ]
    }
  ]}
/>

## Liveness (`/healthz`) versus readiness (`/readyz`) in Apollo's handlers

Because dependencies can disappear after startup, Apollo services separate **liveness** (is this process alive and responsive?) from **readiness** (can this process serve requests right now?):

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

`booking` checks both its own `booking-db` (`db.Ping()`) and downstream `/readyz` on `identity`, `flight`, and `notification` (`stages/launchpad/code/booking/main.go:190-210`), while `search` checks `flight /readyz` (`stages/launchpad/code/search/main.go:103-113`):

```go
// stages/launchpad/code/booking/main.go (lines 190-210)
	r.GET("/readyz", func(c *gin.Context) {
		if err := db.Ping(); err != nil {
			c.JSON(http.StatusServiceUnavailable, gin.H{"status": "error", "detail": "DB not reachable"})
			return
		}
		dependencies := []struct {
			name    string
			baseURL string
		}{
			{name: "identity", baseURL: identityServiceURL},
			{name: "flight", baseURL: flightServiceURL},
			{name: "notification", baseURL: notificationSvcURL},
		}
		for _, dependency := range dependencies {
			if err := checkServiceReady(dependency.name, dependency.baseURL); err != nil {
				c.JSON(http.StatusServiceUnavailable, gin.H{"status": "error", "detail": err.Error()})
				return
			}
		}
		c.JSON(http.StatusOK, gin.H{"status": "ok"})
	})
```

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
      description: "Never put db.Ping() in /healthz: restarting flight cannot fix a stopped database, and decoupling readiness lets everything recover automatically.",
      activeNodes: ["fdb", "flight", "search", "booking"],
      activeEdges: ["e1", "e2", "e3"]
    }
  ]}
/>

**Why never put `db.Ping()` inside `/healthz`:** Restarting `flight` or `booking` cannot repair a stopped `flight-db`. If liveness checked the database, an orchestrator would restart-loop healthy application processes during every database maintenance window.

*(Probe evolution in Apollo11: Launchpad through Stage 3 expose `/healthz` and `/readyz`; Stage 4 onward adds `/healthz/startup`, `/healthz/live`, and `/healthz/ready` while keeping `/healthz` and `/readyz` compatible.)*

## Inspect, break, and recover: dependency outage and volume persistence

From `Apollo11/stages/launchpad/` with the Launchpad stack running:

### Part A: Break readiness without crashing the process

1. **Inspect baseline health and volumes:**

```bash
docker volume ls --filter name=launchpad
docker compose ps flight flight-db search booking
curl -i http://localhost:8081/readyz
```

2. **Break `flight-db` and observe cascading `503` payloads:**

```bash
docker compose stop flight-db
curl -i http://localhost:8081/healthz
curl -i http://localhost:8081/readyz
curl -i http://localhost:8083/readyz
curl -i http://localhost:8082/readyz
```

Exact responses returned by Launchpad's Go services:

```text
# GET http://localhost:8081/healthz (flight process is alive)
HTTP/1.1 200 OK
{"status":"ok"}

# GET http://localhost:8081/readyz (flight)
HTTP/1.1 503 Service Unavailable
{"detail":"DB not reachable","status":"error"}

# GET http://localhost:8083/readyz (search)
HTTP/1.1 503 Service Unavailable
{"detail":"Flight service not ready","status":"error"}

# GET http://localhost:8082/readyz (booking)
HTTP/1.1 503 Service Unavailable
{"detail":"flight readiness returned HTTP 503","status":"error"}
```

Inspect logs and Compose health status—notice `flight` transitions to `(unhealthy)` after failing retries, **without** restarting:

```bash
docker compose ps flight search booking
docker compose logs --tail=30 flight flight-db
```

3. **Recover `flight-db` and prove readiness returns to `200`:**

```bash
docker compose start flight-db
curl -i --retry 15 --retry-delay 2 --retry-all-errors http://localhost:8081/readyz
curl -i http://localhost:8083/readyz
curl -i http://localhost:8082/readyz
```

```text
HTTP/1.1 200 OK
{"status":"ok"}
```

### Part B: Prove named volumes survive container removal (`identity-db`)

```bash
docker compose exec identity-db \
  sh -c 'psql -U "$POSTGRES_USER" -d identity -c "SELECT count(*) FROM users;"'
docker compose stop identity-db
docker compose rm -f identity-db
docker compose up -d --wait identity-db
docker compose exec identity-db \
  sh -c 'psql -U "$POSTGRES_USER" -d identity -c "SELECT count(*) FROM users;"'
```

Both queries return `count = 2`: removing and replacing the `identity-db` container destroys its OverlayFS `upperdir`, while `identity-db-data` reattaches to `/var/lib/postgresql/data`. (Running `docker compose down -v`, by contrast, deletes all three named volumes and triggers fresh `init.sql` seeding on the next `up`.)

## Troubleshooting storage and readiness failures

| Symptom | Root cause | Diagnostic command | Fix |
|---|---|---|---|
| `init.sql` edits ignored on `docker compose up` | `/var/lib/postgresql/data` in named volume already initialized | `docker volume ls --filter name=launchpad` | Run `docker compose down -v` when re-seeding dev data intentionally |
| `booking /readyz` returns `503` while `booking` is `Up` | `booking-db`, `identity`, `flight`, or `notification` is unready | `curl -s http://localhost:8082/readyz` (read JSON `"detail"`) | Inspect the named downstream dependency's `/readyz` and logs |
| Database rows vanish after `docker compose down` | DB data path was not mounted to a named volume or `-v` was passed | `docker inspect -f '{{json .Mounts}}' <db-container>` | Mount `/var/lib/postgresql/data` to a named volume; avoid `-v` unless resetting |
| `flight` stays `unhealthy` indefinitely in Compose | Docker Compose does not restart `unhealthy` containers | `docker compose ps` + `docker inspect -f '{{json .State.Health}}' <c>` | Diagnose root cause in logs; Kubernetes handles automated actions in Stage 4 |

## Common misconceptions

- **"`depends_on: condition: service_healthy` keeps dependencies healthy after boot."** Compose evaluates `depends_on` only before starting the dependent container.
- **"Putting data in a Docker named volume is a backup."** Named volumes survive container replacement on one host; they do not survive `down -v`, disk corruption, or host loss.
- **"An `unhealthy` container stops receiving requests in Docker Compose."** Compose updates `State.Health.Status` only; traffic continues hitting published ports until an orchestrator or proxy acts on readiness.
- **"Database connectivity should be tested in `/healthz`."** Failing liveness on a database outage triggers useless container restarts instead of waiting for dependency recovery.

## Check your understanding

<details>
<summary>When <code>docker compose stop flight-db</code> runs, why does <code>flight /healthz</code> return <code>200</code> while <code>booking /readyz</code> returns <code>503</code>?</summary>

`flight`'s process is still alive and responsive (`/healthz` returns `200 {"status":"ok"}`), so restarting `flight` would not fix anything. Meanwhile `flight /readyz` fails `db.Ping()` (`503`), and `booking /readyz` calls `flight /readyz` via `checkServiceReady` and returns `503` with `"detail":"flight readiness returned HTTP 503"`.
</details>

<details>
<summary>You modify <code>stages/launchpad/code/flight/init.sql</code> and run <code>docker compose up -d --force-recreate flight-db</code>. Why didn't your schema change apply?</summary>

`flight-db-data` already exists and is non-empty, so `postgres:15-alpine`'s `/docker-entrypoint-initdb.d/` hook skips `init.sql`. In production, schema evolution uses database migrations rather than `initdb` re-runs.
</details>

<details>
<summary>What is the difference between <code>docker compose down</code> and <code>docker compose down -v</code> for Apollo's PostgreSQL containers?</summary>

`docker compose down` stops and removes containers and the bridge network while keeping `identity-db-data`, `flight-db-data`, and `booking-db-data`. Adding `-v` deletes those named volumes as well.
</details>

<details>
<summary>What happens in plain Docker Compose when <code>flight</code> becomes <code>unhealthy</code>?</summary>

Docker records the failing status in `State.Health.Status` and `docker compose ps`, but does not stop traffic or restart the container. Automated EndpointSlice removal and kubelet restarts arrive in Kubernetes.
</details>

## Where this leads

The final single-host question is not what a container can reach or store, but what privileges its process holds inside the shared Linux kernel if compromised. Next, [Least privilege for containers](./least-privilege) inspects Launchpad's non-root users, `read_only: true`, `tmpfs`, `cap_drop: [ALL]`, and `no-new-privileges`. Later stages move these primitives to Kubernetes: [Volume lifetimes](../storage/volume-lifetimes) (Stage 3 PVCs and StatefulSets), [Services and readiness](../workloads/services-and-readiness) (Stage 1), and [Probes: startup, liveness, and readiness](../reliability/probes) (Stage 4).

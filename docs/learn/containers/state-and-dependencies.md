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

```mermaid
flowchart TB
  e1["Container stops and starts again<br/>loses: process RAM, tmpfs (/tmp)"]
  e2["Container is removed and recreated<br/>also loses: OverlayFS upperdir (writable layer)"]
  e3["Volume deleted (down -v) or disk fails<br/>also loses: Docker named volume data"]
  e4["Entire host is lost<br/>only off-host tested backups survive"]
  e1 -->|broader blast radius| e2 -->|broader blast radius| e3 -->|broader blast radius| e4
```

Docker provides three mount mechanisms outside the container's OverlayFS `upperdir`, each managed differently by the host kernel and Docker daemon:

```mermaid
flowchart LR
  subgraph Host["Host"]
    direction TB
    dv[("Docker-managed storage<br/>/var/lib/docker/volumes/")]
    hd["Repo file on host<br/>./code/flight/init.sql"]
    ram["Host kernel RAM"]
  end
  subgraph C["Container mount namespace"]
    direction TB
    m1["/var/lib/postgresql/data"]
    m2["/docker-entrypoint-initdb.d/init.sql"]
    m3["/tmp"]
  end
  dv -->|"named volume"| m1
  hd -->|"bind mount"| m2
  ram -->|"tmpfs"| m3
```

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

```mermaid
sequenceDiagram
  participant C as Docker Compose
  participant DB as flight-db
  participant F as flight
  C->>DB: start + poll pg_isready
  DB-->>C: healthy
  C->>F: start (depends_on satisfied)
  Note over DB: Later: flight-db stops
  Note over C: depends_on is NOT checked again
  F->>F: healthcheck /readyz fails -> status: unhealthy (still running)
```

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

```mermaid
flowchart RL
  fdb["flight-db (stopped)"]:::bad
  flight["flight<br/>/healthz: 200<br/>/readyz: 503"]:::warn
  search["search<br/>/readyz: 503"]:::warn
  booking["booking<br/>/readyz: 503"]:::warn
  flight -->|db.Ping| fdb
  search -->|flight /readyz| flight
  booking -->|flight /readyz| flight
  classDef bad stroke:#c62828,stroke-width:2px;
  classDef warn stroke:#ef6c00,stroke-width:2px,stroke-dasharray:4 3;
```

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

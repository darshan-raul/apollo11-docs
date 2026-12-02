---
title: "Networks and clients"
description: "Linux net namespaces, bridge/veth/iptables DNAT, Docker embedded DNS (127.0.0.11), and Apollo Airlines' browser-vs-container routing contract."
---

# Networks and clients

*Launchpad*

:::info[What you will learn]
- Trace how Docker connects containers via `veth` pairs, a Linux bridge (`br-*`), embedded DNS (`127.0.0.11`), and `iptables` DNAT port publishing.
- Distinguish **browser clients** on the host (`http://localhost:8080–8083`) from **container clients** inside the `apollo-airlines` bridge (`http://flight:8081`, `redis:6379`).
- Diagnose `connection refused`, DNS resolution failures, and `127.0.0.1` bind bugs by executing probes from inside the caller's network namespace.
- Prove network boundaries with Launchpad `docker network inspect`, `/etc/resolv.conf`, `getent hosts`, and live HTTP checks.
:::

## Why the same URL fails or succeeds depending on the caller's network namespace

Suppose Launchpad's `booking` container tries to reach `flight` at `http://localhost:8081`—the exact URL that returns `200 OK` from `curl` in your terminal. Inside `booking`, the call fails immediately with `connection refused`. Conversely, if your browser calls `http://flight:8081`, DNS fails with `ERR_NAME_NOT_RESOLVED`.

Every TCP connection and HTTP call is evaluated from the **caller's network namespace**:

- Each Linux container owns an isolated `net` namespace with its own virtual Ethernet interface (`eth0`), routing table, port table, and loopback (`lo` = `127.0.0.1` / `localhost`).
- When your **browser** or host terminal dials `localhost`, the kernel routes to your **host's** loopback interface (`lo`).
- When the **`booking` container** dials `localhost`, the kernel routes to **`booking`'s own** loopback interface—where nothing listens on port `8081`.

```mermaid
flowchart TB
  host["Host network namespace (browser, curl)<br/>localhost = host loopback"]
  subgraph Net["Docker bridge network: launchpad_apollo-airlines"]
    direction LR
    subgraph F["flight container (172.x.0.4)"]
      fl["lo 127.0.0.1:8081<br/>eth0 172.x.0.4:8081"]
    end
    br["Linux bridge (br-...) + Docker DNS (127.0.0.11)"]
    subgraph B["booking container (172.x.0.6)"]
      bl["lo 127.0.0.1 (no port 8081)<br/>eth0 172.x.0.6:8082"]
    end
    bl --- br --- fl
  end
  host ~~~ Net
```

## Linux bridge, `veth` pairs, `iptables` DNAT, and Docker embedded DNS (`127.0.0.11`)

Three concrete Linux kernel mechanisms connect Apollo's 10 containers without hard-coding IPs:

### 1. User-defined bridge and `veth` pairs

When Compose brings up `stages/launchpad/docker-compose.yml`, Docker creates a user-defined bridge network (`launchpad_apollo-airlines`, backed by a kernel Linux bridge interface `br-<network-id>` on the host). For each attached container, Docker creates a virtual Ethernet (`veth`) pair—placing one end inside the container's `net` namespace as `eth0` and attaching the host end to `br-<network-id>`. Containers on the same bridge exchange Ethernet frames and IP packets directly on any listening port, even when **no** host ports are published.

### 2. Embedded Docker DNS (`127.0.0.11`)

Container IP addresses are ephemeral: recreating `flight` or `booking-db` can assign a new IP on the bridge subnet. On every **user-defined** bridge network (never on Docker's legacy default `bridge` network), the Docker daemon binds an internal DNS server inside each container's namespace and writes `nameserver 127.0.0.11` into `/etc/resolv.conf`.

```mermaid
sequenceDiagram
  participant B as booking container
  participant DNS as Docker DNS (127.0.0.11)
  participant F as flight container
  B->>DNS: A/AAAA lookup for "flight"
  DNS-->>B: 172.18.0.4
  B->>F: TCP connect 172.18.0.4:8081 (via br-...)
  F-->>B: HTTP 200 /readyz
  Note over F: flight recreated -> new IP 172.18.0.9
  B->>DNS: A/AAAA lookup for "flight"
  DNS-->>B: 172.18.0.9
```

### 3. Host port publishing (`iptables` DNAT) and the `0.0.0.0` bind rule

Publishing a port with `ports: ["8082:8082"]` (`<host>:<container>`) instructs Docker to program host kernel `iptables` NAT (`DNAT`) rules in the `DOCKER` chain—rewriting traffic arriving on host port `8082` to `<container-ip>:8082` across the bridge.

That DNAT packet arrives on the container's **`eth0` interface**, not `lo`. If a server inside a container binds to `127.0.0.1:8080` instead of `0.0.0.0:8080`, the kernel drops or refuses packets arriving on `eth0`. That is why `stages/launchpad/code/identity/Dockerfile` explicitly passes `--host 0.0.0.0 --port 8080` to `uvicorn`, and all Go services bind `:808x` (`0.0.0.0`).

```mermaid
flowchart LR
  out["Packet from host DNAT<br/>or booking via bridge -> eth0"]
  subgraph C["Container net namespace"]
    l1["bound to 127.0.0.1:8080 (lo only)"]
    l2["bound to 0.0.0.0:8080 (lo + eth0)"]
  end
  out -.->|"connection refused"| l1
  out -->|"accepted on eth0"| l2
```

## Tracing Apollo Airlines' dual-client network topology

Inspect `stages/launchpad/docker-compose.yml` to see two completely different client positions operating side by side:

```yaml
# stages/launchpad/docker-compose.yml (networking excerpts)
services:
  frontend:
    build:
      context: ./code/frontend
      dockerfile: Dockerfile
      args:
        VITE_IDENTITY_URL: http://localhost:8080
        VITE_FLIGHT_URL: http://localhost:8081
        VITE_BOOKING_URL: http://localhost:8082
        VITE_SEARCH_URL: http://localhost:8083
    ports:
      - "3000:3000"
    networks:
      - apollo-airlines

  booking:
    ports:
      - "8082:8082"
    environment:
      DATABASE_URL: postgresql://${POSTGRES_USER:?...}:${POSTGRES_PASSWORD:?...}@booking-db:5432/booking
      FLIGHT_SERVICE_URL: http://flight:8081
      IDENTITY_SERVICE_URL: http://identity:8080
      NOTIFICATION_SERVICE_URL: http://notification:8084
    networks:
      - apollo-airlines

  redis:
    image: redis:7-alpine
    # Notice: NO ports: block — reachable on apollo-airlines bridge only
    networks:
      - apollo-airlines

networks:
  apollo-airlines:
    driver: bridge
```

Why do `frontend` and `booking` point at different hostnames for the same APIs?

1. **Browser client (host namespace):** `frontend` (`:3000`) serves static HTML/JS to your browser. That JavaScript executes **on your host machine**, outside `apollo-airlines`, so it must dial published host ports (`http://localhost:8080–8083`).
2. **Container client (`apollo-airlines` bridge):** `booking` executes **inside** `launchpad_apollo-airlines`, so it dials Docker DNS service names (`http://identity:8080`, `http://flight:8081`, `http://notification:8084`, `booking-db:5432`).
3. **Internal-only services:** `redis` (and the three PostgreSQL databases in Launchpad) publish **no** host ports (`ports:` omitted), exposing `6379` and `5432` strictly to containers on `apollo-airlines`.

| Caller position | `http://localhost:8081` reaches | `http://flight:8081` reaches | `redis:6379` reaches |
|---|---|---|---|
| Host browser / terminal | `flight` via `iptables` DNAT (`-p 8081:8081`) | **NXDOMAIN** (Docker DNS is container-only) | Unreachable (`redis` has no `ports:`) |
| `booking` container | `booking`'s own loopback → **connection refused** | `flight` directly over `br-*` bridge | `redis` directly over `br-*` bridge |

### What Docker DNS, `EXPOSE`, and `ports:` do NOT do

- **Docker DNS does NOT check `/readyz` health.** If `flight` is running but `flight-db` is stopped (`503` on `/readyz`), `127.0.0.11` still returns `flight`'s IP; only when the container stops/is removed does its DNS record disappear.
- **`EXPOSE` does NOT publish ports or alter `iptables`.** Only `ports:` (`-p`) opens a host socket.
- **Sharing a bridge network does NOT encrypt traffic or enforce L4/L7 authorization.** Any container attached to `apollo-airlines` can connect to `redis:6379` or `booking-db:5432`.

## Diagnostic sequence: test from the caller's network namespace

Testing `curl localhost:8081` from your host terminal proves nothing about whether `booking` can reach `flight`. Always execute network checks from inside the **client container's** namespace in three steps:

1. **DNS resolution:** Does `getent hosts <service>` return an IP from `127.0.0.11`?
2. **TCP listener & bind address:** Does `nc -zv <service> <port>` or `wget` connect?
3. **Application protocol:** Does HTTP return `200`/`503` (or is it an auth/route error)?

## Inspect, break, and recover on Launchpad's bridge network

From `Apollo11/stages/launchpad/` with the stack up:

### 1. Inspect bridge IPAM, `/etc/resolv.conf`, and service DNS

```bash
docker network inspect launchpad_apollo-airlines -f '{{range .Containers}}{{.Name}}={{.IPv4Address}} {{end}}'
docker compose exec booking cat /etc/resolv.conf
docker compose exec booking getent hosts flight
curl -i http://localhost:8082/healthz
```

Expected output excerpt (IPs vary per run):

```text
launchpad-booking-1=172.18.0.6/16 launchpad-flight-1=172.18.0.4/16 ...

nameserver 127.0.0.11
options ndots:0

172.18.0.4        flight  172.18.0.4

HTTP/1.1 200 OK
Content-Type: application/json; charset=utf-8
{"status":"ok"}
```

### 2. Break: dial `localhost` from inside `booking` and isolate a container off the bridge

Run a failing check from `booking`'s namespace (`localhost:8081`), then run an isolated container on Docker's default `bridge` network (not `launchpad_apollo-airlines`):

```bash
docker compose exec booking wget -qO- http://localhost:8081/healthz || echo "failed: localhost inside booking"
docker run --rm alpine:3.20 wget -qO- http://flight:8081/healthz || echo "failed: default bridge has no Docker DNS for flight"
```

```text
wget: can't connect to remote host (127.0.0.1): Connection refused
failed: localhost inside booking
wget: bad address 'flight:8081'
failed: default bridge has no Docker DNS for flight
```

### 3. Recover and prove container-to-container connectivity

Query `flight` by service name from inside `booking` (and verify `booking`'s end-to-end dependency readiness):

```bash
docker compose exec booking wget -qO- http://flight:8081/healthz
docker compose exec booking wget -qO- http://localhost:8082/readyz
```

```text
{"status":"ok"}
{"status":"ok"}
```

## Network failure symptom matrix

| Symptom | Client position | Root cause | First diagnostic command |
|---|---|---|---|
| `wget: bad address 'flight:8081'` | Container | Wrong service name or container not attached to `launchpad_apollo-airlines` | `docker compose exec <svc> getent hosts flight` |
| `Connection refused` to `localhost:8081` | Container | Dialing container's own `lo` instead of `http://flight:8081` | `docker compose exec <svc> env \| grep URL` |
| `Connection refused` on host `localhost:8080` | Host / browser | Port not published in `ports:` or server bound to `127.0.0.1` inside container | `docker compose ps` and `docker compose logs <svc>` |
| Browser fails with `ERR_NAME_NOT_RESOLVED` on `http://flight:8081` | Browser | `VITE_FLIGHT_URL` baked as Docker-internal name instead of `localhost:8081` | Inspect `frontend` build `args:` in `docker-compose.yml` |

## Common misconceptions

- **"If `curl localhost:8081` works on my laptop, `booking` can reach `localhost:8081`."** Your laptop terminal and `booking` execute in separate `net` namespaces with separate `127.0.0.1` loopback interfaces.
- **"Container names resolve everywhere on the host."** Embedded DNS at `127.0.0.11` exists only inside user-defined Docker bridge networks, never on your host browser or Docker's legacy default `bridge`.
- **"`EXPOSE 6379` lets my laptop connect to Redis."** `EXPOSE` is metadata only; `redis` in `stages/launchpad/docker-compose.yml` omits `ports:`, so host tools cannot reach `localhost:6379`.
- **"Docker DNS removes an unhealthy container from DNS."** DNS reflects container attachment on the bridge, not `/readyz` HTTP status.

## Check your understanding

<details>
<summary>Your browser reaches <code>http://localhost:8081/healthz</code>, yet <code>booking</code> fails with <code>connection refused</code>. What is wrong?</summary>

`booking` is likely configured with `http://localhost:8081` instead of `http://flight:8081`, dialing its own container loopback instead of the `flight` container across the bridge.
</details>

<details>
<summary>Why does <code>stages/launchpad/code/identity/Dockerfile</code> pass <code>--host 0.0.0.0</code> to <code>uvicorn</code>?</summary>

Published host traffic arrives via `iptables` DNAT on the container's `eth0` bridge interface, and sibling containers connect to `eth0` over the bridge. Binding to `127.0.0.1` ignores `eth0` and rejects both.
</details>

<details>
<summary>What happens when you run <code>docker run --rm alpine:3.20 wget -qO- http://flight:8081/healthz</code> without <code>--network</code>?</summary>

It attaches to Docker's legacy default `bridge` network, which has no embedded DNS server for container names, so `flight` fails to resolve.
</details>

<details>
<summary>Why do Launchpad's <code>frontend</code> build args use <code>localhost:8080–8083</code> while <code>booking</code> uses <code>http://flight:8081</code>?</summary>

`frontend` compiles React JavaScript that runs in the user's browser on the host (which dials published host ports), whereas `booking` executes inside the `apollo-airlines` bridge network (which dials Docker DNS service names).
</details>

## Where this leads

Reaching a container over the network does not mean that container can serve requests or retain data across upgrades. Next, [State and dependencies](./state-and-dependencies) covers named volumes, PostgreSQL `initdb` lifecycle rules, bounded startup retries, and the operational difference between `/healthz` and `/readyz`. In Kubernetes (Stages 1–2), Docker's single-host bridge DNS and `iptables` DNAT generalize into CoreDNS, `Service` ClusterIPs, `EndpointSlice` readiness gating, and Envoy Gateway in [Services and readiness](../workloads/services-and-readiness).

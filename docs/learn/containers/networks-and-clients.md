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

<ArchitectureCanvas
  title="Why localhost Means Different Machines for Browser vs. Containers"
  subtitle="Each container has its own network namespace (lo + eth0), bridged together on launchpad_apollo-airlines."
  flow={["Host Browser (host loopback)", "Docker Port DNAT (:8082)", "Linux Bridge (br-... + 127.0.0.11 DNS)", "booking eth0 <-> flight eth0"]}
  zones={[
    {
      id: "host",
      title: "Host Network Namespace",
      subtitle: "Browser & host curl",
      tone: "edge",
      items: [
        {
          id: "host-net",
          name: "Host Loopback (localhost)",
          badge: "Host NS",
          sublabel: "localhost:3000 · 8080–8083",
          tone: "edge",
          connectsTo: ["booking"],
          detail: "From the browser, localhost points to the host machine—reaching containers only through explicitly published ports: [host:container] NAT rules."
        }
      ]
    },
    {
      id: "bridge",
      title: "Docker Bridge Network",
      subtitle: "launchpad_apollo-airlines",
      tone: "worker",
      items: [
        {
          id: "dns",
          name: "Bridge + Docker DNS",
          badge: "127.0.0.11",
          sublabel: "br-... veth switch + DNS",
          tone: "control",
          connectsTo: ["booking", "flight"],
          detail: "Connects all 10 container veth pairs and resolves service names (like flight -> 172.x.0.4) dynamically across container recreations."
        },
        {
          id: "booking",
          name: "booking net namespace",
          badge: "172.x.0.6",
          sublabel: "lo (no :8081) · eth0 :8082",
          tone: "workload",
          connectsTo: ["flight"],
          detail: "Inside booking, localhost reaches only booking itself. Calling http://localhost:8081 fails with Connection refused; it must call http://flight:8081."
        },
        {
          id: "flight",
          name: "flight net namespace",
          badge: "172.x.0.4",
          sublabel: "lo :8081 · eth0 :8081",
          tone: "data",
          detail: "Receives frames over eth0 from the Linux bridge and responds to booking regardless of whether host ports are published."
        }
      ]
    }
  ]}
/>

## Linux bridge, `veth` pairs, `iptables` DNAT, and Docker embedded DNS (`127.0.0.11`)

Three concrete Linux kernel mechanisms connect Apollo's 10 containers without hard-coding IPs:

### 1. User-defined bridge and `veth` pairs

When Compose brings up `stages/launchpad/docker-compose.yml`, Docker creates a user-defined bridge network (`launchpad_apollo-airlines`, backed by a kernel Linux bridge interface `br-<network-id>` on the host). For each attached container, Docker creates a virtual Ethernet (`veth`) pair—placing one end inside the container's `net` namespace as `eth0` and attaching the host end to `br-<network-id>`. Containers on the same bridge exchange Ethernet frames and IP packets directly on any listening port, even when **no** host ports are published.

### 2. Embedded Docker DNS (`127.0.0.11`)

Container IP addresses are ephemeral: recreating `flight` or `booking-db` can assign a new IP on the bridge subnet. On every **user-defined** bridge network (never on Docker's legacy default `bridge` network), the Docker daemon binds an internal DNS server inside each container's namespace and writes `nameserver 127.0.0.11` into `/etc/resolv.conf`.

<FlowStepper
  title="Embedded Docker DNS (127.0.0.11): Surviving Container IP Changes"
  subtitle="Follow how booking resolves flight dynamically on a user-defined bridge even after flight is recreated with a new IP."
  viewBox="0 0 900 280"
  nodes={[
    {id: "booking", label: "booking container", sublabel: "/etc/resolv.conf -> 127.0.0.11", x: 24, y: 112, width: 224, height: 58, tone: "workload"},
    {id: "dns", label: "Docker DNS (127.0.0.11)", sublabel: "User-defined bridge resolver", x: 334, y: 46, width: 232, height: 58, tone: "control"},
    {id: "flight", label: "flight container", sublabel: "172.18.0.4 -> recreated .0.9", x: 650, y: 112, width: 226, height: 58, tone: "data"},
    {id: "br", label: "Linux Bridge (br-...)", sublabel: "veth pair L2/IP forwarding", x: 334, y: 184, width: 232, height: 56, tone: "edge"}
  ]}
  edges={[
    {id: "e1", from: "booking", to: "dns", label: "DNS A: flight"},
    {id: "e2", from: "booking", to: "br", label: "TCP :8081"},
    {id: "e3", from: "br", to: "flight", label: "172.18.0.4 / .0.9"}
  ]}
  steps={[
    {
      badge: "Step 1 · Lookup",
      title: "booking queries Docker embedded DNS (127.0.0.11) for 'flight'",
      description: "On user-defined Compose networks, Docker injects nameserver 127.0.0.11 inside every container and maps service names to current container IPs.",
      activeNodes: ["booking", "dns"],
      activeEdges: ["e1"]
    },
    {
      badge: "Step 2 · Connect",
      title: "Traffic flows over veth pairs and the Linux bridge to 172.18.0.4:8081",
      description: "Docker DNS returns 172.18.0.4, and booking connects directly across br-... to flight's eth0 interface.",
      activeNodes: ["booking", "br", "flight"],
      activeEdges: ["e2", "e3"]
    },
    {
      badge: "Step 3 · Recreate",
      title: "flight is recreated with a new IP (172.18.0.9)—DNS updates automatically",
      description: "Wait for old IP changes: Docker DNS immediately returns 172.18.0.9 on the next lookup so hardcoded IPs are never needed.",
      activeNodes: ["booking", "dns", "flight"],
      activeEdges: ["e1", "e2", "e3"]
    }
  ]}
/>

### 3. Host port publishing (`iptables` DNAT) and the `0.0.0.0` bind rule

Publishing a port with `ports: ["8082:8082"]` (`<host>:<container>`) instructs Docker to program host kernel `iptables` NAT (`DNAT`) rules in the `DOCKER` chain—rewriting traffic arriving on host port `8082` to `<container-ip>:8082` across the bridge.

That DNAT packet arrives on the container's **`eth0` interface**, not `lo`. If a server inside a container binds to `127.0.0.1:8080` instead of `0.0.0.0:8080`, the kernel drops or refuses packets arriving on `eth0`. That is why `stages/launchpad/code/identity/Dockerfile` explicitly passes `--host 0.0.0.0 --port 8080` to `uvicorn`, and all Go services bind `:808x` (`0.0.0.0`).

<ComparisonView
  title="Container Bind Address Trap: 127.0.0.1 vs. 0.0.0.0"
  subtitle="Port-mapped traffic from the host and peer traffic from the Docker bridge arrive on eth0—not on container loopback (lo)."
  left={{
    title: "Bound to 127.0.0.1:8080",
    badge: "lo Only · Breaks",
    tone: "danger",
    summary: "Listening only on loopback rejects packets entering on eth0.",
    points: [
      {label: "From inside container", value: "Works (curl localhost:8080)"},
      {label: "From host or booking", value: "Connection refused / reset on eth0"},
      {label: "Fix", value: "Never bind container servers to 127.0.0.1"}
    ],
    verdict: "Unreachable from host ports and peer containers"
  }}
  right={{
    title: "Bound to 0.0.0.0:8080",
    badge: "lo + eth0 · Apollo Default",
    tone: "data",
    summary: "Accepts connections on both container loopback and eth0 bridge interface.",
    points: [
      {label: "identity (FastAPI)", value: "uvicorn --host 0.0.0.0 --port 8080"},
      {label: "Go services", value: "Listen on :8081 / :8082 / :8083 / :8084"},
      {label: "Health & peers", value: "Accepts localhost probes AND bridge/DNAT traffic"}
    ],
    verdict: "Required for Docker Compose ports and Kubernetes Services"
  }}
/>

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

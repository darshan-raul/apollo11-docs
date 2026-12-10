---
title: "Networks and clients"
description: "Build a 2-container Docker network, see why localhost means different machines inside vs outside containers, and trace Apollo's browser-vs-container routing."
---

# Networks and clients

*Launchpad*

:::info[What you will build and learn]
- See firsthand why `localhost` works in your laptop terminal yet fails with `connection refused` inside a container.
- Build a 2-container Docker network from scratch and prove how container-name DNS works (and when it breaks).
- Understand the `0.0.0.0` bind rule (`uvicorn --host 0.0.0.0`).
- Map Apollo Airlines' dual-client network in Launchpad (`localhost:808x` for your browser vs. `flight:8081` for backend containers).
:::

## Why `localhost` works on your laptop and breaks inside a container

Suppose Launchpad's `booking` container tries to call `flight` at `http://localhost:8081`—the exact URL that returns `200 OK` from `curl` on your laptop. Inside `booking`, it fails immediately with `connection refused`. Meanwhile, if your browser tries `http://flight:8081`, DNS fails with `ERR_NAME_NOT_RESOLVED`.

Every connection starts from the **caller's** network namespace:

- Each container gets its own virtual network card (`eth0`), routing table, and **its own `localhost` (`127.0.0.1`)**.
- When **your browser** dials `localhost`, it talks to your **laptop**.
- When **`booking`** dials `localhost`, it talks to **`booking` itself**—where nothing is listening on port `8081`.

<FlowStepper
  title="Why localhost Means Different Machines for Browser vs. Containers"
  subtitle="Press Play or Next → to trace how packets leave the host browser vs. inside booking's network namespace."
  viewBox="0 0 920 360"
  zones={[
    {id: "z-host", label: "Your Laptop (Host NS)", x: 16, y: 18, width: 210, height: 112, tone: "edge"},
    {id: "z-booking", label: "booking Container NS", x: 16, y: 152, width: 210, height: 196, tone: "worker"},
    {id: "z-bridge", label: "Bridge · launchpad_apollo-airlines", x: 266, y: 18, width: 620, height: 330, tone: "data"}
  ]}
  nodes={[
    {id: "browser", label: "Browser / curl", sublabel: "Host localhost:8081", x: 30, y: 54, width: 182, height: 56, tone: "edge"},
    {id: "booking-eth", label: "booking eth0", sublabel: "172.x.0.6", x: 30, y: 186, width: 182, height: 54, tone: "workload"},
    {id: "booking-lo", label: "booking lo (127.0.0.1)", sublabel: "Nothing on :8081", x: 30, y: 278, width: 182, height: 54, tone: "danger"},
    {id: "host-port", label: "Published Port", sublabel: "-p 8081:8081 DNAT", x: 310, y: 54, width: 184, height: 56, tone: "edge"},
    {id: "dns", label: "Docker DNS", sublabel: "127.0.0.11 -> 172.x.0.4", x: 310, y: 186, width: 184, height: 54, tone: "control"},
    {id: "flight", label: "flight eth0 :8081", sublabel: "0.0.0.0:8081 (172.x.0.4)", x: 640, y: 120, width: 214, height: 60, tone: "data"}
  ]}
  edges={[
    {id: "e-browser-port", from: "browser", to: "host-port", label: ":8081"},
    {id: "e-port-flight", from: "host-port", to: "flight", label: "DNAT"},
    {id: "e-lo-fail", from: "booking-eth", to: "booking-lo", label: "refused"},
    {id: "e-dns", from: "booking-eth", to: "dns", label: "DNS", dashed: true},
    {id: "e-bridge", from: "dns", to: "flight", label: "flight:8081"}
  ]}
  steps={[
    {
      badge: "Step 1 · Host Browser",
      title: "Browser calls http://localhost:8081 via the published host port",
      description: "React executes in your laptop's browser outside Docker's network. Calling localhost:8081 hits Docker's published -p 8081:8081 port forwarder (iptables DNAT) and reaches flight's eth0 interface.",
      activeNodes: ["browser", "host-port", "flight"],
      activeEdges: ["e-browser-port", "e-port-flight"]
    },
    {
      badge: "Step 2 · Loopback Trap",
      title: "Inside booking, localhost:8081 hits booking's own loopback (Connection refused)",
      description: "Every container has its own network namespace and its own 127.0.0.1 (lo). When booking dials localhost:8081, the packet never leaves booking—and nothing inside booking listens on 8081.",
      activeNodes: ["booking-eth", "booking-lo"],
      activeEdges: ["e-lo-fail"]
    },
    {
      badge: "Step 3 · Docker DNS",
      title: "booking resolves the service name 'flight' via embedded DNS (127.0.0.11)",
      description: "On user-defined networks (like launchpad_apollo-airlines), Docker injects nameserver 127.0.0.11 into /etc/resolv.conf, mapping 'flight' to its current bridge IP (172.x.0.4).",
      activeNodes: ["booking-eth", "dns"],
      activeEdges: ["e-dns"]
    },
    {
      badge: "Step 4 · Bridge Traffic",
      title: "booking reaches flight:8081 over the bridge (even without host ports)",
      description: "Because flight binds 0.0.0.0:8081 (not 127.0.0.1), packets arriving on flight's eth0 succeed—just as booking reaches redis:6379 and booking-db:5432 with zero published host ports.",
      activeNodes: ["booking-eth", "dns", "flight"],
      activeEdges: ["e-dns", "e-bridge"]
    }
  ]}
/>

## Step 1: Build a 2-container network and hit both failures

Create a custom Docker network and start one mock web server (`flight-mock`) with port `8089` published to your laptop:

```bash
docker network create apollo-net
docker run -d --name flight-mock --network apollo-net -p 8089:80 nginx:1.27-alpine
```

Now test reaching `flight-mock` from **three places**:

1. **From your laptop terminal:** `localhost:8089` works because `-p 8089:80` forwarded the host port, while `flight-mock` fails because your laptop does not use Docker's DNS:

```bash
curl -sI http://localhost:8089 | head -n 1
curl -sI http://flight-mock || echo "host cannot resolve container names"
```

2. **From another container on `apollo-net`:** `localhost:80` fails (that container's own loopback has no server), while `http://flight-mock:80` works by name:

```bash
docker run --rm --network apollo-net alpine:3.20 wget -qO- http://localhost:80 || echo "localhost inside container failed"
docker run --rm --network apollo-net alpine:3.20 wget -qO- http://flight-mock:80 | head -n 3
```

```text
wget: can't connect to remote host (127.0.0.1): Connection refused
localhost inside container failed
<!DOCTYPE html>
<html>
<head>
```

3. **From a container on Docker's default network (forgetting `--network`):**

```bash
docker run --rm alpine:3.20 wget -qO- http://flight-mock:80 || echo "default bridge has no container DNS"
```

```text
wget: bad address 'flight-mock:80'
default bridge has no container DNS
```

Container-name DNS only exists on **user-defined networks** (like `apollo-net`, or the network Docker Compose creates automatically for your stack).

## Step 2: The `0.0.0.0` bind rule (why servers must not bind `127.0.0.1`)

When traffic comes from another container or from a published host port (`-p 8089:80`), packets arrive on the container's `eth0` network interface—**not** on `127.0.0.1` (`lo`). If an app binds only to `127.0.0.1:8080`, `curl localhost:8080` works *inside* that container while every other container and your browser get `Connection refused`.

That is why `stages/launchpad/code/identity/Dockerfile` starts FastAPI with `--host 0.0.0.0`:

```dockerfile
CMD ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8080"]
```

Apollo's Go services similarly listen on `:8081`–`:8084` (`0.0.0.0`), accepting connections on both `lo` and `eth0`.

## Step 3: How Apollo's two clients talk in Launchpad

In `stages/launchpad/docker-compose.yml`, all 10 containers join one Compose network (`apollo-airlines`), yet `frontend` and `booking` use completely different URLs for the same APIs:

```yaml
# stages/launchpad/docker-compose.yml (networking excerpts)
services:
  frontend:
    build:
      context: ./code/frontend
      args:
        VITE_IDENTITY_URL: http://localhost:8080
        VITE_FLIGHT_URL: http://localhost:8081
        VITE_BOOKING_URL: http://localhost:8082
        VITE_SEARCH_URL: http://localhost:8083
    ports: ["3000:3000"]
    networks: [apollo-airlines]

  booking:
    ports: ["8082:8082"]
    environment:
      DATABASE_URL: postgresql://${POSTGRES_USER:?...}:${POSTGRES_PASSWORD:?...}@booking-db:5432/booking
      FLIGHT_SERVICE_URL: http://flight:8081
      IDENTITY_SERVICE_URL: http://identity:8080
      NOTIFICATION_SERVICE_URL: http://notification:8084
    networks: [apollo-airlines]

  redis:
    image: redis:7-alpine
    # No ports: block -> reachable only inside apollo-airlines
    networks: [apollo-airlines]
```

- **Your browser (`localhost:8080–8083`):** `frontend` serves React files to your laptop, where the JavaScript executes *outside* Docker. So `VITE_*` must point to published `localhost` ports.
- **Backend containers (`http://flight:8081`, `redis:6379`):** `booking` runs *inside* `apollo-airlines`, so it uses Compose service names—even for `redis` and the Postgres databases, which publish **no** host ports at all.

| From | `http://localhost:8081` | `http://flight:8081` | `redis:6379` |
|---|---|---|---|
| **Your browser / laptop terminal** | Reaches `flight` (`-p 8081:8081`) | Fails (no Docker DNS on host) | Unreachable (no `ports:` published) |
| **`booking` container** | Fails (`localhost` is `booking`) | Reaches `flight` over bridge | Reaches `redis` over bridge |

When debugging a network error, always run your test **from inside the caller container** (`docker compose exec <caller> ...`) in three steps:
1. **DNS:** `getent hosts flight`
2. **TCP / HTTP reachability:** `wget -qO- http://flight:8081/healthz`
3. **App response:** check the HTTP status code (`200` vs `503` vs `401`).

## Quick troubleshooting & common traps

| Symptom | Root cause | Diagnostic / Fix |
|---|---|---|
| `wget: bad address 'flight:8081'` | Wrong service name or container is on the default `bridge` network | Attach both containers to the same Compose/user-defined network; check `getent hosts flight` |
| `Connection refused` to `localhost:8081` from `booking` | Container is dialing its own loopback interface | Change `FLIGHT_SERVICE_URL` to `http://flight:8081` |
| `Connection refused` on laptop `localhost:8080` | Missing `ports:` mapping, or app bound to `127.0.0.1` instead of `0.0.0.0` | Add `ports: ["8080:8080"]` and bind server to `0.0.0.0` |
| Browser error `ERR_NAME_NOT_RESOLVED` for `http://flight:8081` | `VITE_FLIGHT_URL` was built with an internal container name | Rebuild `frontend` with `http://localhost:8081` (or an Ingress URL in Stage 2) |

Also keep two boundaries in mind:
- **Docker DNS does not check `/readyz`:** If `flight` is running while `flight-db` is down, Docker DNS still returns `flight`'s IP as long as the container has not exited.
- **Same bridge = no isolation:** Any container on `apollo-airlines` can connect to `redis:6379` or `booking-db:5432` unless separated into distinct networks.

## Under the hood (optional)

<details>
<summary>Under the hood (optional): veth pairs, Linux bridges, 127.0.0.11 DNS, and iptables DNAT</summary>

1. **Virtual Ethernet (`veth`) pairs and Linux bridge:** For a user-defined network, Docker creates a Linux bridge interface (`br-<network-id>`) on the host and plugs each container in via a `veth` pair (one end inside the container's `net` namespace as `eth0`, the other attached to `br-...`).
2. **Embedded Docker DNS (`127.0.0.11`):** On user-defined networks, Docker writes `nameserver 127.0.0.11` into each container's `/etc/resolv.conf`. When a service is recreated with a new bridge IP, Docker updates its internal DNS mapping immediately.
3. **Host port publishing (`iptables` DNAT):** `ports: ["8082:8082"]` programs host `iptables` `DNAT` rules in the `DOCKER` chain, forwarding packets arriving on host port `8082` across the bridge to `<container-ip>:8082`.

</details>

## Check your understanding

<KnowledgeCheck
  title="Check your understanding: networks and clients"
  questions={[
    {
      question: "curl http://localhost:8081/healthz works on your laptop, yet booking fails with connection refused on the exact same URL. Why?",
      options: [
        "Docker blocks port 8081 between containers by default.",
        "Inside booking, localhost points to booking's own loopback interface—not your laptop or the flight container.",
        "Go services cannot receive HTTP calls over localhost."
      ],
      answer: 1,
      explanation: "Each container has its own network namespace and its own 127.0.0.1. booking must dial http://flight:8081 over the shared Docker network."
    },
    {
      question: "Why does stages/launchpad/code/identity/Dockerfile run uvicorn with --host 0.0.0.0 instead of 127.0.0.1?",
      options: [
        "Incoming traffic from host port forwarding and sibling containers arrives on eth0, which 127.0.0.1 ignores.",
        "0.0.0.0 enables HTTPS automatically.",
        "Python refuses to start on 127.0.0.1 inside Linux containers."
      ],
      answer: 0,
      explanation: "Binding 127.0.0.1 listens only on loopback (lo), dropping connections arriving on the container's bridge interface (eth0)."
    },
    {
      question: "Why does docker run --rm alpine:3.20 wget -qO- http://flight-mock:80 fail unless you pass --network apollo-net?",
      options: [
        "Alpine Linux has no DNS client.",
        "Containers without --network join Docker's legacy default bridge, which has no container-name DNS.",
        "Nginx refuses connections from Alpine containers."
      ],
      answer: 1,
      explanation: "Docker only provides automatic container-name DNS on user-defined networks (like apollo-net or Compose networks)."
    }
  ]}
/>

## Clean up & where this leads

Remove the test container and network when you are done:

```bash
docker rm -f flight-mock && docker network rm apollo-net
```

To diagnose a service that cannot reach its database, and a host port clash, see [Operate Docker and Compose](../../operate/docker-and-compose.md) (Tasks 8–9).

Next, [State and dependencies](./state-and-dependencies) tackles two questions every multi-container app hits: where database files actually survive container replacement, and how `/healthz` vs. `/readyz` keeps a downed database from crash-looping healthy web servers.

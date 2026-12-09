---
title: "Capstone — A Passenger's Booking"
sidebar_label: Follow a Booking
description: "One booking traced through edge, Service, Pods, dependencies, storage, delivery, telemetry and scaling, with a self-assessment rubric."
---

# Capstone: follow a passenger's booking

:::info[What you will learn]
By the end of this capstone walkthrough, you will be able to:
- Trace a single `POST /api/bookings` request end to end across **edge routing, Service discovery, inter-service auth, PostgreSQL persistence, async Redis fan-out, delivery, telemetry, and autoscaling**.
- Strictly separate **control-plane configuration** (`Gateway`, `HTTPRoute`, `Service`, `EndpointSlice`, `ServiceMonitor`) from **data-plane traffic** (Envoy listener, kernel iptables/IPVS rules, TCP sockets, Postgres WAL).
- Classify evidence from weakest (API acceptance) to strongest (passenger-visible HTTP + database state) and state exactly what each layer **does not** prove.
- Reason accurately about the hardest distributed failure case: a `booking` Pod terminating mid-request after reserving a seat or committing a row.
:::

## Why one booking exercises seven subsystems in 150ms

Every preceding chapter isolated one Kubernetes mechanism—Deployments, Services, Envoy Gateway, StatefulSets, probes, Helm/Argo CD, OpenTelemetry/Prometheus/Loki, and Redis/HPA. Real production incidents never arrive labeled with a single chapter name.

When a passenger clicks **Book Flight** in the Apollo Airlines UI, one HTTPS request triggers **seven Kubernetes subsystems** and **seven running components** (`frontend`, `booking`, `identity`, `flight`, `booking-db`, `notification`, `redis`) in under 150 milliseconds. If that booking returns `502 Bad Gateway` or times out after the seat was decremented, your job is to tell a coherent causal story across every hop—and know which command proves which claim.

## Separating etcd API state from live Envoy, kernel, and Postgres traffic

Before tracing the request, lock in one rule: **packets never traverse Kubernetes API objects.**

- `Gateway`, `HTTPRoute`, and `ReferenceGrant` are etcd records watched by the Envoy Gateway controller, which compiles them into Envoy xDS configuration pushed to the running Envoy data-plane Pod.
- `Service` and `EndpointSlice` are etcd records watched by `kube-proxy` on each node, which programs Linux kernel rules (`iptables` / `IPVS`)—or watched directly by Envoy when routing to Pod IPs.
- `ServiceMonitor` is an etcd record watched by the Prometheus Operator to generate scrape config; Prometheus itself performs the HTTP `GET /metrics` scrape.

<ArchitectureCanvas
  title="One Apollo Booking Through Kubernetes: Control Plane Config -> Live Request Graph"
  subtitle="Gateway + HTTPRoute, Service + EndpointSlice, and ServiceMonitor live asynchronously in etcd; live booking requests flow directly through Envoy, booking, identity, flight, booking-db-0, and async Redis notification."
  flow={["Passenger Browser", "Envoy Gateway (:443)", "booking (:8082)", "identity + flight + booking-db-0", "notification -> redis-0"]}
  zones={[
    {
      id: "cap-cp",
      title: "Control Plane (etcd Config & Scrape Watchers)",
      subtitle: "Programs xDS, kernel NAT, and Prometheus scrape config",
      tone: "control",
      items: [
        {
          id: "cap-gw",
          name: "Gateway + HTTPRoute",
          badge: "booking.apollo.local",
          sublabel: "xDS push -> Envoy Gateway",
          tone: "control",
          detail: "Defines TLS termination, host/path matchers, and Service weights pushed dynamically via xDS to Envoy.",
          connectsTo: ["cap-envoy"],
        },
        {
          id: "cap-eps",
          name: "Service + EndpointSlice",
          badge: "Ready Pod IPs",
          sublabel: "Programs booking :8082 routing",
          tone: "control",
          detail: "Publishes Ready booking Pod IPs so Envoy and kube-proxy route only to passing /readyz endpoints.",
          connectsTo: ["cap-svc"],
        },
        {
          id: "cap-sm",
          name: "ServiceMonitor -> Prometheus",
          badge: "GET /metrics",
          sublabel: "Scrapes Ready booking Pod",
          tone: "data",
          detail: "Prometheus Operator renders scrape rules from ServiceMonitor; Prometheus pulls booking /metrics every 30s.",
          connectsTo: ["cap-booking"],
        },
      ],
    },
    {
      id: "cap-dp",
      title: "Data Plane (Live Request Execution Graph)",
      subtitle: "Sync verification & DB commit -> async queue notification",
      tone: "worker",
      items: [
        {
          id: "cap-envoy",
          name: "Passenger Browser -> Envoy Proxy",
          badge: "MetalLB IP :443 TLS / :80",
          sublabel: "frontend UI -> TLS edge",
          tone: "edge",
          detail: "Passenger UI sends POST /api/bookings over TLS; Envoy terminates TLS and routes per HTTPRoute.",
          connectsTo: ["cap-svc"],
        },
        {
          id: "cap-svc",
          name: "booking Service (:8082)",
          badge: "ClusterIP / EndpointSlice",
          sublabel: "Selects Ready booking Pod",
          tone: "control",
          detail: "Directs booking API call to a healthy Go/Gin replica.",
          connectsTo: ["cap-booking"],
        },
        {
          id: "cap-booking",
          name: "Ready booking Pod (Go/Gin :8082)",
          badge: "Core orchestrator",
          sublabel: "Propagates traceparent & SERVICE JWT",
          tone: "workload",
          detail: "Executes: 1) GET /api/users/:id -> identity, 2) GET /api/flights/:id + 3) PATCH /seats -> flight, 4) INSERT INTO bookings -> booking-db-0, 5) async POST /api/notify.",
          connectsTo: ["cap-id", "cap-fl", "cap-db", "cap-notif"],
        },
        {
          id: "cap-id",
          name: "identity (:8080)",
          badge: "1. Passenger JWT",
          sublabel: "GET /api/users/:id",
          tone: "workload",
          detail: "Verifies caller passenger identity synchronously.",
        },
        {
          id: "cap-fl",
          name: "flight (:8081)",
          badge: "2–3. SERVICE JWT",
          sublabel: "GET flight · PATCH /seats",
          tone: "workload",
          detail: "Reads flight metadata and atomically decrements available seats.",
        },
        {
          id: "cap-db",
          name: "booking-db-0",
          badge: "4. INSERT bookings",
          sublabel: "PostgreSQL 15 + 1Gi PVC",
          tone: "data",
          detail: "Persists booking row durably to StatefulSet EBS/local-path PVC before HTTP 201 returns.",
        },
        {
          id: "cap-notif",
          name: "notification (:8084) -> redis-0",
          badge: "5. Async notify",
          sublabel: "LPUSH notifications:queue (:6379)",
          tone: "warn",
          detail: "Triggered asynchronously with context.WithoutCancel; queues confirmation work onto Redis without stalling HTTP 201.",
        },
      ],
    },
  ]}
/>

## Tracing POST /api/bookings hop by hop

### Exact application call sequence (`stages/stage6/code/booking/main.go`)

In Stages 4–7, Envoy Gateway's `apollo-gateway` terminates TLS on port `443` using `apollo-edge-tls` (Stages 5–7; `apollo-tls-secret` in Stages 2.5–4) while keeping the `:80` HTTP listener (and Stage 2.5's `09-httproute-https-redirect.yaml` redirects `redirect.apollo.local` with `301` to HTTPS). When `POST https://booking.apollo.local/api/bookings` arrives with `Authorization: Bearer <passenger-jwt>` and JSON body `{"flightId": "<uuid>"}`:

1. **Edge → Envoy → `booking` Pod (Stages 2 & 4):**
   - DNS resolves `booking.apollo.local` to the MetalLB IP (local `kind`) or cloud NLB (Stage 9 planned).
   - Envoy terminates TLS on `:443`, matches `Host: booking.apollo.local` against `HTTPRoute/booking` (`apollo-airlines-apps`), and forwards plain HTTP inside the cluster to a **Ready** Pod IP from `booking`'s `EndpointSlice` (only Pods passing `/healthz/ready` appear as ready endpoints; `/readyz` is kept for compatibility).
2. **Passenger verification (`booking` → `identity:8080`):**
   - `booking` validates the JWT signature (`JWT_SECRET` from `apollo-airlines-secrets`), extracts `userID`, and calls `GET http://identity:8080/api/users/<userID>`, forwarding `Authorization`, `X-Request-ID`, and W3C `traceparent` headers.
3. **Flight check & seat reservation (`booking` → `flight:8081`):**
   - `booking` calls `GET http://flight:8081/api/flights/<flightID>` and rejects `CANCELLED`, `DEPARTED`, or `ARRIVED` flights (`422`).
   - `booking` mints a short-lived (5-minute) HS256 `SERVICE` JWT (`sub: "booking-service"`, `role: "SERVICE"`) and calls `PATCH http://flight:8081/api/flights/<flightID>/seats` with `{"delta": -1}`.
4. **Durable write (`booking` → `booking-db:5432`, Stage 3):**
   - `booking` generates reference `AA-<year>-<6-hex>` and executes `INSERT INTO bookings (booking_reference, user_id, flight_id, status) VALUES ($1, $2, $3, 'CONFIRMED') RETURNING ...` against `booking-db-0` (backed by a 1Gi PVC).
   - **Compensating action:** If the SQL insert fails after the seat was already decremented, `booking` calls `PATCH .../seats` with `{"delta": 1}` using `context.WithoutCancel(c.Request.Context())` so a client disconnect does not leak the reserved seat.
5. **Async notification (`booking` → `notification:8084` → `redis:6379`):**
   - `booking` spawns a goroutine (`context.WithoutCancel`) calling `POST http://notification:8084/api/notify` (`"type": "BOOKING_CONFIRMED"`), which executes `LPUSH notifications:queue` in Redis (`stages/stage7/code/notification/main.go`), and immediately returns `201 Created` to the passenger.
6. **Observability & scaling (Stages 6 & 7):**
   - `booking` increments `http_requests_total` (with Prometheus label `service="booking"`), records `http_request_duration_ms`, updates `db_connections_active`, emits structured JSON logs containing `"service":"booking-service"`, `trace_id`, `span_id`, and `request_id` (collected by Alloy → Loki), and exports OTLP gRPC spans to `otel-collector.apollo-observability.svc.cluster.local:4317` (Tempo).
   - Under load, `search` serves cached responses from Redis while HPA (`search-hpa`) adjusts `search` replicas (using its `300s` scale-down stabilization window to evaluate recent recommendations rather than a fixed sleep; `booking` itself has no HPA).

### Evidence matrix across all eight layers

| # | Layer | Active Mechanism | Strong Evidence | What It Does **Not** Prove |
|---|---|---|---|---|
| 1 | **Edge** | DNS + MetalLB/NLB + Envoy Gateway (`HTTPRoute/booking`) | `Gateway` `Programmed=True`, `HTTPRoute` `Accepted=True`, **and** live HTTPS response | `Accepted=True` does not prove Envoy is reachable externally |
| 2 | **Service** | CoreDNS (`booking.apollo-airlines-apps.svc.cluster.local`) + `EndpointSlice` + `kube-proxy` | Ready Pod IP in `EndpointSlice` + successful TCP/HTTP response | Packet never visits `Service` or `EndpointSlice` objects |
| 3 | **App Calls** | `booking` → `identity` → `flight` (with `SERVICE` JWT) → `notification` | Single Tempo trace with child spans + Loki logs sharing `trace_id` | `/healthz/ready=200` does not guarantee this specific flight has seats |
| 4 | **Storage** | StatefulSet `booking-db-0` + headless Service + 1Gi PVC | New Pod UID after restart still mounts same PVC and returns `AA-...` row | Does not prove backups, PITR, or multi-AZ replication |
| 5 | **Lifecycle** | `kubelet` restart vs. ReplicaSet replacement + `preStop` inside `terminationGracePeriodSeconds` | `restartCount` (same UID) vs. new Pod UID; graceful drain with 0 dropped in-flight requests | Does not prove the outcome of a hard-killed in-flight request |
| 6 | **Delivery** | GitHub Actions → GHCR → Helm/Kustomize → Argo CD (Stage 5) | Running Pod `imageID` digest + `rollout status` + Argo `Synced` & `Healthy` | Rollback reverts Deployment config, **not** committed SQL rows or queued notifications |
| 7 | **Telemetry** | Prometheus (metrics), Tempo (traces), Loki (logs) (Stage 6) | `trace_id` joins Tempo span waterfall directly to JSON log lines | Correlation breaks if any hop drops `traceparent` |
| 8 | **Scaling** | Redis cache + `search-hpa` + VPA recommendations (Stage 7) | Before/after k6 latency + cache `HIT/MISS` + `search-hpa` desired/current replicas | Scaling app Pods cannot fix a saturated PostgreSQL StatefulSet |

## The hardest failure: a Pod dies mid-request

Kubernetes self-healing restores **compute capacity**, not the transactional outcome of an interrupted HTTP request:

<FlowStepper
  title="Mid-Request Pod Crash: Why Self-Healing Still Needs Idempotency"
  subtitle="Trace what happens when booking commits to booking-db-0 and is OOMKilled before writing HTTP 201 back to the passenger."
  viewBox="0 0 900 340"
  zones={[
    {id: "edge", label: "Edge & Client", x: 16, y: 18, width: 222, height: 304, tone: "edge"},
    {id: "apps", label: "App Compute (Pods & Controller)", x: 264, y: 18, width: 356, height: 304, tone: "worker"},
    {id: "data", label: "Downstream & Persistence", x: 646, y: 18, width: 236, height: 304, tone: "data"}
  ]}
  nodes={[
    {id: "client", label: "Passenger Browser", sublabel: "POST /api/bookings", x: 36, y: 66, width: 182, height: 56, tone: "edge"},
    {id: "envoy", label: "Envoy Gateway", sublabel: "MetalLB :443 -> 502", x: 36, y: 204, width: 182, height: 56, tone: "warn"},
    {id: "booking", label: "booking Pod (Old)", sublabel: "OOMKilled before 201!", x: 304, y: 66, width: 276, height: 58, tone: "danger"},
    {id: "rs", label: "ReplicaSet Controller", sublabel: "Creates booking (New UID)", x: 304, y: 204, width: 276, height: 58, tone: "control"},
    {id: "flight", label: "flight Service", sublabel: "PATCH seats delta -1 (200)", x: 668, y: 66, width: 192, height: 56, tone: "workload"},
    {id: "db", label: "booking-db-0 (PVC)", sublabel: "INSERT bookings COMMIT", x: 668, y: 204, width: 192, height: 58, tone: "data"}
  ]}
  edges={[
    {id: "e1", from: "client", to: "envoy", label: "HTTPS POST"},
    {id: "e2", from: "envoy", to: "booking", label: "traceparent + X-Req-ID"},
    {id: "e3", from: "booking", to: "flight", label: "Reserve seat"},
    {id: "e4", from: "booking", to: "db", label: "COMMIT row"},
    {id: "e5", from: "booking", to: "envoy", label: "SIGKILL -> 502", dashed: true},
    {id: "e6", from: "rs", to: "booking", label: "Replace Pod", dashed: true}
  ]}
  steps={[
    {
      badge: "Step 1 · Ingress",
      title: "Browser submits POST /api/bookings through Envoy Gateway",
      description: "Envoy terminates TLS on MetalLB 172.18.0.50, attaches W3C traceparent and X-Request-ID headers, and forwards to a Ready booking Pod.",
      activeNodes: ["client", "envoy", "booking"],
      activeEdges: ["e1", "e2"]
    },
    {
      badge: "Step 2 · Seat Reserved",
      title: "booking calls flight Service to decrement seat inventory",
      description: "flight returns 200 OK after decrementing available seats in flight-db-0.",
      activeNodes: ["booking", "flight"],
      activeEdges: ["e3"]
    },
    {
      badge: "Step 3 · Persisted",
      title: "booking-db-0 commits the reservation row to its PVC",
      description: "The booking row is now durably written to pg-data-booking-db-0 on disk.",
      activeNodes: ["booking", "db"],
      activeEdges: ["e4"]
    },
    {
      badge: "Step 4 · Abrupt Crash",
      title: "booking Pod is OOMKilled before sending HTTP 201",
      description: "Before writing the response bytes back to Envoy, the kernel kills the container (Exit 137). Envoy returns 502 Bad Gateway to the passenger.",
      activeNodes: ["booking", "envoy", "client"],
      activeEdges: ["e5"]
    },
    {
      badge: "Step 5 · Self-Heal & Idempotency",
      title: "ReplicaSet replaces the Pod—but blind retries risk double booking",
      description: "Kubernetes restores compute capacity with a new Pod UID, yet the seat is already taken and the row is committed. Safe retries require an application Idempotency-Key.",
      activeNodes: ["rs", "booking", "db"],
      activeEdges: ["e6"]
    }
  ]}
/>

During a planned rollout or node drain, Stage 4's `preStop` hook and graceful `SIGTERM` handler (both executing *within* `terminationGracePeriodSeconds`, not in addition to it) allow in-flight requests to finish before the socket closes. During an abrupt crash (`SIGKILL` / `OOMKilled` / power loss), only **application-level idempotency** (for example, an `Idempotency-Key` header checked against a unique constraint in `booking-db`) prevents a blind retry from creating a duplicate booking and decrementing a second seat.

## Proving a live booking across Gateway, API, Prometheus, and Loki

Before running live requests, you can verify the exact Kubernetes API schemas tying routing, endpoints, and graceful termination together—and remember that `kubectl apply --dry-run=server` validates schema admission against `kube-apiserver`, not live data-plane traffic:

```bash
# 0. Inspect the API schemas behind edge routing, endpoint readiness, and drain timing
kubectl api-resources | grep -E 'httproute|endpointslice'
kubectl explain httproute.spec.rules.backendRefs
kubectl explain endpointslice.endpoints.conditions
kubectl explain pod.spec.terminationGracePeriodSeconds
```

Now trace a real booking across Kubernetes state, HTTPS response, Prometheus, and Loki:

```bash
# 1. Verify Envoy route acceptance and ready booking endpoints
kubectl get httproute booking -n apollo-airlines-apps
kubectl get endpointslices -n apollo-airlines-apps -l kubernetes.io/service-name=booking
```

```text
NAME      HOSTNAMES                  AGE
booking   ["booking.apollo.local"]   25m

NAME            ADDRESSTYPE   PORTS   ENDPOINTS               AGE
booking-9k2m4   IPv4          8082    10.244.1.14,10.244.2.19 25m
```

The following `curl` snippet is **illustrative** for a routable Linux MetalLB host (it assumes `/tmp/apollo-ca.crt`, `TOKEN`, and `FLIGHT_ID` were already obtained during setup; macOS, Windows, and WSL2 Docker Desktop users should substitute `kubectl port-forward` on `18443:443` and follow the extraction commands in [Local Gateway and browser access](../../labs/local-access)):

```bash
# 2. Illustrative HTTPS booking against Envoy Gateway (requires CA cert, TOKEN, and FLIGHT_ID from setup)
gateway_ip=$(kubectl get svc -n envoy-gateway-system \
  -l gateway.envoyproxy.io/owning-gateway-name=apollo-gateway \
  -o jsonpath='{.items[0].status.loadBalancer.ingress[0].ip}')

curl -sS -i --cacert /tmp/apollo-ca.crt \
  --resolve "booking.apollo.local:443:${gateway_ip}" \
  -X POST https://booking.apollo.local/api/bookings \
  -H "Authorization: Bearer ${TOKEN}" \
  -H "Content-Type: application/json" \
  -H "X-Request-ID: req-capstone-001" \
  -d "{\"flightId\": \"${FLIGHT_ID}\"}"
```

```text
HTTP/2 201
content-type: application/json; charset=utf-8
x-request-id: req-capstone-001

{"id":"c9a4...","bookingReference":"AA-2026-7F3A1C","flightId":"...","status":"CONFIRMED","createdAt":"2026-10-24T12:15:02Z"}
```

```bash
# 3. Correlate in logs (extract trace_id from booking JSON logs)
kubectl logs -n apollo-airlines-apps -l app=booking --tail=20 | grep "req-capstone-001"
```

```json
{"timestamp":"2026-10-24T12:15:02Z","level":"INFO","service":"booking-service","request_id":"req-capstone-001","trace_id":"4bf92f3577b34da6a3ce929d0e0e4736","span_id":"00f067aa0ba902b7","message":"Booking created","ref":"AA-2026-7F3A1C"}
```

Notice the naming distinction between metrics and logs in `stages/stage6/code/booking/main.go`: `metricsMiddleware("booking")` emits Prometheus label **`service="booking"`** (used in `grafana/dashboard-booking.yaml`), while `logContext(..., "booking-service", ...)` emits **`"service":"booking-service"`** in JSON logs.

```promql
# 4. Verify request volume and latency in Prometheus (scope)
sum(rate(http_requests_total{service="booking",path="/api/bookings",status="201"}[5m]))
```

```logql
# 5. Pivot in Loki using the exact trace_id across all Apollo services (detail)
{namespace="apollo-airlines-apps"} | json | trace_id="4bf92f3577b34da6a3ce929d0e0e4736"
```

### The evidence ladder (weakest to strongest)

1. **API accepted:** `kubectl apply --dry-run=server` or `helm upgrade` returned no schema error.
2. **Controller converged:** Deployment `AVAILABLE == DESIRED`, StatefulSet `1/1`, `Gateway` `Programmed=True`, `HTTPRoute` `Accepted=True`.
3. **Endpoints ready:** `EndpointSlice` lists active Pod IPs passing `/healthz/ready`.
4. **Live behavioral proof:** `POST /api/bookings` returns `201 Created`, the `AA-...` row is readable from `booking-db` (and survives Pod deletion), and its `trace_id` correlates cleanly across Tempo and Loki.

## Diagnosing booking failures by HTTP status and layer

| Symptom on `POST /api/bookings` | Likely Failing Layer | First Diagnostic Command | Fix |
|---|---|---|---|
| `404 Not Found` from Envoy | `HTTPRoute/booking` host mismatch or detached `parentRef` | `kubectl describe httproute booking -n apollo-airlines-apps` | Fix `hostnames` (`booking.apollo.local`) or `parentRefs` (`apollo-gateway`) |
| `503 Service Unavailable` from Envoy | Zero ready endpoints in `booking` `EndpointSlice` (`/healthz/ready` failing) | `kubectl describe pod -l app=booking -n apollo-airlines-apps` | Inspect `/healthz/ready` dependency (`booking-db`, `identity`, `flight`) |
| `502 Bad Gateway` with `{"error":"Failed to reserve seat"}` | `booking` → `flight` `PATCH /seats` failed (`JWT_SECRET` mismatch or `flight` down) | `kubectl logs -l app=flight -n apollo-airlines-apps --tail=30` | Verify `JWT_SECRET` matches across `identity`, `flight`, and `booking` |
| `500 Internal Server Error` (`Booking insert failed`) | `booking-db-0` unreachable or PVC full/unmounted | `kubectl logs booking-db-0 -n apollo-airlines-apps` + `kubectl get pvc` | Restore `booking-db-0` health; check logs that compensating `delta: +1` seat restore ran |
| Trace splits into disconnected spans in Tempo | Missing `traceparent` header forwarding on an outbound HTTP call | Inspect `addTraceparent` / `otelgin` instrumentation in `stages/stage6/code/booking/main.go` and `traceparent` propagation across services | Inject W3C `TraceContext` propagator headers on outgoing HTTP requests |

## End-to-end Kubernetes misconceptions

- **"Packets flow through `HTTPRoute` and `EndpointSlice` objects."** They do not. Those are control-plane API resources consumed by Envoy Gateway and `kube-proxy` to program in-memory proxy tables and kernel packet-forwarding rules.
- **"Rolling back a bad Helm release undoes the broken bookings it wrote."** `helm rollback` (or Argo CD reverting a Git commit) only restores Kubernetes manifests and container images; it never rolls back committed PostgreSQL rows or deletes messages already pushed via `LPUSH notifications:queue` in Redis.
- **"`preStop` gives me extra shutdown time on top of `terminationGracePeriodSeconds`."** `preStop` runs *inside* `terminationGracePeriodSeconds`. If `preStop` sleeps for 25s and `terminationGracePeriodSeconds` is 30s, `booking` gets only 5s after `SIGTERM` before `SIGKILL`.
- **"Stage 8 security controls and Stage 9 cloud controls are already active in this local walkthrough."** Be honest about scope: Stages 1–7 are verified runnable on `kind`; Stage 8 (*Command Module*) and Stage 9 (*Lunar Orbit*) remain planned in `ROADMAP.md`.

## Check your understanding

<details>
<summary>1. During <code>POST /api/bookings</code>, <code>flight</code> succeeds in decrementing the seat (<code>delta: -1</code>), but the subsequent <code>INSERT INTO bookings</code> fails because <code>booking-db-0</code> briefly restarted. What does Apollo's <code>booking</code> service do, and why does it use <code>context.WithoutCancel</code>?</summary>

`booking` executes a compensating `PATCH /api/flights/:id/seats` with `{"delta": 1}` to release the reserved seat. It wraps the request context in `context.WithoutCancel(c.Request.Context())` so that even if the passenger's browser closes the HTTP connection in frustration, the compensating refund call still completes instead of being canceled mid-flight.
</details>

<details>
<summary>2. A <code>booking</code> Pod is killed by <code>OOMKilled</code>. A minute later, <code>kubectl get pods</code> shows <code>booking-7f8d9c-x2k4p</code> with <code>RESTARTS: 1</code> and the <strong>same</strong> Pod name and UID. Which controller acted, and what would be different if the entire worker node had been deleted?</summary>

Because the Pod object remained intact and only the container exited, the node's **kubelet** restarted the container in place (`restartCount` incremented, same Pod UID and IP). If the worker node were deleted, the **ReplicaSet controller** would create a brand-new Pod with a new name, new UID, and new IP on a surviving node.
</details>

<details>
<summary>3. Your team rolls out a buggy <code>booking:v2</code> image that writes rows with an incorrect status, then runs <code>helm rollback</code> to <code>v1</code>. Argo CD reports <code>Synced</code> and <code>Healthy</code>. Is the incident over?</summary>

**No.** Rolling back restores the `v1` Deployment spec so *new* bookings behave correctly, but it does **not** repair the corrupted rows already committed to `booking-db-0`'s PVC or retract notifications already pushed to `notifications:queue` in Redis. Data remediation must be performed separately against PostgreSQL.
</details>

<details>
<summary>4. You want to know (a) whether <code>POST /api/bookings</code> error rates spiked across all replicas, (b) which downstream service added 800ms of latency to one slow booking, and (c) the exact PostgreSQL error string for that booking. Which signal answers each question?</summary>

- **(a) Scope / aggregate rate:** **Prometheus metrics** (`http_requests_total` with `service="booking"` by `status`).
- **(b) Location / hop-by-hop latency:** **Tempo distributed trace** (parent server span in `booking` + child client spans to `identity`, `flight` and `notification`. Booking's own SQL calls are **not** instrumented, so `booking-db` time appears as unexplained time inside booking's server span. Only `identity` emits DB spans, via Python `Psycopg2Instrumentor`).
- **(c) Exact failure detail:** **Loki structured JSON logs** (`"service":"booking-service"`) filtered by the `trace_id` copied from the slow Tempo trace.
</details>

## Self-assessment rubric

Before moving to the hands-on lab, explain one `POST /api/bookings` out loud and score 1 point per row (aim for **8+ / 10**):

| Criterion | You can… |
|---|---|
| Client location | Name the client of every hop and what `localhost` means from its network namespace |
| Config vs. traffic | Separate etcd API objects and controllers from Envoy processes, kernel rules, and TCP packets |
| Acceptance | Cite exact evidence the API server accepted the manifest |
| Convergence | Name the reconciling controller and the status condition proving observed ≈ desired |
| Useful behavior | Verify a passenger-facing `201 Created` + persisted row, not merely `Pod Running` |
| Identity & state | Distinguish kubelet container restart (same UID) from ReplicaSet replacement (new UID) and StatefulSet PVC reattachment |
| Failure boundary | Explain what happens when `booking` dies after `COMMIT` but before `201` (and why idempotency matters) |
| Change & rollback | State what `helm rollback` / Argo CD restores and what committed side effects it cannot undo |
| Telemetry | Pick metrics vs. traces vs. logs for a question and join them via `trace_id` |
| Status honesty | Accurately identify Stages 1–7 as runnable and Stages 8–9 as planned |

<details>
<summary>Model answer</summary>

The passenger browser resolves `booking.apollo.local` to the edge address and sends `POST /api/bookings` over HTTPS (TLS terminated on Envoy Gateway `:443` via `apollo-edge-tls`) with a passenger JWT and `X-Request-ID`. `Gateway` and `HTTPRoute` are control-plane configuration compiled into Envoy's running listeners; a live HTTPS response proves the listener and route match. Envoy forwards to a Ready `booking` Pod IP selected from `booking`'s `EndpointSlice` (never passing through API objects). From its own Pod network namespace, `booking` calls `identity:8080` (forwarding the passenger JWT and `traceparent`), checks and reserves a seat on `flight:8081` using a 5-minute `SERVICE` JWT, writes the `CONFIRMED` row into `booking-db-0`'s PostgreSQL PVC (with a compensating seat restore if the insert fails), and asynchronously notifies `notification:8084` / `LPUSH notifications:queue` in Redis. If `booking` crashes mid-request, kubelet restarts the container (same UID) or the ReplicaSet replaces the Pod (new UID), restoring capacity—not proving whether the interrupted request committed. I verify the booking state via the API/DB and correlate Prometheus error rates (`service="booking"`), Tempo spans, and Loki JSON logs (`"service":"booking-service"`) by `trace_id`. A Helm or Argo CD rollback restores Deployment manifests, not committed database writes or queued notifications. Security enforcement (Stage 8) and live AWS/EKS operations (Stage 9) remain planned.
</details>

## Where this leads

Put this mental model to the test in the hands-on [Core Capstone](../../capstone).

## References

- [Kubernetes Documentation: Service, Load Balancing, and Networking](https://kubernetes.io/docs/concepts/services-networking/)
- [Kubernetes Documentation: Pod Lifecycle & Termination](https://kubernetes.io/docs/concepts/workloads/pods/pod-lifecycle/#pod-termination)
- [Gateway API Specification](https://gateway-api.sigs.k8s.io/)
- [W3C Trace Context Specification](https://www.w3.org/TR/trace-context/)

**Next:** Run the finished platform end-to-end in [Core Capstone](../../capstone), then test yourself cold in [Capstone Incident Drill](../../capstone-incident).

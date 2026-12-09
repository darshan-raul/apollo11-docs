---
title: "Apollo11 Core Capstone"
description: "Run the finished Stage 7 platform and follow one booking through every layer, naming which stage added each layer and what it replaced."
sidebar_label: "Core Capstone"
---

# Capstone: the whole platform, one booking

:::info[Page type · stage walkthrough]
- Repo folder: [`stages/stage7`](https://github.com/darshan-raul/Apollo11/tree/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage7) at the [pinned commit](./labs/setup#prepare-the-verified-workspace). Run commands from the repo root.
- Builds on: everything from Launchpad to Stage 7. Security and cloud are still *planned* (Stages 8–9).
- Read first: [A passenger's booking](./learn/capstone/a-booking-through-kubernetes), the chapter version of this page.
:::

## Where we are

- Seven stages each added one layer, and each layer exists because the one before it ran out of road.
- This page adds nothing new. It runs the finished platform once and follows **one booking** through it. At every hop you'll see:
  - which object handles the hop,
  - which stage introduced it,
  - and what it replaced.

## Bring up the finished platform

```bash
kind get clusters | grep -qx apollo11 || kind create cluster --config stages/ignition/kind-config.yaml
kubectl config use-context kind-apollo11
bash stages/stage7/scripts/apply.sh --mode helm --env dev
bash stages/stage7/scripts/verify.sh --mode helm --env dev
```

- **What happens:** Helm (Stage 5) installs the chart with the dev values: one replica per app, HPA from 1 to 3, no PDBs. The observability stack (Stage 6) and the scaling pieces (Stage 7) come with it.
- **Why Helm, not raw YAML and a script like Stage 1:** the same chart serves dev, staging and prod, with only the values changing, and every install is a numbered release you can roll back.

## Follow one booking

The [trace verifier](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/stages/stage7/scripts/trace-test.sh)
creates the booking we follow here. It needs Bash 4+ (`mapfile`), Python 3 and
OpenSSL in addition to the course toolchain. On macOS, use an installed Bash
4+ on your PATH; the system Bash 3.2 cannot run this verifier. Copy [`learner-work/EVIDENCE_TEMPLATE.md`](https://github.com/darshan-raul/Apollo11/blob/18c887e6c2dde6f86cccc521686c636d0e3c3f34/learner-work/EVIDENCE_TEMPLATE.md) to record your 5-rung verification evidence (`Status -> Events -> Detail -> Logs -> Behavior`) alongside `learner-work/capstone-trace.log`.

```bash
mkdir -p learner-work
set -o pipefail
bash stages/stage7/scripts/trace-test.sh | tee learner-work/capstone-trace.log
TRACE_ID=$(sed -n 's/^trace_id=\([0-9a-f]*\) services=.*/\1/p' learner-work/capstone-trace.log)
test -n "$TRACE_ID" && printf 'Booking trace: %s\n' "$TRACE_ID"
```

Require the final booking/cancellation and log/trace-correlation success lines.
The script selects a seeded flight, creates a booking with that trace ID,
checks the seat decrement and the four-service trace, then cancels the booking
and verifies the restored seat. Its exit trap also attempts cancellation on
failure. Do not create a second manual booking to explain this trace.

In two additional terminals, leave these forwards running (one per terminal):

```bash
kubectl -n apollo-observability port-forward svc/tempo 13200:3100
```

```bash
kubectl -n apollo-observability port-forward svc/loki 13100:3100
```

Back in the terminal holding `TRACE_ID`, inspect that same booking:

```bash
curl -fsS "http://localhost:13200/api/traces/$TRACE_ID" | \
  jq '[.batches[].resource.attributes[] | select(.key == "service.name").value.stringValue] | unique'
curl -fsSG http://localhost:13100/loki/api/v1/query_range \
  --data-urlencode "query={service=~\".+\"} | json | trace_id=\"$TRACE_ID\"" | \
  jq -e '.data.result | length > 0'
```

Expect booking, identity, flight and notification in Tempo, and `true` for Loki (Stage 6–7 JSON logs emit both `trace_id` and `request_id` (`X-Request-ID`), so you can filter Loki by either field).
The client runs inside the cluster: this proves the application/telemetry path,
while edge access is checked separately through
[Local Gateway and browser access](./labs/local-access). Search caching and its
HPA are related passenger workflows, outside this booking trace.

| # | Hop | Handled by | Added in | Replaced | See it |
|---|---|---|---|---|---|
| 1 | Laptop → cluster | MetalLB address on the **Gateway** | Stage 2 | `ClusterIP` Services + `kubectl port-forward` (Stage 1) and `NodePort` / Traefik Ingress (earlier in Stage 2) | `kubectl get gateway apollo-gateway -n apollo-airlines-apps` |
| 2 | Host header → service | **HTTPRoute** `booking` | Stage 2 | Ingress rules (earlier in Stage 2) | `kubectl get httproute -n apollo-airlines-apps` |
| 3 | Route → a healthy Pod | **Service** + EndpointSlice, *Ready* Pods only | Stage 1; readiness sharpened in Stage 4 | Docker DNS (Launchpad) | `kubectl get endpointslice -n apollo-airlines-apps -l kubernetes.io/service-name=booking` |
| 4 | Booking checks the token and reads the flight | Cluster DNS names `identity`, `flight` | Stage 1; cross-namespace in Stage 2 | Compose service names | trace: `booking → identity`, `booking → flight` |
| 5 | Related search workflow (outside this trace) | **Redis cache-aside** in `search` | Stage 7 | `search` → `flight` → Postgres on every search | `X-Cache: HIT` on the search response; `cache_hits_total` |
| 6 | Booking row written and kept | **StatefulSet** `booking-db` + **PVC** | Stage 3 | `emptyDir` (Stage 1), lost on Pod replacement | `kubectl get sts,pvc -n apollo-airlines-apps` |
| 7 | Confirmation sent | `notification`, called after the write | Stage 1 | — | trace: the notification span comes after the DB write |
| 8 | Search capacity (outside this trace) | **HPA** on search CPU, using Stage 4's requests | Stage 7 | Fixed `replicas:` | `kubectl get hpa -n apollo-airlines-apps` |
| 9 | Proof it all happened | Aggregate Prometheus metrics; Loki logs and Tempo spans sharing this trace ID | Stage 6 | `kubectl logs` on one Pod at a time | Grafana → Explore, search the `trace_id` |

- **Each layer leans on the one below:**
  - The Gateway (hop 1) can only route to Pods that the Service (hop 3) lists.
  - The Service only lists Pods that pass readiness (Stage 4).
  - The HPA (hop 8) can only scale on CPU *percent* because Stage 4 set CPU *requests*.
  - You only know any of it happened because of Stage 6.
- **Which calls make the passenger wait:** identity and flight are called before the response is built, so they add to the wait. Notification is called after the row is written and doesn't delay the response. In the trace, its span starts after the database work, off the critical path.

## What reacts when something breaks

| If this happens | What reacts | Added in | What the passenger sees |
|---|---|---|---|
| A booking Pod is deleted | The ReplicaSet creates a new one | Stage 1 | Nothing, if another replica is serving |
| The `booking-db` Pod is replaced | The StatefulSet recreates `booking-db-0`, which re-attaches the same PVC | Stage 3 | A short wait. The data is kept |
| Booking can't reach its database | Readiness fails, and the Pod leaves the endpoints without a restart | Stage 4 | `503` instead of a hung request |
| Booking hangs | Liveness fails, and the kubelet restarts the container | Stage 4 | A brief error, then recovery |
| A bad image is released | The rollout stalls and old Pods keep serving; then `helm rollback` to the last good revision | Stages 1 and 5 | Nothing |
| A node is drained | The PDB limits how many Pods leave at once (prod values; off in dev) | Stage 4 | Nothing, with 2+ replicas |
| Search load grows | The search HPA can add replicas within its configured limits; booking replicas remain fixed | Stage 7 | Latency depends on cache hits, downstream capacity and available nodes |
| The error rate climbs | The SLO error budget burns on the dashboard | Stage 6 | Someone notices before passengers complain |

## Where the data lives, and what would still lose it

```bash
kubectl get pvc -n apollo-airlines-apps
kubectl get pv -o custom-columns=NAME:.metadata.name,CLAIM:.spec.claimRef.name,RECLAIM:.spec.persistentVolumeReclaimPolicy
```

- **What it shows:** each database has a claim, bound to a local-path volume on **one node**, with reclaim policy `Delete`.
- **What this protects against:** Pod replacement (Stage 3).
- **What it does not protect against:**
  - deleting the PVC (reclaim `Delete` removes the data),
  - losing the node (the volume is on that node's disk),
  - a bad migration or `DROP TABLE` (nothing to go back to).
- **What fixes those:** backups you have actually restored, plus replicated or network storage. That is [Stage 9](./stage-9) and the [EKS path](./eks).

## Production-shaped, not production-ready

```bash
kubectl explain deployment.spec.template.spec.securityContext
kubectl get pods -n apollo-airlines-apps -o custom-columns=NAME:.metadata.name,QOS:.status.qosClass
kubectl get pdb -A
kubectl get networkpolicy -A
kubectl get deploy booking -n apollo-airlines-apps -o yaml | grep -E 'runAsNonRoot|readOnlyRootFilesystem|seccompProfile' || echo "no container hardening"
```

| Control | Today | Evidence | Comes in |
|---|---|---|---|
| Requests = limits (`Guaranteed` QoS) on the ten workloads | ✅ present | `qosClass` column | Stage 4 |
| PodDisruptionBudgets | Prod values only, none in dev | `get pdb -A` | Stage 4 |
| No API token in app Pods | ✅ present | `automountServiceAccountToken: false` | Stage 1 |
| Pod-spec `securityContext` hardening (`runAsNonRoot`, `readOnlyRootFilesystem`, `seccompProfile`, `drop: [ALL]`) | ❌ absent (images run non-root UID `10001`/`101`, but Pod-spec enforcement is absent) | no fields on `booking` | [Stage 8](./stage-8) (planned) |
| NetworkPolicy | ❌ absent | `No resources found` | Stage 8 (planned) |
| Secrets from a secret manager | ❌ plain Kubernetes Secrets | chart Secret template | Stage 8 (planned) |
| Admission policy | ❌ absent | — | Stage 8 (planned) |
| Automated off-cluster backup and verified restore | ❌ absent (Stage 3 `pg-backup` `CronJob` not in Stage 7 chart) | — | [Stage 9](./stage-9) (planned) |

- **Practise the missing controls now:** each ❌ row has a standalone throwaway-cluster lab that teaches the mechanism without claiming it for Apollo: [RBAC and PSA](./operate/rbac-and-psa), [NetworkPolicy with Calico](./operate/network-policy-calico), [Vault/ESO/Reloader](./operate/secrets-vault-eso), [Kyverno/Cosign](./operate/kyverno-and-cosign), [Velero](./operate/velero-backup-restore). They do not change the "Today" column, which describes Apollo.
- **Why this matters:** a control from one stage only exists later if the later stage carries it forward—for example, Stage 4's `LimitRange`/`ResourceQuota` and Stage 3's `pg-backup` `CronJob` are not in the Stage 7 chart, while Stage 4's `PriorityClass`es and `search` scheduling policy are. A plan is not a control.

## The journey, end to end

| Concern | Launchpad | Ignition | Stage 1 | Stage 2 | Stage 3 | Stage 4 | Stage 5 | Stage 6 | Stage 7 |
|---|---|---|---|---|---|---|---|---|---|
| Runs on | One Docker host | kind, 3 nodes | same | same | same | same | same | same | same |
| Deploy unit | Compose service | Bare Pod | **Deployment** | Deployment | **+ StatefulSet** | + probes, resources | **Helm release** | + observability stack | **+ HPA** |
| Entry point | `ports:` | port-forward | **`ClusterIP` + port-forward** | **NodePort → Ingress → Gateway API, TLS** | Gateway | Gateway | Gateway | Gateway | Gateway |
| Data | Named volume | — | `emptyDir` | `emptyDir` | **PVC per replica** | PVC | PVC | PVC | PVC **+ Redis cache** |
| Health checks | Compose healthcheck | — | basic probes | basic probes | basic probes | **startup / live / ready** | same | same | same |
| How it's shipped | `compose up` | `kubectl apply` | script + YAML | script + YAML | script + YAML | script + YAML | **Helm / Kustomize / Argo CD** | same | same |
| How we know it works | `docker logs` | `kubectl get` | `kubectl logs` | same | same | same | same | **metrics, logs, traces, SLO** | **+ load tests** |
| Capacity | fixed | fixed | fixed replicas | fixed | fixed | **requests / limits** | per-env values | measured | **HPA, VPA advice** |

## Practise it blind

This page follows a booking that works. To prove you can diagnose one that doesn't, use the blind incident in [Operate the Collector, Loki and Tempo](./operate/otel-loki-tempo.md#break-and-fix). It uses `stages/stage6/scripts/fault-drill.sh`, which exists only in the Stage 6 snapshot, so run it on a Stage 6 install. It finishes with an evidence write-up in `learner-work/EVIDENCE_TEMPLATE.md`.

## Clean up

Stop both port-forwards with `Ctrl+C` in their terminals, then tear down Stage 7:

```bash
bash stages/stage7/scripts/teardown.sh --mode helm --env dev --purge
kubectl get namespace apollo-airlines-apps apollo-airlines-ui apollo-observability   # all NotFound
```

## You should now be able to explain

- For each hop of a booking, which object handles it and which stage introduced it.
- Why later layers depend on earlier ones (HPA on requests, Gateway on endpoints, endpoints on readiness).
- Which controller reacts to each kind of failure, and what the passenger sees.
- What the PVCs protect against, and the three things that would still lose the data.
- Why this platform is production-*shaped* but not production-ready, using at least four rows of the controls table.

**Next:** prove you can diagnose live faults cold in [Capstone Incident Drill](./capstone-incident), then explore [Stage 8: Command Module](./missions/command-module) (planned) for security and [Stage 9](./missions/lunar-orbit) (planned) for cloud deployment.

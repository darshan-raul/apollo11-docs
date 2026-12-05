---
title: "The Apollo11 Kubernetes Command Reference"
description: "A practical, task-oriented command cheat sheet for kubectl, kind, helm, and docker compose grounded in Apollo Airlines workflows."
sidebar_label: "Command Reference"
---

# The Apollo11 Kubernetes Command Reference

Commands grouped by task across all stages. Namespaces: `apollo-airlines` (Stage 1), `apollo-airlines-apps` / `apollo-airlines-ui` (Stage 2+), `apollo-observability` (Stage 6+), `argocd` (Stage 5/7 GitOps).

---

## 🏗️ 1. Cluster, Nodes & Container Runtime (`kind`, `kubectl`, `crictl`)

### Managing Local Clusters
```bash
# Create the 3-node Apollo11 cluster with port mappings
kind create cluster --config stages/ignition/kind-config.yaml

# List running kind clusters
kind get clusters

# Load a locally built Docker image into kind worker nodes
kind load docker-image apollo11/booking:latest --name apollo11

# Delete the kind cluster completely
kind delete cluster --name apollo11
```

### Contexts & Multiple Clusters
See [Contexts and a second cluster](./flight-deck/contexts-and-clusters).
```bash
# Which cluster will the next command hit?
kubectl config current-context
# List every context (cluster + user + namespace) in your kubeconfig
kubectl config get-contexts
# Switch the current context (affects every terminal and tool)
kubectl config use-context kind-apollo11
# Run one command against another cluster without switching
kubectl --context kind-apollo11-sandbox get nodes
# Remember a default namespace on the current context
kubectl config set-context --current --namespace=apollo-airlines
# Show only the current context's cluster, user and namespace
kubectl config view --minify
```

### Terminal & Graphical UIs
See the [k9s](./flight-deck/k9s) and [Headlamp](./flight-deck/headlamp) tutorials.
```bash
# k9s, read-only, on a given context and namespace
k9s --context kind-apollo11 -n apollo-airlines --readonly
# Inside k9s:  :pods  :deploy  :svc  :ctx   / filter   d describe   y YAML   l logs   Shift-J owner   ? help
```

### Node Inspection & Taints
```bash
# View all nodes with roles, status, and IP addresses
kubectl get nodes -o wide

# View node labels
kubectl get nodes --show-labels

# Taint a worker node (repel non-tolerating pods)
kubectl taint node apollo11-worker workload=search:NoSchedule

# Remove a taint from a node (note the trailing minus '-')
kubectl taint node apollo11-worker workload=search:NoSchedule-

# Safely drain a node for maintenance (evicts pods respecting PDBs)
kubectl drain apollo11-worker --ignore-daemonsets --delete-emptydir-data

# Mark a node schedulable again after maintenance
kubectl uncordon apollo11-worker
```

---

## 🔎 2. Inspecting Workloads & Resources

```bash
# Get all resources in the apps namespace
kubectl get all -n apollo-airlines-apps

# Filter resources by label selector
kubectl get pods -n apollo-airlines-apps -l app=booking

# Print custom columns (e.g. Pod Name, Node, and QoS Class)
kubectl get pods -n apollo-airlines-apps -o custom-columns=\
'NAME:.metadata.name,NODE:.spec.nodeName,QOS:.status.qosClass'

# Extract a specific field using JSONPath (e.g. all container images)
kubectl get pods -n apollo-airlines-apps \
  -o jsonpath='{range .items[*]}{.metadata.name}{": "}{.spec.containers[*].image}{"\n"}{end}'

# Watch pod status transitions in real time
kubectl get pods -n apollo-airlines-apps -w

# Describe full resource specifications, status conditions, and events
kubectl describe deployment booking -n apollo-airlines-apps
kubectl describe pod <pod-name> -n apollo-airlines-apps
```

---

## 🔄 3. Deploying, Updating & Rollbacks

```bash
# Apply a declarative manifest or directory
kubectl apply -f stages/stage1/k8s/apps/booking/booking-dep.yaml
kubectl apply -k stages/stage5/overlays/dev/

# Preview changes without applying (dry run)
kubectl apply --dry-run=client -f stages/stage1/k8s/apps/booking/booking-dep.yaml

# Update a container image imperatively
kubectl set image deployment/booking booking=apollo11/booking:v1.1.0 -n apollo-airlines-apps

# Monitor rollout progression until completion
kubectl rollout status deployment/booking -n apollo-airlines-apps

# View deployment revision history
kubectl rollout history deployment/booking -n apollo-airlines-apps

# Undo a failed rollout (rollback to previous stable revision)
kubectl rollout undo deployment/booking -n apollo-airlines-apps

# Request a rolling restart (availability depends on replicas, readiness, and strategy)
kubectl rollout restart deployment/booking -n apollo-airlines-apps

# Scale replicas imperatively
kubectl scale deployment/booking --replicas=4 -n apollo-airlines-apps
```

---

## 🩺 4. Debugging, Logs & Execution

```bash
# View recent stdout/stderr logs of a Pod
kubectl logs <pod-name> -n apollo-airlines-apps

# Stream logs in real time
kubectl logs -f <pod-name> -n apollo-airlines-apps

# View logs from a previously crashed container (vital for CrashLoopBackOff!)
kubectl logs <pod-name> -n apollo-airlines-apps --previous

# Stream combined logs for all pods matching a label
kubectl logs -n apollo-airlines-apps -l app=booking --tail=50 -f

# Execute an interactive shell inside a running container
kubectl exec -it <pod-name> -n apollo-airlines-apps -- /bin/sh

# Run a single command inside a container without an interactive TTY
kubectl exec -n apollo-airlines-apps identity-db-0 -- \
  psql -U postgres -d identity -c "SELECT count(*) FROM users;"

# Forward a local port directly to a private cluster Pod
kubectl port-forward pod/booking-xxx 18082:8082 -n apollo-airlines-apps

# Forward a local port to a Service or Gateway
kubectl port-forward svc/grafana 3000:3000 -n apollo-observability
```

---

## 🌐 5. Networking & Gateway API

```bash
# List all Services with their ClusterIPs and NodePorts
kubectl get svc -A

# Inspect auto-generated endpoints tracking healthy Pods
kubectl get endpoints -n apollo-airlines-apps
kubectl get endpointslices -n apollo-airlines-apps

# Inspect Gateway API infrastructure & Envoy Gateway
kubectl get gatewayclass,envoyproxy -A
kubectl get gateway,httproute,referencegrants -A
kubectl get pods -n envoy-gateway-system

# Check conditions on Envoy Gateway (verify Programmed=True)
kubectl describe gateway apollo-gateway -n apollo-airlines-apps

# Retrieve the external LoadBalancer IP assigned by MetalLB
kubectl get gateway apollo-gateway -n apollo-airlines-apps \
  -o jsonpath='{.status.addresses[0].value}'

# Inspect MetalLB pools, advertisements & speaker/controller pods
kubectl get ipaddresspool,l2advertisement -n metallb-system
kubectl get pods -n metallb-system

# Inspect CoreDNS & kube-proxy in kube-system
kubectl get pods,cm -n kube-system -l k8s-app=kube-dns
kubectl get pods -n kube-system -l k8s-app=kube-proxy

# Inspect TLS certificate SANs & expiry from a Secret
kubectl get secret apollo-edge-tls -n apollo-airlines-apps -o jsonpath='{.data.tls\.crt}' | base64 -d | openssl x509 -noout -subject -dates -ext subjectAltName
```

---

## 💾 6. StatefulSets, Storage & PostgreSQL

```bash
# List StatefulSets and their replicas
kubectl get statefulsets -n apollo-airlines-apps

# List PersistentVolumeClaims (PVCs) and binding status
kubectl get pvc -n apollo-airlines-apps

# List physical PersistentVolumes (PVs) and reclaim policies
kubectl get pv

# View available StorageClasses and provisioners
kubectl get storageclass

# Interactive psql & common inspection meta-commands (\l, \dt, \d <table>)
kubectl exec -it -n apollo-airlines-apps identity-db-0 -- psql -U postgres -d identity
kubectl exec -n apollo-airlines-apps booking-db-0 -- psql -U postgres -d booking -c '\dt'
kubectl exec -n apollo-airlines-apps booking-db-0 -- psql -U postgres -d booking -c 'SELECT pid, usename, datname, state FROM pg_stat_activity;'

# Logical backup and restore rehearsal (plain SQL / custom format)
kubectl exec -n apollo-airlines-apps identity-db-0 -- pg_dump -U postgres identity > /tmp/identity.sql
kubectl exec -i -n apollo-airlines-apps identity-db-0 -- psql -U postgres -d identity_restore_test < /tmp/identity.sql
```

---

## 📦 7. Delivery: Helm, Kustomize & Argo CD

### Helm Release Management
```bash
# Check syntax and validate a chart
helm lint stages/stage5/helm/apollo11

# Render templates locally to inspect generated YAML
helm template apollo11 stages/stage5/helm/apollo11 \
  -f stages/stage5/helm/apollo11/values-dev.yaml

# Install or upgrade a chart atomically with environment overrides
helm upgrade --install apollo11 stages/stage5/helm/apollo11 \
  -f stages/stage5/helm/apollo11/values-dev.yaml \
  -n apollo-airlines-apps --wait --timeout 10m

# Inspect deployed values, live rendered manifest, and revision history
helm get values apollo11 -n apollo-airlines-apps
helm get manifest apollo11 -n apollo-airlines-apps
helm history apollo11 -n apollo-airlines-apps

# Run chart smoke tests & roll back if needed
helm test apollo11 -n apollo-airlines-apps --logs
helm rollback apollo11 1 -n apollo-airlines-apps

# Uninstall a release cleanly
helm uninstall apollo11 -n apollo-airlines-apps --wait
```

### Kustomize Overlays
```bash
# Render an overlay locally and preview cluster diff
kubectl kustomize stages/stage5/overlays/dev/
kubectl diff -k stages/stage5/overlays/dev/

# Apply or delete an overlay (requires pre-installed Gateway/MetalLB CRDs)
kubectl apply -k stages/stage5/overlays/dev/
kubectl delete -k stages/stage5/overlays/dev/
```

### Argo CD (GitOps)
```bash
# Port-forward Argo CD UI (https://localhost:8080) & fetch initial admin password
kubectl port-forward svc/argocd-server -n argocd 8080:443 &
ARGOCD_PW=$(kubectl -n argocd get secret argocd-initial-admin-secret -o jsonpath='{.data.password}' | base64 -d)

# Authenticate the argocd CLI over port-forward
argocd login localhost:8080 --username admin --password "$ARGOCD_PW" --insecure --grpc-web

# Inspect Applications, diff Git vs. cluster, and sync manually (e.g., prod)
kubectl get application,appproject -n argocd
argocd app list
argocd app get apollo11-prod
argocd app diff apollo11-prod
argocd app sync apollo11-prod
argocd app wait apollo11-prod --health --sync

# View sync history, roll back, or delete an Application
argocd app history apollo11-prod
argocd app rollback apollo11-prod 1
argocd app delete apollo11-dev
```

---

## 🔭 8. Observability: Prometheus, Alertmanager, Grafana, Loki, Tempo & Blackbox

```bash
# Port-forward the observability stack (Namespace: apollo-observability)
kubectl port-forward -n apollo-observability svc/prometheus 19090:9090 &
kubectl port-forward -n apollo-observability svc/alertmanager 19093:9093 &
kubectl port-forward -n apollo-observability svc/alert-receiver 18090:8080 &
kubectl port-forward -n apollo-observability svc/grafana 13000:3000 &     # admin / apollo-admin
kubectl port-forward -n apollo-observability svc/loki 13100:3100 &
kubectl port-forward -n apollo-observability svc/tempo 13200:3100 &
kubectl port-forward -n apollo-observability svc/blackbox 19115:9115 &

# Inspect Operator CRDs (must live in apollo-observability with part-of=apollo-airlines)
kubectl get prometheus,servicemonitor,prometheusrule,probe -n apollo-observability

# Prometheus HTTP API (instant query, targets, rules, Alertmanager discovery)
curl -sG localhost:19090/api/v1/query --data-urlencode 'query=sum by (service) (rate(http_requests_total[2m]))' | jq '.data.result'
curl -s localhost:19090/api/v1/targets | jq '.data.activeTargets[] | {job: .labels.job, health, lastError}'
curl -s localhost:19090/api/v1/alertmanagers | jq '.data.activeAlertmanagers'

# Validate and unit-test Prometheus rules offline with promtool
promtool check rules /tmp/rules.yaml
promtool test rules test/stage6_slo_rules_test.yaml

# Alertmanager API & webhook receiver inspection
curl -s localhost:19093/api/v2/status | jq '.cluster.status'
curl -s localhost:19093/api/v2/alerts | jq '.[] | {name: .labels.alertname, state: .status.state}'
curl -s localhost:19093/api/v2/silences | jq '.[] | {id, state: .status.state, matchers}'
curl -s localhost:18090/ | jq '.[0]'

# Loki HTTP API (stream label is service="booking", JSON log field is "message")
curl -sG localhost:13100/loki/api/v1/label/service/values | jq '.data'
curl -sG localhost:13100/loki/api/v1/query_range \
  --data-urlencode 'query={namespace="apollo-airlines-apps", service="booking"} | json | level="ERROR"' \
  --data-urlencode 'limit=10' | jq '.data.result[].values[]'

# Tempo trace search & retrieval + OTel Collector health check
curl -sG localhost:13200/api/search --data-urlencode 'q={ resource.service.name="booking" }' | jq '.traces[:3]'
curl -s localhost:13200/api/traces/<trace_id> | jq '.batches | length'
kubectl logs -n apollo-observability ds/alloy --tail=40
kubectl logs -n apollo-observability ds/otel-collector --tail=40

# Direct Blackbox Exporter probe test (with debug trace)
curl -s "localhost:19115/probe?target=http://frontend.apollo-airlines-ui.svc:3000/healthz&module=http_2xx&debug=true"
```

---

## 📈 9. Metrics, Autoscaling, Redis & Load Testing (`k6`, `redis-cli`)

```bash
# Check Metrics Server APIService & logs (Stage 7+)
kubectl get apiservice v1beta1.metrics.k8s.io
kubectl logs -n kube-system deploy/metrics-server --tail=30

# Check CPU and memory consumption across worker nodes and Pods
kubectl top nodes
kubectl top pods -n apollo-airlines-apps

# Inspect Horizontal Pod Autoscaler (HPA) & conditions
kubectl get hpa -A
kubectl describe hpa search-hpa -n apollo-airlines-apps
kubectl get hpa search-hpa -n apollo-airlines-apps -o yaml | grep -A 20 status:

# Inspect Vertical Pod Autoscaler (VPA) components & recommendations
kubectl get deploy,pods -n kube-system | grep vpa
kubectl get vpa -A -o yaml

# Query the raw Metrics API endpoint
kubectl get --raw /apis/metrics.k8s.io/v1beta1/namespaces/apollo-airlines-apps/pods

# Redis operational inspection (avoid FLUSHALL/FLUSHDB: shares notifications:queue!)
kubectl exec -n apollo-airlines-apps redis-0 -- redis-cli PING
kubectl exec -n apollo-airlines-apps redis-0 -- redis-cli INFO stats | grep -E 'keyspace_hits|keyspace_misses|evicted_keys'
kubectl exec -n apollo-airlines-apps redis-0 -- redis-cli INFO memory | grep -E 'used_memory_human|maxmemory_human'
kubectl exec -n apollo-airlines-apps redis-0 -- redis-cli SCAN 0 MATCH 'search:*' COUNT 50
kubectl exec -n apollo-airlines-apps redis-0 -- redis-cli LLEN notifications:queue

# k6 load testing (Linux MetalLB vs. Docker Desktop port-forward without 127.0.0.1 IP SAN)
k6 run --summary-export=/tmp/k6-baseline.json stages/stage7/k6/search.js
BASE_URL=https://127.0.0.1:18443 HOST_HEADER=search.apollo.local k6 run --insecure-skip-tls-verify stages/stage7/k6/capacity.js
```

---

## 🛡️ 10. Security, Optional Labs & Planned Cloud Reference

```bash
# RBAC & Pod inspection (live on any stage)
kubectl auth can-i --list -n apollo-airlines-apps --as=system:serviceaccount:apollo-airlines-apps:booking
kubectl get role,rolebinding,clusterrole,clusterrolebinding -A
kubectl debug -it <pod-name> -n apollo-airlines-apps --image=busybox:1.37.0 --target=<container> --profile=restricted -- sh

# Trivy local container image CVE scan (mirrors CI gate) & illustrative Cosign check
trivy image --severity HIGH,CRITICAL --ignore-unfixed --exit-code 1 apollo11/booking:latest
# cosign verify --certificate-identity-regexp=... --certificate-oidc-issuer=https://token.actions.githubusercontent.com ghcr.io/darshan-raul/apollo11/stage5/booking@sha256:...

# Apollo companion CLI (available on Apollo11 main / commit 6cf135f+; optional)
# apollo doctor && apollo status && apollo cluster up && apollo stage up 5

# Stage 10 Optional Lab: CloudNativePG (namespace: apollo-data-lab)
kubectl get cluster,pods -n apollo-data-lab
kubectl describe cluster booking-lab -n apollo-data-lab
kubectl exec -n apollo-data-lab booking-lab-1 -c postgres -- psql -U postgres -c 'SELECT client_addr, state, sync_state FROM pg_stat_replication;'
# If kubectl-cnpg plugin is installed: kubectl cnpg status booking-lab -n apollo-data-lab

# Stage 10 Optional Lab: Falco (namespace: falco)
kubectl -n falco logs -l app.kubernetes.io/name=falco -c falco --tail=50
kubectl -n falco exec ds/falco -c falco -- falco --validate /etc/falco/rules.d/apollo.yaml
kubectl -n falco port-forward ds/falco 8765:8765 & curl -s localhost:8765/metrics | grep falco_

# Stage 9 / EKS Reference (planned / prototype — illustrative)
# velero backup get && velero backup describe <backup> --details
# kubectl get clusterissuer,certificate,certificaterequest -A
# terraform -chdir=stages/eks/terraform init -backend=false && terraform -chdir=stages/eks/terraform validate
# aws ec2 describe-nat-gateways --filter Name=state,Values=available
# aws elbv2 describe-load-balancers && aws ec2 describe-volumes --filters Name=status,Values=available
```

---

## 🐳 11. Docker & Docker Compose (Launchpad)

```bash
# Build and launch Apollo Airlines in background
docker compose up --build -d

# Inspect running container status and health
docker compose ps

# Follow container logs
docker compose logs -f booking

# Inspect the bridge network and container IPs
docker network inspect launchpad_apollo-airlines

# Stop containers without removing persistent named volumes
docker compose down

# Stop containers and DESTROY all persistent volumes
docker compose down -v
```

---

## 🔬 12. Node Runtime (`crictl`) & Stage One-Liners

```bash
# Container runtime view inside a kind node (crictl talks to containerd.sock)
docker exec apollo11-worker crictl pods
docker exec apollo11-worker crictl ps -a --name <container>
docker exec apollo11-worker crictl images | grep apollo11
docker exec apollo11-worker crictl logs <container-id>
docker exec apollo11-worker crictl inspect <container-id> | jq '.status.exitCode'

# Which component produced these events? (From column)
kubectl describe pod <pod> | sed -n '/^Events:/,$p'

# EndpointSlice readiness per address
kubectl get endpointslice -n <ns> -l kubernetes.io/service-name=<svc> \
  -o jsonpath='{range .items[*].endpoints[*]}{.addresses[0]} ready={.conditions.ready}{"\n"}{end}'

# Voluntary eviction through the Eviction API (respects PDBs)
kubectl create --raw "/api/v1/namespaces/<ns>/pods/<pod>/eviction" -f - <<JSON
{"apiVersion":"policy/v1","kind":"Eviction","metadata":{"name":"<pod>","namespace":"<ns>"}}
JSON

# Redis cache inspection
kubectl exec -n apollo-airlines-apps redis-0 -- redis-cli keys 'search:*'
kubectl exec -n apollo-airlines-apps redis-0 -- redis-cli ttl "search:BOM:SIN:$(date -u +%F)"

# Helm: fail loudly and roll back automatically
helm upgrade <rel> <chart> -f values.yaml --atomic --timeout 60s

# Render without touching the cluster
helm template <rel> <chart> -f values.yaml | grep -E 'replicas|image:'
kubectl kustomize <overlay-dir>

# Cordon / uncordon to test volume-node pinning
kubectl cordon <node>; kubectl uncordon <node>

# Gateway API conditions
kubectl get httproute <name> -n <ns> -o jsonpath='{range .status.parents[0].conditions[*]}{.type}={.status}({.reason}) {end}{"\n"}'
```

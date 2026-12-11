---
title: "Operate MetalLB, CoreDNS and Services"
description: "Diagnose an assigned-but-unreachable MetalLB IP, pool exhaustion and a Gateway without an address, survive a CoreDNS outage, edit the Corefile safely, and watch kube-proxy react to empty Services in Apollo11 Stage 2."
---

# Operate MetalLB, CoreDNS and Services

*Stage 2 · Guidance · operating tasks*

This page covers the layers under the edge proxy: the external IP (MetalLB), name resolution (CoreDNS) and Service forwarding (kube-proxy). The objects come from `Apollo11/stages/stage2`. Run commands from the `Apollo11` repo root with context `kind-apollo11` on **Substage 5** (`bash stages/stage2/scripts/apply.sh --substage 5`), unless a task says otherwise.

:::caution[Unverified]
These tasks were checked against the Stage 2 manifests, `apply.sh`, `stages/ignition/kind-config.yaml` and upstream MetalLB v0.14.5 documentation. They have not been recorded on a live cluster. Event and log wording may differ; the condition types, event reasons and status codes are the parts to rely on.
:::

**You will be able to:**
- Tell "MetalLB assigned no IP" from "MetalLB assigned an IP but nobody announces it", and fix both.
- Request a specific MetalLB IP and recognise pool exhaustion.
- Explain why a Gateway shows `Programmed=False` while its Service waits for an address.
- Tell an NXDOMAIN (wrong name) from a DNS timeout (CoreDNS down), and edit the Corefile with a clean rollback.
- Predict whether a Service with no endpoints gives "connection refused" or a timeout.

## Before you start

```bash
GW=$(kubectl get gateway apollo-gateway -n apollo-airlines-apps -o jsonpath='{.status.addresses[0].value}'); echo "$GW"   # typically 172.18.0.50
ENVOY_SVC=$(kubectl -n envoy-gateway-system get svc \
  -l gateway.envoyproxy.io/owning-gateway-name=apollo-gateway -o jsonpath='{.items[0].metadata.name}'); echo "$ENVOY_SVC"
```

- **Docker Desktop (macOS/Windows):** `$GW` is not routable from your host. Run every `curl … $GW` from a node instead: `docker exec apollo11-control-plane curl …`.

### Test from the right place

Where you run a test decides what it proves:

| Need | Tool | Command |
|---|---|---|
| Quick HTTP/DNS from the UI namespace | `curl-client` (Substage 1) | `kubectl exec -n apollo-airlines-ui curl-client -- curl -s http://identity.apollo-airlines-apps:8080/healthz` |
| Full network toolbox in any namespace | `nicolaka/netshoot` | `kubectl run netshoot --rm -it -n apollo-airlines-ui --image=nicolaka/netshoot:v0.13 --restart=Never -- bash` |
| Test inside an app Pod's network namespace | ephemeral container | `kubectl debug -it deploy/booking -n apollo-airlines-apps --image=nicolaka/netshoot:v0.13 --target=booking -- bash` |
| Test from a node (host/Docker Desktop) | `docker exec` | `docker exec apollo11-control-plane curl -s -H "Host: identity.apollo.local" http://$GW/healthz` |

Inside `netshoot`, useful checks include `dig +search +short booking.apollo-airlines-apps`, `nc -zv booking.apollo-airlines-apps 8082`, `curl -sv http://booking.apollo-airlines-apps:8082/readyz`, and `tcpdump -ni eth0 port 53 -c 20`. Note that `curl-client` runs `sleep 3600` under `restartPolicy: Always`, so `RESTARTS` climbing hourly is expected; ephemeral `kubectl debug` containers disappear only when the Pod is replaced (`kubectl rollout restart`).

<DiagnosticTree
  title="Under-the-Edge Failure Triage: MetalLB, CoreDNS, and kube-proxy"
  subtitle="Distinguish IP allocation from L2 ARP, NXDOMAIN from CoreDNS timeouts, and kube-proxy REJECT from network drops."
  branches={[
    {
      id: "arp-fail",
      symptom: "Assigned IP times out",
      badge: "Missing L2Advertisement",
      tone: "danger",
      owner: "MetalLB speaker / L2Advertisement",
      command: "kubectl get l2advertisement -n metallb-system && docker exec apollo11-control-plane ip neigh show to $GW",
      lookFor: "EXTERNAL-IP is set, yet ip neigh shows FAILED/INCOMPLETE because no L2Advertisement covers apollo-pool (or pool is outside 172.18.0.0/16).",
      fix: "Apply 04-metallb/01-ip-pool.yaml (and verify docker network inspect kind subnet matches)."
    },
    {
      id: "pool-empty",
      symptom: "EXTERNAL-IP <pending>",
      badge: "AllocationFailed",
      tone: "warn",
      owner: "MetalLB controller / IPAddressPool",
      command: "kubectl describe svc <svc> -n <ns> | tail -n 8",
      lookFor: "AllocationFailed event: no available IPs in pool, requested IP outside pool, or MetalLB controller not Running.",
      fix: "Expand IPAddressPool addresses or fix the metallb.universe.tf/loadBalancerIPs annotation."
    },
    {
      id: "gw-unprog",
      symptom: "Gateway Programmed=False",
      badge: "AddressNotAssigned",
      tone: "warn",
      owner: "Envoy proxy LoadBalancer Service",
      command: "kubectl get gateway apollo-gateway -n apollo-airlines-apps -o jsonpath='{range .status.conditions[*]}{.type}={.status} {.reason}{\"\\n\"}{end}'",
      lookFor: "Accepted=True alongside Programmed=False (AddressNotAssigned) while Envoy's Service is <pending>.",
      fix: "Restore IPAddressPool so MetalLB allocates an IP to the Envoy Service."
    },
    {
      id: "dns-fail",
      symptom: "DNS NXDOMAIN vs. Timed Out",
      badge: "Name vs. CoreDNS",
      tone: "control",
      owner: "Query name vs. kube-dns / CoreDNS",
      command: "kubectl get pods,endpointslice -n kube-system -l k8s-app=kube-dns",
      lookFor: "NXDOMAIN = CoreDNS answered and the name/namespace is wrong; 'connection timed out' = CoreDNS Pods down or kube-dns has <unset> endpoints.",
      fix: "Add .<namespace> for NXDOMAIN, or restore coredns replicas / fix Corefile syntax for timeouts."
    },
    {
      id: "kp-reject",
      symptom: "Instant Connection Refused (exit 7)",
      badge: "kube-proxy REJECT",
      tone: "edge",
      owner: "Empty EndpointSlice (iptables REJECT)",
      command: "kubectl get endpointslice -n apollo-airlines-apps -l kubernetes.io/service-name=<svc>",
      lookFor: "kube-proxy writes a fast REJECT rule (--reject-with icmp-port-unreachable) when a Service has zero Ready endpoints.",
      fix: "Fix the Service selector or restore backend Pods to 1/1 Ready."
    }
  ]}
/>

## Task 1: IP assigned, but unreachable (missing `L2Advertisement`)

MetalLB has two separate jobs. The **controller** writes an IP from `IPAddressPool/apollo-pool` into the Service status. The **speaker** answers ARP for that IP, but only for pools listed in an `L2Advertisement` (`apollo-l2` in `04-metallb/01-ip-pool.yaml`).

1. Remove the announcement only *(here `ip neigh flush` clears the node's cached ARP MAC entry so `curl` must re-resolve `$GW` over L2, and `ip neigh show` confirms whether ARP succeeded or failed)*:
   ```bash
   kubectl delete l2advertisement apollo-l2 -n metallb-system
   kubectl -n envoy-gateway-system get svc "$ENVOY_SVC"
   docker exec apollo11-control-plane ip neigh flush to "$GW"     # forget the cached MAC
   docker exec apollo11-control-plane curl -s -m 5 -o /dev/null -w '%{http_code}\n' -H 'Host: identity.apollo.local' "http://$GW/healthz"
   docker exec apollo11-control-plane ip neigh show to "$GW"
   ```
   ```text
   NAME                    TYPE           CLUSTER-IP     EXTERNAL-IP   PORT(S)
   envoy-apollo-...        LoadBalancer   10.96.x.y      172.18.0.50   80:3xxxx/TCP,443:3xxxx/TCP
   000                     (curl timed out)
   172.18.0.50 dev eth0 FAILED     (or INCOMPLETE)
   ```
   - `EXTERNAL-IP` still shows an address, so `kubectl get svc` looks healthy. The failure is at L2: nobody answers "who has 172.18.0.50?".
   - A timeout, not "refused", is the signature of an L2/ARP problem.
2. Read the speaker side and check ARP from another node:
   ```bash
   kubectl logs -n metallb-system -l component=speaker --tail=30
   kubectl get l2advertisement -n metallb-system
   docker exec apollo11-worker2 sh -c "ping -c1 -W1 $GW >/dev/null; ip neigh show $GW"   # compare MAC with announcing node's eth0
   ```
3. Restore:
   ```bash
   kubectl apply -f stages/stage2/k8s/substages/04-metallb/01-ip-pool.yaml
   sleep 5
   docker exec apollo11-control-plane curl -s -H 'Host: identity.apollo.local' "http://$GW/healthz"
   ```
   ```text
   {"status":"ok"}
   ```

| If it fails | Likely cause | Check |
|---|---|---|
| curl still works after the delete | The ARP entry was cached elsewhere (your host) | On a Linux host: `sudo ip neigh flush to "$GW"`, then test from the host |
| Still a timeout after restore | Speakers have not re-announced yet | Wait 10 s; `kubectl get pods -n metallb-system` |
| Pool range is not on the kind network | Your Docker network is not `172.18.0.0/16` | `docker network inspect kind -f '{{(index .IPAM.Config 0).Subnet}}'` |

## Task 2: Pool exhaustion and requesting a specific IP

1. Shrink the pool to the one address Envoy already holds, then ask for another LoadBalancer:
   ```bash
   kubectl patch ipaddresspool apollo-pool -n metallb-system --type=merge \
     -p '{"spec":{"addresses":["172.18.0.50-172.18.0.50"]}}'
   kubectl create service loadbalancer extra-lb --tcp=80:80 -n apollo-airlines-apps
   kubectl get svc extra-lb -n apollo-airlines-apps
   kubectl describe svc extra-lb -n apollo-airlines-apps | tail -n 4
   ```
   ```text
   NAME       TYPE           CLUSTER-IP   EXTERNAL-IP   PORT(S)
   extra-lb   LoadBalancer   10.96.x.y    <pending>     80:3xxxx/TCP
   Warning  AllocationFailed  ...  metallb-controller  Failed to allocate IP for "apollo-airlines-apps/extra-lb": no available IPs
   ```
   - `<pending>` has three causes: no controller, no free address, or a requested address outside every pool. The `AllocationFailed` event tells you which.
2. Restore the pool and request a fixed address with MetalLB's annotation. `Service.spec.loadBalancerIP` still works in MetalLB but is deprecated upstream in Kubernetes.
   ```bash
   kubectl apply -f stages/stage2/k8s/substages/04-metallb/01-ip-pool.yaml
   kubectl annotate svc extra-lb -n apollo-airlines-apps metallb.universe.tf/loadBalancerIPs=172.18.0.60
   kubectl get svc extra-lb -n apollo-airlines-apps -o jsonpath='{.status.loadBalancer.ingress[0].ip}{"\n"}'
   ```
   ```text
   172.18.0.60
   ```
   - If the annotation names an address outside `apollo-pool` (for example `172.18.0.200`), the Service stays `<pending>` with `AllocationFailed`.
   - Preview pool edits with `kubectl apply --dry-run=server -f 01-ip-pool.yaml` so MetalLB's validating webhook catches overlapping or malformed ranges first.
3. Clean up: `kubectl delete svc extra-lb -n apollo-airlines-apps`.
   - **MetalLB lifecycle *(unverified)*:** Apollo vendors upstream `metallb-native.yaml` (v0.14.5) as `04-metallb/00-metallb-native.yaml`. To upgrade, apply the newer manifest then re-apply the pool (CRs survive because CRDs remain). To uninstall, delete `IPAddressPool` and `L2Advertisement` before removing the manifest. Upstream also publishes a Helm chart (`metallb/metallb`).

| If it fails | Likely cause | Check |
|---|---|---|
| `Internal error occurred: failed calling webhook` | MetalLB controller not Ready (the webhook validates pools) | `kubectl get pods -n metallb-system -l component=controller` |
| Still `<pending>` after restoring the pool | The controller retries on its own schedule | Delete and recreate `extra-lb` |

## Task 3: A Gateway with no address is not `Programmed`

The Envoy proxy Service is created by Envoy Gateway, not by you. If MetalLB cannot give it an IP, the Gateway reports that in its own status.

```bash
kubectl delete ipaddresspool apollo-pool -n metallb-system
kubectl -n envoy-gateway-system delete svc "$ENVOY_SVC"          # Envoy Gateway recreates it
sleep 10
kubectl -n envoy-gateway-system get svc -l gateway.envoyproxy.io/owning-gateway-name=apollo-gateway
kubectl get gateway apollo-gateway -n apollo-airlines-apps \
  -o jsonpath='{range .status.conditions[*]}{.type}={.status} {.reason}{"\n"}{end}'
kubectl apply -f stages/stage2/k8s/substages/04-metallb/01-ip-pool.yaml   # restore
kubectl wait --for=condition=Programmed gateway/apollo-gateway -n apollo-airlines-apps --timeout=90s
```
```text
envoy-apollo-...   LoadBalancer   10.96.x.y   <pending>   80:.../TCP,443:.../TCP
Accepted=True Accepted
Programmed=False AddressNotAssigned
gateway.gateway.networking.k8s.io/apollo-gateway condition met
```

- Routes may still show `Accepted=True`. Always read the Gateway's own conditions before the routes'.
- After the restore, the Service may get a different IP from the pool. Re-read `$GW` and update `/etc/hosts` if you use it.

| If it fails | Likely cause | Check |
|---|---|---|
| The Service is not recreated | Envoy Gateway controller not running | `kubectl get pods -n envoy-gateway-system -l control-plane=envoy-gateway` |
| `Programmed=False` with another reason | Listener problem (certificate, conflict) | `kubectl get gateway apollo-gateway -n apollo-airlines-apps -o jsonpath='{.status.listeners}'` |

## Task 4: CoreDNS outage vs wrong name

kind runs CoreDNS as `deploy/coredns` in `kube-system` (2 replicas) behind `svc/kube-dns` (`10.96.0.10`).

1. Baseline from a debug Pod:
   ```bash
   kubectl run dns-debug -n apollo-airlines-ui --image=registry.k8s.io/e2e-test-images/jessie-dnsutils:1.3 \
     --restart=Never --command -- sleep 1800
   kubectl wait --for=condition=Ready pod/dns-debug -n apollo-airlines-ui
   D="kubectl exec -n apollo-airlines-ui dns-debug --"
   kubectl apply -f stages/stage2/k8s/substages/01-internal-dns/curl-client.yaml   # curlimages/curl Pod, already present after Substage 1
   kubectl wait --for=condition=Ready pod/curl-client -n apollo-airlines-ui
   C="kubectl exec -n apollo-airlines-ui curl-client --"
   $D nslookup identity                       # wrong name for this namespace
   $D nslookup identity.apollo-airlines-apps  # right name
   ```
   ```text
   ** server can't find identity: NXDOMAIN
   Name:    identity.apollo-airlines-apps.svc.cluster.local
   Address: 10.96.x.y
   ```
2. Take DNS away and look again:
   ```bash
   IDENTITY_IP=$(kubectl get svc identity -n apollo-airlines-apps -o jsonpath='{.spec.clusterIP}')
   kubectl -n kube-system scale deploy coredns --replicas=0
   $D nslookup -timeout=2 identity.apollo-airlines-apps
   $C curl -s -m 5 "http://$IDENTITY_IP:8080/healthz"
   kubectl get endpointslice -n kube-system -l kubernetes.io/service-name=kube-dns
   ```
   ```text
   ;; connection timed out; no servers could be reached
   {"status":"ok"}
   NAME             ADDRESSTYPE   PORTS        ENDPOINTS   AGE
   kube-dns-xxxxx   IPv4          53,53,9153   <unset>     ...
   ```
   - **NXDOMAIN** means CoreDNS answered and the name does not exist. Fix the name.
   - **Timed out** means nobody answered. Fix CoreDNS (or the network path to `10.96.0.10`).
   - Calls by ClusterIP keep working. DNS and Service forwarding are separate systems.
3. Restore: `kubectl -n kube-system scale deploy coredns --replicas=2 && kubectl -n kube-system rollout status deploy/coredns`.

| If it fails | Likely cause | Check |
|---|---|---|
| `curl-client` is `Completed` | It runs `sleep 3600`, then restarts | `kubectl get pod curl-client -n apollo-airlines-ui`; wait for `Running` |
| Lookups fail after the restore | CoreDNS Pods not Ready yet | `kubectl get pods -n kube-system -l k8s-app=kube-dns` |
| Every name fails, even `kubernetes.default` | CoreDNS down or `kube-dns` has no endpoints | `kubectl get endpointslice -n kube-system -l kubernetes.io/service-name=kube-dns` |
| Cluster names work, external names fail | Upstream `forward` target or internet unreachable | `docker exec apollo11-control-plane cat /etc/resolv.conf`; CoreDNS logs for `i/o timeout` |
| Slow or intermittent lookups | Single CoreDNS replica, UDP conntrack races, or `ndots` amplification | Check replica count and enable `log` in the Corefile (Task 5) |

## Task 5: Edit the Corefile safely (query logging)

1. Back up the Corefile, read its plugins, then add `log`:
   ```bash
   kubectl get cm coredns -n kube-system -o jsonpath='{.data.Corefile}' > /tmp/Corefile.orig
   cat /tmp/Corefile.orig
   kubectl edit cm coredns -n kube-system      # add a line "log" directly under "errors", save
   ```
   - kind's Corefile includes the `reload` plugin, so CoreDNS loads the change within about 30–45 s, with no Pod restart.

   Annotated default kind `Corefile`:

   ```text
   .:53 {                                   # serve every zone on port 53
       errors                               # log errors to stdout
       health { lameduck 5s }               # liveness on :8080/health
       ready                                # readiness on :8181/ready
       kubernetes cluster.local in-addr.arpa ip6.arpa {   # answer cluster names from the API
          pods insecure
          fallthrough in-addr.arpa ip6.arpa
          ttl 30
       }
       prometheus :9153                     # metrics (scraped in Stage 6)
       forward . /etc/resolv.conf           # everything else goes to the node's resolver
       cache 30                             # cache answers 30 s
       loop                                 # stop if forwarding loops back to itself
       reload                               # re-read the Corefile when the ConfigMap changes
       loadbalance                          # shuffle A records
   }
   ```
2. Watch the real search walk produced by `ndots:5`:
   ```bash
   kubectl logs -n kube-system -l k8s-app=kube-dns -f --max-log-requests=2 &
   LOG_PID=$!
   $D dig +search +short example.com
   kill "$LOG_PID"
   ```
   ```text
   [INFO] ... "A IN example.com.apollo-airlines-ui.svc.cluster.local. udp ..." NXDOMAIN ...
   [INFO] ... "A IN example.com.svc.cluster.local. udp ..." NXDOMAIN ...
   [INFO] ... "A IN example.com.cluster.local. udp ..." NXDOMAIN ...
   [INFO] ... "A IN example.com. udp ..." NOERROR ...
   ```
   - `dig` itself prints only the last answer. The CoreDNS log shows every query it tried before that.
   - If the kind node has no upstream DNS, the last line is `SERVFAIL` instead of `NOERROR`.
3. Roll back from the backup (works even if your edit broke the Corefile):
   ```bash
   kubectl create cm coredns -n kube-system --from-file=Corefile=/tmp/Corefile.orig --dry-run=client -o yaml \
     | kubectl apply -f -
   ```

| If it fails | Likely cause | Check |
|---|---|---|
| CoreDNS Pods go `CrashLoopBackOff` after the edit | Corefile syntax error (unbalanced `{}`) | `kubectl logs -n kube-system -l k8s-app=kube-dns --previous`; roll back with step 3 |
| No query lines appear | `reload` has not fired yet, or the edit was not saved | Wait 45 s; `kubectl get cm coredns -n kube-system -o yaml \| grep -n log` |

## Task 6: Let Pods resolve the edge hostnames (Corefile `hosts`)

`*.apollo.local` lives only in your `/etc/hosts`. Inside the cluster it is NXDOMAIN. A `hosts` block makes CoreDNS answer it with the Gateway IP.

```bash
$D nslookup identity.apollo.local          # NXDOMAIN
kubectl edit cm coredns -n kube-system
#   add inside the ".:53 {" block, above "kubernetes cluster.local ...":
#     hosts {
#       172.18.0.50 identity.apollo.local flight.apollo.local
#       fallthrough
#     }
sleep 45
$D nslookup identity.apollo.local
$C curl -s http://identity.apollo.local/healthz
```
```text
Name:    identity.apollo.local
Address: 172.18.0.50
{"status":"ok"}
```

- Use the real `$GW` if it is not `172.18.0.50`.
- `fallthrough` hands every other name to the next plugin. Without it, cluster names would break.
- Roll back with Task 5 step 3, then `kubectl delete pod dns-debug curl-client -n apollo-airlines-ui`.

## Task 7: Empty Service, "refused" not "timeout"

Apollo's kind cluster runs kube-proxy in `iptables` mode (`kubeProxyMode: "iptables"` in `stages/ignition/kind-config.yaml`). For a Service with zero ready endpoints, kube-proxy installs a `REJECT` rule, so clients fail fast.

```bash
docker exec apollo11-worker iptables-save | grep 'apollo-airlines-apps/notification' | head -n 5
kubectl scale deploy notification -n apollo-airlines-apps --replicas=0
sleep 5
docker exec apollo11-worker iptables-save | grep 'apollo-airlines-apps/notification' | head -n 5
NOTIF_IP=$(kubectl get svc notification -n apollo-airlines-apps -o jsonpath='{.spec.clusterIP}')
docker exec apollo11-worker curl -s -m 5 "http://$NOTIF_IP:8084/healthz"; echo "exit=$?"
kubectl scale deploy notification -n apollo-airlines-apps --replicas=2
```
```text
-A KUBE-SVC-... -m comment --comment "apollo-airlines-apps/notification" ... -j KUBE-SEP-...
...
-A KUBE-SERVICES -d 10.96.x.y/32 -p tcp -m comment --comment "apollo-airlines-apps/notification has no endpoints" ... -j REJECT --reject-with icmp-port-unreachable
exit=7
```

- `exit=7` is "connection refused", returned at once.
- A **timeout** to a Service points elsewhere: a NetworkPolicy, an L2/ARP problem (Task 1), or the wrong IP.
- `booking`'s `/readyz` checks `notification`, so `booking` may briefly drop out of its EndpointSlice too. It recovers after the scale-up.
- Inspect every endpoint's readiness directly and preview Service changes before applying:
  ```bash
  kubectl get endpointslice -n apollo-airlines-apps -l kubernetes.io/service-name=search \
    -o jsonpath='{range .items[*].endpoints[*]}{.addresses[0]} ready={.conditions.ready} {.targetRef.name}{"\n"}{end}'
  kubectl diff -f stages/stage2/k8s/apps/identity/identity-svc.yaml
  ```

## Task 8: Create a Service yourself and find where it is reachable

```bash
kubectl expose deploy notification -n apollo-airlines-apps --name notification-np --type NodePort --port 8084
NP=$(kubectl get svc notification-np -n apollo-airlines-apps -o jsonpath='{.spec.ports[0].nodePort}'); echo "$NP"
curl -s -m 3 "http://localhost:$NP/healthz"; echo "host exit=$?"
docker exec apollo11-control-plane curl -s "http://localhost:$NP/healthz"
kubectl delete svc notification-np -n apollo-airlines-apps
```
```text
3xxxx
host exit=7
{"status":"ok"}
```

- `kubectl expose` copies the Deployment's selector (`app: notification`) and picks a random `nodePort`.
- The port is open on every node but not on your laptop. kind only publishes the host ports listed in `kind-config.yaml` (`30080`–`30084`, `30443`).

## Break and fix

1. **C8 · Assigned IP, unreachable edge.** Change `IPAddressPool/apollo-pool` in `metallb-system` to `10.99.0.50-10.99.0.60`, then delete the Envoy proxy Service (`kubectl delete svc -n envoy-gateway-system -l gateway.envoyproxy.io/owning-gateway-name=apollo-gateway`; the controller recreates it). Explain why the Gateway receives an IP and reports no error yet nothing answers on it.

<details>
<summary>How to check / solution</summary>

The recreated Service receives `10.99.0.50` because MetalLB allocates from whatever pool you configure without checking the Docker bridge subnet. The speaker announces `10.99.0.50` via ARP on `172.18.0.0/16`, where no host routes `10.99.x.x` traffic. `docker network inspect kind -f '{{(index .IPAM.Config 0).Subnet}}'` shows the mismatch ("assigned" is not "reachable"). Restore: `kubectl apply -f stages/stage2/k8s/substages/04-metallb/01-ip-pool.yaml`, delete the Envoy proxy Service again so it pulls a `172.18.0.x` IP, and re-read `$GW`.

</details>

## Check yourself

<details>
<summary><code>kubectl get svc</code> shows <code>EXTERNAL-IP 172.18.0.50</code>, but <code>curl</code> to it times out from the kind network. What do you check first?</summary>

The announcement, not the allocation: `kubectl get l2advertisement -n metallb-system` (does one list `apollo-pool`?) and the speaker logs. An assigned IP only proves the controller worked.
</details>

<details>
<summary>A new LoadBalancer Service stays <code>&lt;pending&gt;</code>. Which command tells you why?</summary>

`kubectl describe svc <name>`. An `AllocationFailed` event names the cause (no available IPs, or a requested IP outside every pool). With no event at all, check that the MetalLB controller is running.
</details>

<details>
<summary><code>nslookup</code> prints "connection timed out; no servers could be reached". Do you fix the name or CoreDNS?</summary>

CoreDNS (or the path to `10.96.0.10`). A wrong name gives NXDOMAIN, which is an answer. A timeout means no answer at all. Check `kubectl get pods -n kube-system -l k8s-app=kube-dns`.
</details>

<details>
<summary>Why roll back the Corefile from a saved copy instead of editing it back by hand?</summary>

A syntax error can crash every CoreDNS Pod, which breaks DNS for the whole cluster. Re-applying a known-good copy is one command and does not depend on remembering the original.
</details>

<details>
<summary>Calls to a ClusterIP fail instantly with "connection refused" while the Pods are <code>Running</code>. What does kube-proxy's behaviour suggest?</summary>

The Service has no ready endpoints, so kube-proxy installed a `REJECT` rule. Check the selector and readiness through the EndpointSlice. A timeout would point to policy or routing instead.
</details>

<details>
<summary>MetalLB assigned <code>172.18.0.50</code>, but your Mac cannot reach it. Is MetalLB broken?</summary>

Not necessarily. On Docker Desktop the `kind` bridge lives inside a Linux VM that the host cannot route to directly. Test from a node with `docker exec apollo11-control-plane curl ...`; if that works, MetalLB is healthy.
</details>

Previous: [Operate the edge: Ingress, Gateway routes and TLS](./ingress-and-gateway).

**Next:** return to [Stage 2: Clean up](../stage-2#clean-up) to verify and tear down Stage 2, then continue to [Stage 3: Mission Data briefing](../missions/mission-data).

---
title: "Operate: NetworkPolicy with Calico"
description: "Standalone kind lab: replace kindnet with Calico, apply default-deny, fix the DNS egress trap, allow exactly one path, and catch the AND/OR selector mistake."
---

# Operate: NetworkPolicy with Calico

:::info[Standalone mechanism lab, not an Apollo implementation]
- This lab builds its own throwaway cluster, `apollo11-netpol`, with a private kubeconfig. It never touches `kind-apollo11`, which keeps running `kindnet`.
- The Pods are stand-ins named after Apollo roles (`booking`, `frontend`, `db`), not Apollo images.
- Passing this lab is **not** Stage 8 evidence ([Stage 8](../stage-8)).
- Concepts: [NetworkPolicy](../learn/security/network-policy).
:::

:::caution[Unverified]
Written against the pinned versions but not run live. Calico manifests are large and change between minor versions. If a URL 404s, check the Calico release notes for the same minor version rather than switching to `latest`.
:::

**You will be able to:**
- build a kind cluster whose CNI enforces NetworkPolicy, and prove enforcement is active;
- apply default-deny, diagnose the DNS failure it causes, and restore DNS with one policy;
- allow exactly `booking → db:5432` and prove `frontend → db` is blocked;
- explain why one list dash changes AND into OR in a `from:` block.

**Pinned tools:** Docker, `kind` ≥ 0.27 (`kindest/node:v1.34.0`), `kubectl`, and Calico **v3.30.3** installed through the Tigera operator. Budget about 2 GiB of free RAM and 40 minutes.

| Term | Meaning |
|---|---|
| **CNI plugin** | The node agent that gives Pods IPs and routes their packets. kind's default, `kindnet`, enforces basic NetworkPolicy only from kind v0.24.0; older releases ignore policies. |
| **Calico Felix** | Calico's per-node agent. It turns NetworkPolicy objects into iptables or eBPF rules in the node's kernel. |
| **Default-deny** | A policy that selects every Pod (`podSelector: {}`) and allows nothing. Once any policy selects a Pod for a direction, only traffic some policy allows gets through. |

## Task 1 (Build): a kind cluster without `kindnet`

```bash
bash
mkdir -p ~/apollo11-labs/netpol && cd ~/apollo11-labs/netpol
export KUBECONFIG="$PWD/.kubeconfig"
cat > kind.yaml <<'EOF'
kind: Cluster
apiVersion: kind.x-k8s.io/v1alpha4
networking:
  disableDefaultCNI: true        # no kindnet
  podSubnet: 192.168.0.0/16      # Calico's default IP pool
nodes:
  - role: control-plane
  - role: worker
EOF
kind create cluster --name apollo11-netpol --image kindest/node:v1.34.0 --config kind.yaml --kubeconfig "$KUBECONFIG"
kubectl get nodes
```

Expected output:

```text
NAME                            STATUS     ROLES           AGE   VERSION
apollo11-netpol-control-plane   NotReady   control-plane   40s   v1.34.0
apollo11-netpol-worker          NotReady   <none>          20s   v1.34.0
```

`NotReady` is correct at this point. Without a CNI, the kubelet reports `NetworkReady=false` and CoreDNS stays `Pending`.

## Task 2 (Build + Inspect): install Calico

```bash
CALICO=https://raw.githubusercontent.com/projectcalico/calico/v3.30.3/manifests
kubectl create -f $CALICO/tigera-operator.yaml
kubectl create -f $CALICO/custom-resources.yaml
kubectl wait --for=condition=Ready nodes --all --timeout=300s
kubectl get tigerastatus
kubectl get pods -n calico-system -o wide
```

Expected output (excerpt):

```text
node/apollo11-netpol-control-plane condition met
node/apollo11-netpol-worker condition met
NAME        AVAILABLE   PROGRESSING   DEGRADED   SINCE
apiserver   True        False         False      1m
calico      True        False         False      1m
ippools     True        False         False      2m
calico-node-xxxxx                          1/1   Running   ...   apollo11-netpol-worker
calico-node-yyyyy                          1/1   Running   ...   apollo11-netpol-control-plane
calico-kube-controllers-...                1/1   Running
calico-typha-...                           1/1   Running
```

- Use `kubectl create`, not `apply`: the operator CRDs are too large for the `last-applied` annotation.
- One `calico-node` per node is Felix plus the routing daemon.

| If it fails | Likely cause | First check |
|---|---|---|
| `tigerastatus` never becomes `AVAILABLE` | Pod CIDR does not match the IP pool | `kubectl get installation default -o yaml \| grep cidr` should show `192.168.0.0/16` |
| `calico-node` is `CrashLoopBackOff` | Host kernel or inotify limits | `kubectl -n calico-system logs ds/calico-node -c calico-node --tail=30` |

## Task 3 (Build): stand-in workloads and a baseline

```bash
kubectl create namespace netpol-lab
kubectl -n netpol-lab create deployment db --image=busybox:1.37.0 --port=5432 -- \
  sh -c 'mkdir -p /tmp/www && echo db-ok > /tmp/www/index.html && httpd -f -p 5432 -h /tmp/www'
kubectl -n netpol-lab expose deployment db --port=5432
kubectl -n netpol-lab run booking  --image=busybox:1.37.0 --labels=app=booking  -- sleep 36000
kubectl -n netpol-lab run frontend --image=busybox:1.37.0 --labels=app=frontend -- sleep 36000
kubectl -n netpol-lab wait --for=condition=Ready pod --all --timeout=90s
probe() { kubectl -n netpol-lab exec "$1" -- wget -qO- -T 3 http://db:5432/ 2>&1; }
probe booking; probe frontend
```

Expected output:

```text
db-ok
db-ok
```

No policies exist yet, so everything is reachable. `db` serves HTTP on port 5432 to stand in for PostgreSQL. The packets are TCP to port 5432 either way.

## Task 4 (Break): default-deny both directions

```bash
cat > 10-default-deny.yaml <<'EOF'
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: default-deny-all
  namespace: netpol-lab
spec:
  podSelector: {}
  policyTypes: ["Ingress", "Egress"]
EOF
kubectl apply -f 10-default-deny.yaml
probe booking
kubectl -n netpol-lab exec booking -- nslookup -timeout=3 db
```

Expected output:

```text
wget: bad address 'db:5432'
;; connection timed out; no servers could be reached
```

The first failure is **DNS**, not the TCP connection. Egress to CoreDNS on port 53 is now denied, so the name never resolves. This is the trap the [chapter](../learn/security/network-policy) warns about.

## Task 5 (Recover): allow DNS, then exactly one path

```bash
cat > 20-allow-dns.yaml <<'EOF'
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: allow-dns-egress
  namespace: netpol-lab
spec:
  podSelector: {}
  policyTypes: ["Egress"]
  egress:
    - to:
        - namespaceSelector:
            matchLabels:
              kubernetes.io/metadata.name: kube-system
          podSelector:
            matchLabels:
              k8s-app: kube-dns
      ports:
        - {protocol: UDP, port: 53}
        - {protocol: TCP, port: 53}
EOF
kubectl apply -f 20-allow-dns.yaml
kubectl -n netpol-lab exec booking -- nslookup db | tail -2
probe booking
```

Expected output: `nslookup` now prints `Name: db.netpol-lab.svc.cluster.local` and an address. `probe booking` prints `wget: download timed out`, because DNS works but TCP is still denied in both directions.

Allow the single path. It needs **egress** on `booking` and **ingress** on `db`:

```bash
cat > 30-booking-to-db.yaml <<'EOF'
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: booking-egress-db
  namespace: netpol-lab
spec:
  podSelector: {matchLabels: {app: booking}}
  policyTypes: ["Egress"]
  egress:
    - to: [{podSelector: {matchLabels: {app: db}}}]
      ports: [{protocol: TCP, port: 5432}]
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: db-ingress-booking
  namespace: netpol-lab
spec:
  podSelector: {matchLabels: {app: db}}
  policyTypes: ["Ingress"]
  ingress:
    - from: [{podSelector: {matchLabels: {app: booking}}}]
      ports: [{protocol: TCP, port: 5432}]
EOF
kubectl apply -f 30-booking-to-db.yaml
probe booking; probe frontend
```

Expected output:

```text
db-ok
wget: download timed out
```

**What it proves:** one allowed path works and one blocked path fails under an enforcing CNI. This is the evidence row [Stage 8](../stage-8) asks for, shown here as a standalone mechanism.

| If it fails | Likely cause | First check |
|---|---|---|
| `booking` still times out | Only one side of the path was allowed | `kubectl -n netpol-lab get networkpolicy`: you need both `booking-egress-db` and `db-ingress-booking` |
| `frontend` succeeds | Calico is not enforcing (wrong cluster?) | `kubectl config current-context` should be `kind-apollo11-netpol` |
| The `db` label does not match | `kubectl create deployment` labels Pods `app=db` | `kubectl -n netpol-lab get pods --show-labels` |

## Task 6 (Break → Recover): the AND/OR selector trap

Create a Pod in another namespace that has no policies:

```bash
kubectl create namespace outsider
kubectl -n outsider run intruder --image=busybox:1.37.0 --labels=app=intruder -- sleep 36000
kubectl -n outsider wait --for=condition=Ready pod/intruder --timeout=60s
intrude() { kubectl -n outsider exec intruder -- wget -qO- -T 3 http://db.netpol-lab.svc:5432/ 2>&1; }
intrude
```

Expected output: `wget: download timed out`, because `db-ingress-booking` only admits `app=booking` from `netpol-lab`.

Now make the mistake. You mean to "allow `app=booking` Pods from any namespace", but you put the two selectors in **two list items**:

```bash
kubectl -n netpol-lab patch networkpolicy db-ingress-booking --type=json -p='[
 {"op":"replace","path":"/spec/ingress/0/from","value":[
   {"namespaceSelector":{}},
   {"podSelector":{"matchLabels":{"app":"booking"}}}
 ]}]'
intrude
```

Expected output: `db-ok`. Two items are **OR**ed, and `namespaceSelector: {}` alone admits every Pod in every namespace.

Recover with **one** item that holds both selectors (AND):

```bash
kubectl -n netpol-lab patch networkpolicy db-ingress-booking --type=json -p='[
 {"op":"replace","path":"/spec/ingress/0/from","value":[
   {"namespaceSelector":{},"podSelector":{"matchLabels":{"app":"booking"}}}
 ]}]'
intrude; probe booking
```

Expected output:

```text
wget: download timed out
db-ok
```

## Explain

- Why did the first failure after default-deny show up as `bad address` and not `timed out`?
- Why does an allowed path need both an egress rule on the client and an ingress rule on the server here?
- What can this policy not see? Consider an HTTP path, a stolen JWT, and an unencrypted payload.
- Why would the exact same YAML change nothing on `kind-apollo11`?

## Teardown

```bash
kind delete cluster --name apollo11-netpol --kubeconfig "$KUBECONFIG"
kind get clusters
exit
```

## Check yourself

<details>
<summary>You applied default-deny egress and a rule allowing TCP 8081 to `flight`, but `curl http://flight:8081` fails. Why?</summary>

DNS. Without UDP/TCP 53 egress to CoreDNS, `flight` never resolves. `nslookup flight` from the client confirms this in one command.
</details>

<details>
<summary>Under `kindnet`, `kubectl get networkpolicy` lists your policies. Are they enforced?</summary>

It depends on the kind release. From kind v0.24.0, kindnet programs basic NetworkPolicy rules; on older releases the objects are stored but no node agent acts on them (`kind version`). Prove it rather than assume: apply a default-deny policy and see whether the connection times out. Check which CNI is running with `kubectl get pods -n kube-system` (`kindnet-*`) or `-n calico-system` (`calico-node-*`).
</details>

**Next:** [Operate: Vault, External Secrets and Reloader](./secrets-vault-eso).

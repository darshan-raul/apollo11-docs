// The tools Apollo11 introduces, grouped the way the course map groups them.
// Logos live in static/img/stack/. A tool without `logo` gets a lettered badge.

export type Tool = {
  name: string;
  role: string;
  href: string;
  logo?: string;
  badge?: string; // short text for the lettered badge
  wide?: boolean; // logo is a wordmark rather than a square icon
};

export type Category = {
  title: string;
  tools: Tool[];
};

export type Zone = {
  title: string;
  blurb: string;
  categories: Category[];
};

export const zones: Zone[] = [
  {
    title: 'Fundamentals',
    blurb: 'Runnable local path (Launchpad → Stage 7): containers, cluster tooling, networking, delivery, observability, and scaling.',
    categories: [
      {
        title: 'Containers & Cluster',
        tools: [
          {name: 'Docker', role: 'Containers & Compose', href: 'https://www.docker.com/', badge: 'DOC'},
          {name: 'kind', role: 'Local cluster', href: 'https://kind.sigs.k8s.io/', logo: 'kind.png', wide: true},
          {name: 'kubectl', role: 'Kubernetes CLI', href: 'https://kubernetes.io/docs/reference/kubectl/', badge: 'KCTL'},
          {name: 'PostgreSQL', role: 'StatefulSet databases', href: 'https://www.postgresql.org/', badge: 'PG'},
          {name: 'Redis', role: 'Queue & search cache', href: 'https://redis.io/', badge: 'RDS'},
        ],
      },
      {
        title: 'Visualization & Inspection',
        tools: [
          {name: 'k9s', role: 'Terminal dashboard', href: 'https://k9scli.io/', logo: 'k9s.png', wide: true},
          {name: 'Headlamp', role: 'UI dashboard', href: 'https://headlamp.dev/', logo: 'headlamp.svg'},
          {name: 'Grafana', role: 'Unified dashboards', href: 'https://grafana.com/oss/grafana/', logo: 'grafana.svg'},
        ],
      },
      {
        title: 'Networking & Edge',
        tools: [
          {name: 'CoreDNS', role: 'Cluster DNS', href: 'https://coredns.io/', badge: 'DNS'},
          {name: 'Traefik', role: 'Transitional Ingress', href: 'https://traefik.io/traefik/', logo: 'traefik.png'},
          {name: 'MetalLB', role: 'Bare-metal LoadBalancer', href: 'https://metallb.universe.tf/', badge: 'MLB'},
          {name: 'Envoy Gateway', role: 'Canonical Gateway API', href: 'https://gateway.envoyproxy.io/', badge: 'EG'},
        ],
      },
      {
        title: 'Packaging, CI & GitOps',
        tools: [
          {name: 'Helm', role: 'Canonical packaging', href: 'https://helm.sh/', logo: 'helm.svg'},
          {name: 'Kustomize', role: 'Overlay comparison', href: 'https://kustomize.io/', logo: 'kustomize.png'},
          {name: 'GitHub Actions', role: 'CI & GHCR builds', href: 'https://github.com/features/actions', logo: 'github-actions.svg'},
          {name: 'Trivy', role: 'Image vulnerability gate', href: 'https://trivy.dev/', logo: 'trivy.png'},
          {name: 'Argo CD', role: 'Optional GitOps track', href: 'https://argo-cd.readthedocs.io/', logo: 'argo.svg'},
        ],
      },
      {
        title: 'Observability',
        tools: [
          {name: 'Prometheus', role: 'Metrics & alerts', href: 'https://prometheus.io/', logo: 'prometheus.svg'},
          {name: 'OpenTelemetry', role: 'SDK & Collector', href: 'https://opentelemetry.io/', logo: 'opentelemetry.svg'},
          {name: 'Grafana Alloy', role: 'Log collector (pods/log)', href: 'https://grafana.com/oss/alloy/', badge: 'ALLOY'},
          {name: 'Grafana Loki', role: 'Log storage', href: 'https://grafana.com/oss/loki/', logo: 'loki.png'},
          {name: 'Grafana Tempo', role: 'Distributed tracing', href: 'https://grafana.com/oss/tempo/', badge: 'TEMPO'},
        ],
      },
      {
        title: 'Performance & Scaling',
        tools: [
          {name: 'k6', role: 'Load baseline', href: 'https://k6.io/', badge: 'k6'},
          {name: 'Metrics Server', role: 'Pod resource metrics', href: 'https://github.com/kubernetes-sigs/metrics-server', badge: 'MS'},
          {name: 'HPA', role: 'Horizontal Pod scaling', href: 'https://kubernetes.io/docs/concepts/workloads/autoscaling/horizontal-pod-autoscale/', logo: 'hpa.png'},
          {name: 'VPA', role: 'Vertical recommendations', href: 'https://github.com/kubernetes/autoscaler/tree/master/vertical-pod-autoscaler', badge: 'VPA'},
        ],
      },
    ],
  },
  {
    title: 'Advanced',
    blurb: 'Planned and optional stages (Stages 8–11): enforced security, AWS/EKS lifecycle, Stage 10 missions (CloudNativePG & Falco live), and specializations.',
    categories: [
      {
        title: 'Security & Policy (Stage 8 planned)',
        tools: [
          {name: 'Calico', role: 'Enforced NetworkPolicy', href: 'https://docs.tigera.io/calico/latest/about/', badge: 'CAL'},
          {name: 'Vault', role: 'Secrets store', href: 'https://developer.hashicorp.com/vault', logo: 'vault.png'},
          {name: 'External Secrets', role: 'Secret operator', href: 'https://external-secrets.io/', badge: 'ESO'},
          {name: 'Reloader', role: 'Rollout on secret rotation', href: 'https://github.com/stakater/Reloader', badge: 'RLD'},
          {name: 'Kyverno', role: 'Admission policy engine', href: 'https://kyverno.io/', badge: 'KYV'},
          {name: 'Cosign', role: 'Image signing', href: 'https://docs.sigstore.dev/', badge: 'COS'},
        ],
      },
      {
        title: 'Cloud & Recovery (Stage 9 planned)',
        tools: [
          {name: 'Terraform', role: 'AWS infrastructure IaC', href: 'https://developer.hashicorp.com/terraform', badge: 'TF'},
          {name: 'Amazon EKS', role: 'Managed Kubernetes', href: 'https://aws.amazon.com/eks/', badge: 'EKS'},
          {name: 'Cluster Autoscaler', role: 'Node group scaling', href: 'https://github.com/kubernetes/autoscaler/tree/master/cluster-autoscaler', badge: 'CA'},
          {name: 'cert-manager', role: 'Automated TLS', href: 'https://cert-manager.io/', logo: 'cert-manager.svg'},
          {name: 'Velero', role: 'Backup and restore', href: 'https://velero.io/', logo: 'velero.png', wide: true},
        ],
      },
      {
        title: 'Operations Missions (Stage 10)',
        tools: [
          {name: 'CloudNativePG', role: 'HA PostgreSQL (live mission)', href: 'https://cloudnative-pg.io/', badge: 'CNPG'},
          {name: 'Falco', role: 'Runtime eBPF (live mission)', href: 'https://falco.org/', logo: 'falco.svg'},
          {name: 'Linkerd', role: 'Service mesh (planned)', href: 'https://linkerd.io/', logo: 'linkerd.svg'},
          {name: 'Argo Rollouts', role: 'Canary & blue-green (planned)', href: 'https://argoproj.github.io/rollouts/', logo: 'argo.svg'},
          {name: 'Kubeshark', role: 'Traffic inspection (planned)', href: 'https://www.kubeshark.co/', logo: 'kubeshark.svg', wide: true},
          {name: 'Chaos Mesh', role: 'Chaos experiments (planned)', href: 'https://chaos-mesh.org/', logo: 'chaosmesh.svg'},
        ],
      },
      {
        title: 'Specializations (Stage 11 planned)',
        tools: [
          {name: 'KEDA', role: 'Event-driven scaling', href: 'https://keda.sh/', logo: 'keda.svg'},
          {name: 'k3s', role: 'Edge & homelab cluster', href: 'https://k3s.io/', badge: 'K3S'},
          {name: 'Backstage', role: 'Developer portal', href: 'https://backstage.io/', badge: 'BS'},
          {name: 'Kubecost', role: 'Cost visibility', href: 'https://www.kubecost.com/', badge: 'KC'},
          {name: 'Cluster API', role: 'Declarative clusters', href: 'https://cluster-api.sigs.k8s.io/', badge: 'CAPI'},
        ],
      },
    ],
  },
];

import {useCallback, useEffect, useState} from 'react';

export interface LessonEntry {
  path: string;
  stageId: string;
  stageLabel: string;
  minutes: number;
}

export interface StageDefinition {
  id: string;
  badge: string;
  title: string;
  stageLabel: string;
  status: 'runnable' | 'planned' | 'partial';
  statusText: string;
  question: string;
  summary: string;
  tools: string[];
  briefingHref: string;
  walkthroughHref?: string;
  walkthroughLabel?: string;
  lessons: Array<{path: string; minutes: number}>;
}

export const COURSE_STAGES: StageDefinition[] = [
  {
    id: 'launchpad',
    badge: 'PREP',
    title: 'Launchpad · Containers',
    stageLabel: 'Launchpad',
    status: 'runnable',
    statusText: 'Runnable lab',
    question: 'What survives a restart on one machine?',
    summary:
      'Run the 10-component Apollo Airlines stack locally with Docker Compose, isolated bridge networks, named volumes, health checks, and hardened non-root containers.',
    tools: ['Docker', 'Compose', 'PostgreSQL', 'Redis'],
    briefingHref: '/docs/missions/launchpad',
    walkthroughHref: '/docs/launchpad',
    walkthroughLabel: 'Launchpad walkthrough',
    lessons: [
      {path: '/docs/missions/launchpad', minutes: 15},
      {path: '/docs/learn/containers/process-image-container', minutes: 25},
      {path: '/docs/learn/containers/images-and-configuration', minutes: 25},
      {path: '/docs/learn/containers/networks-and-clients', minutes: 25},
      {path: '/docs/learn/containers/state-and-dependencies', minutes: 25},
      {path: '/docs/learn/containers/least-privilege', minutes: 25},
      {path: '/docs/launchpad', minutes: 35},
    ],
  },
  {
    id: 'ignition',
    badge: 'GO',
    title: 'Ignition · First Cluster',
    stageLabel: 'Ignition',
    status: 'runnable',
    statusText: 'Runnable lab',
    question: 'Which component does what to a Pod?',
    summary:
      'Stand up a local kind cluster, trace the API server, scheduler, controller-manager, and kubelet loop, and debug your first Pod failure.',
    tools: ['kind', 'kubectl', 'API Server', 'containerd'],
    briefingHref: '/docs/missions/ignition',
    walkthroughHref: '/docs/ignition',
    walkthroughLabel: 'Ignition walkthrough',
    lessons: [
      {path: '/docs/missions/ignition', minutes: 15},
      {path: '/docs/learn/cluster/why-orchestration', minutes: 20},
      {path: '/docs/learn/cluster/architecture', minutes: 25},
      {path: '/docs/learn/cluster/objects-and-api', minutes: 25},
      {path: '/docs/learn/cluster/pods', minutes: 30},
      {path: '/docs/learn/cluster/replicasets', minutes: 25},
      {path: '/docs/learn/cluster/deployments', minutes: 30},
      {path: '/docs/learn/cluster/controller-loop', minutes: 25},
      {path: '/docs/ignition', minutes: 30},
    ],
  },
  {
    id: 'stage-1',
    badge: '01',
    title: 'Liftoff · Workloads & Config',
    stageLabel: 'Stage 1 · Liftoff',
    status: 'runnable',
    statusText: 'Runnable lab',
    question: 'A Pod vanishes. Who replaces it?',
    summary:
      'Deploy Apollo Airlines on Deployments, ClusterIP Services, ConfigMaps, Secrets, ServiceAccounts, seed Jobs, and rolling updates—plus kubectl, k9s, and Headlamp.',
    tools: ['Deployments', 'Services', 'ConfigMaps', 'k9s', 'Headlamp'],
    briefingHref: '/docs/missions/liftoff',
    walkthroughHref: '/docs/stage-1',
    walkthroughLabel: 'Stage 1 walkthrough',
    lessons: [
      {path: '/docs/missions/liftoff', minutes: 15},
      {path: '/docs/learn/workloads/services-and-readiness', minutes: 25},
      {path: '/docs/learn/workloads/configmaps-and-secrets', minutes: 25},
      {path: '/docs/learn/workloads/workload-identity-and-namespaces', minutes: 20},
      {path: '/docs/learn/workloads/jobs-and-initialization', minutes: 25},
      {path: '/docs/learn/workloads/daemonsets-cronjobs-and-sidecars', minutes: 25},
      {path: '/docs/learn/workloads/rollouts-and-rollback', minutes: 25},
      {path: '/docs/learn/workloads/ephemeral-state', minutes: 20},
      {path: '/docs/stage-1', minutes: 40},
      {path: '/docs/flight-deck/kubectl-zero-to-hero', minutes: 30},
      {path: '/docs/flight-deck/contexts-and-clusters', minutes: 20},
      {path: '/docs/flight-deck/k9s', minutes: 20},
      {path: '/docs/flight-deck/headlamp', minutes: 20},
    ],
  },
  {
    id: 'stage-2',
    badge: '02',
    title: 'Guidance · Networking & Edge',
    stageLabel: 'Stage 2 · Guidance',
    status: 'runnable',
    statusText: 'Runnable lab',
    question: 'How does a request find a Pod whose IP changes?',
    summary:
      'Walk the progressive networking ladder: Pod CNI, EndpointSlices and kube-proxy, CoreDNS, NodePort, Traefik Ingress + TLS, MetalLB, and Envoy Gateway API.',
    tools: ['CNI', 'CoreDNS', 'MetalLB', 'Traefik', 'Envoy Gateway'],
    briefingHref: '/docs/missions/guidance',
    walkthroughHref: '/docs/stage-2',
    walkthroughLabel: 'Stage 2 walkthrough',
    lessons: [
      {path: '/docs/missions/guidance', minutes: 15},
      {path: '/docs/learn/networking/dns-and-namespaces', minutes: 25},
      {path: '/docs/learn/networking/nodeport', minutes: 20},
      {path: '/docs/learn/networking/ingress-and-tls', minutes: 25},
      {path: '/docs/learn/networking/metallb-and-loadbalancer', minutes: 25},
      {path: '/docs/learn/networking/gateway-api', minutes: 30},
      {path: '/docs/learn/networking/pod-network-and-cni', minutes: 25},
      {path: '/docs/learn/networking/service-control-and-data-paths', minutes: 30},
      {path: '/docs/stage-2', minutes: 45},
    ],
  },
  {
    id: 'stage-3',
    badge: '03',
    title: 'Mission Data · Storage & State',
    stageLabel: 'Stage 3 · Mission Data',
    status: 'runnable',
    statusText: 'Runnable lab',
    question: 'Which bytes survive Pod replacement?',
    summary:
      'Move PostgreSQL and Redis onto StatefulSets, headless Services, PVCs, local-path StorageClasses, idempotent seed Jobs, and pg_dump backups with honest loss boundaries.',
    tools: ['StatefulSets', 'PVCs', 'PostgreSQL', 'Redis AOF'],
    briefingHref: '/docs/missions/mission-data',
    walkthroughHref: '/docs/stage-3',
    walkthroughLabel: 'Stage 3 walkthrough',
    lessons: [
      {path: '/docs/missions/mission-data', minutes: 15},
      {path: '/docs/learn/storage/volume-lifetimes', minutes: 25},
      {path: '/docs/learn/storage/claims-and-provisioning', minutes: 25},
      {path: '/docs/learn/storage/statefulsets-and-headless-dns', minutes: 25},
      {path: '/docs/learn/storage/statefulset-storage-and-operations', minutes: 25},
      {path: '/docs/learn/storage/initialization-and-seeding', minutes: 25},
      {path: '/docs/learn/storage/recovery-boundaries', minutes: 25},
      {path: '/docs/stage-3', minutes: 40},
    ],
  },
  {
    id: 'stage-4',
    badge: '04',
    title: 'Flight Control · Reliability',
    stageLabel: 'Stage 4 · Flight Control',
    status: 'runnable',
    statusText: 'Runnable lab',
    question: 'How do Pods start, stop, and move safely?',
    summary:
      'Add startup/liveness/readiness probes, SIGTERM draining, requests/limits, LimitRange, ResourceQuota, PriorityClasses, topology spread, and PodDisruptionBudgets.',
    tools: ['Probes', 'ResourceQuota', 'PriorityClass', 'PDB'],
    briefingHref: '/docs/missions/flight-control',
    walkthroughHref: '/docs/stage-4',
    walkthroughLabel: 'Stage 4 walkthrough',
    lessons: [
      {path: '/docs/missions/flight-control', minutes: 15},
      {path: '/docs/learn/reliability/probes', minutes: 25},
      {path: '/docs/learn/reliability/termination-and-draining', minutes: 25},
      {path: '/docs/learn/reliability/requests-limits-and-pressure', minutes: 25},
      {path: '/docs/learn/reliability/scheduling', minutes: 25},
      {path: '/docs/learn/reliability/priority-and-spreading', minutes: 25},
      {path: '/docs/learn/reliability/disruption-budgets', minutes: 25},
      {path: '/docs/learn/reliability/distroless-debugging', minutes: 25},
      {path: '/docs/stage-4', minutes: 45},
    ],
  },
  {
    id: 'stage-5',
    badge: '05',
    title: 'Payload Integration · Helm & GitOps',
    stageLabel: 'Stage 5 · Payload Integration',
    status: 'runnable',
    statusText: 'Runnable lab',
    question: 'How do we ship and roll back a change?',
    summary:
      'Package Apollo Airlines with Helm charts, compare against Kustomize overlays, verify Trivy-gated GHCR CI builds, and reconcile GitOps deployments with Argo CD.',
    tools: ['Helm', 'Kustomize', 'Argo CD', 'GitHub Actions', 'Trivy'],
    briefingHref: '/docs/missions/payload-integration',
    walkthroughHref: '/docs/stage-5',
    walkthroughLabel: 'Stage 5 walkthrough',
    lessons: [
      {path: '/docs/missions/payload-integration', minutes: 15},
      {path: '/docs/learn/delivery/rendering-and-helm', minutes: 30},
      {path: '/docs/learn/delivery/kustomize-comparison', minutes: 25},
      {path: '/docs/learn/delivery/ci-and-image-delivery', minutes: 25},
      {path: '/docs/learn/delivery/gitops-and-ownership', minutes: 30},
      {path: '/docs/learn/delivery/crds-operators-and-finalizers', minutes: 25},
      {path: '/docs/learn/delivery/promotion-and-rollback', minutes: 25},
      {path: '/docs/stage-5', minutes: 45},
    ],
  },
  {
    id: 'stage-6',
    badge: '06',
    title: 'Mission Operations · Observability',
    stageLabel: 'Stage 6 · Mission Operations',
    status: 'runnable',
    statusText: 'Runnable lab',
    question: 'Booking is slow. Which signal explains it?',
    summary:
      'Instrument services with OpenTelemetry, collect metrics with Prometheus, ship logs via Grafana Alloy & Loki, trace spans in Tempo, and wire Alertmanager SLOs.',
    tools: ['Prometheus', 'OpenTelemetry', 'Grafana', 'Loki', 'Tempo'],
    briefingHref: '/docs/missions/mission-operations',
    walkthroughHref: '/docs/stage-6',
    walkthroughLabel: 'Stage 6 walkthrough',
    lessons: [
      {path: '/docs/missions/mission-operations', minutes: 15},
      {path: '/docs/learn/observability/signals-and-metrics', minutes: 25},
      {path: '/docs/learn/observability/instrumenting-services', minutes: 25},
      {path: '/docs/learn/observability/discovery-and-collection', minutes: 25},
      {path: '/docs/learn/observability/queries-alerts-and-objectives', minutes: 30},
      {path: '/docs/learn/observability/logs', minutes: 25},
      {path: '/docs/learn/observability/traces', minutes: 25},
      {path: '/docs/learn/observability/correlating-a-booking', minutes: 30},
      {path: '/docs/stage-6', minutes: 45},
    ],
  },
  {
    id: 'stage-7',
    badge: '07',
    title: 'Orbital Maneuvering · Scaling',
    stageLabel: 'Stage 7 · Orbital Maneuvering',
    status: 'runnable',
    statusText: 'Runnable lab',
    question: 'Load grows. Which change helps?',
    summary:
      'Establish a k6 latency baseline, eliminate redundant work with Redis cache-aside, autoscale with HPA, and right-size resource tiers using VPA recommendations.',
    tools: ['k6', 'Redis Cache', 'HPA', 'VPA', 'Metrics Server'],
    briefingHref: '/docs/missions/orbital-maneuvering',
    walkthroughHref: '/docs/stage-7',
    walkthroughLabel: 'Stage 7 walkthrough',
    lessons: [
      {path: '/docs/missions/orbital-maneuvering', minutes: 15},
      {path: '/docs/learn/scaling/measurement-baseline', minutes: 25},
      {path: '/docs/learn/scaling/cache-aside', minutes: 25},
      {path: '/docs/learn/scaling/hpa', minutes: 25},
      {path: '/docs/learn/scaling/vpa-and-capacity', minutes: 25},
      {path: '/docs/learn/scaling/node-autoscaling-and-finops', minutes: 25},
      {path: '/docs/stage-7', minutes: 40},
    ],
  },
  {
    id: 'stage-8',
    badge: '08',
    title: 'Command Module · Security',
    stageLabel: 'Stage 8 · Command Module (Planned)',
    status: 'planned',
    statusText: 'Planned rebuild',
    question: 'Who can act, reach, and read?',
    summary:
      'Planned clean security rebuild covering RBAC, Pod Security Admission, enforced Calico NetworkPolicies, Vault + ESO + Reloader secret rotation, Kyverno, and Cosign.',
    tools: ['RBAC', 'Calico', 'Vault & ESO', 'Kyverno', 'Cosign'],
    briefingHref: '/docs/missions/command-module',
    walkthroughHref: '/docs/stage-8',
    walkthroughLabel: 'Stage 8 plan',
    lessons: [
      {path: '/docs/missions/command-module', minutes: 15},
      {path: '/docs/learn/security/identity-and-authorization', minutes: 25},
      {path: '/docs/learn/security/admission-and-runtime', minutes: 25},
      {path: '/docs/learn/security/network-policy', minutes: 25},
      {path: '/docs/learn/security/secrets-and-supply-chain', minutes: 25},
      {path: '/docs/stage-8', minutes: 20},
    ],
  },
  {
    id: 'stage-9',
    badge: '09',
    title: 'Lunar Orbit · Cloud & EKS',
    stageLabel: 'Stage 9 · Lunar Orbit (Planned)',
    status: 'planned',
    statusText: 'Planned capstone',
    question: 'What changes on managed cloud?',
    summary:
      'Planned AWS/EKS capstone covering Terraform infrastructure, EBS CSI, Pod Identity, AWS Load Balancer Controller, Cluster Autoscaler, and Velero backup/restore.',
    tools: ['Terraform', 'Amazon EKS', 'EBS CSI', 'Velero'],
    briefingHref: '/docs/missions/lunar-orbit',
    walkthroughHref: '/docs/stage-9',
    walkthroughLabel: 'Stage 9 plan',
    lessons: [
      {path: '/docs/missions/lunar-orbit', minutes: 15},
      {path: '/docs/learn/cloud/local-to-cloud', minutes: 25},
      {path: '/docs/learn/cloud/infrastructure-and-ownership', minutes: 25},
      {path: '/docs/learn/cloud/topology-scaling-and-upgrades', minutes: 25},
      {path: '/docs/learn/cloud/backup-restore-and-teardown', minutes: 25},
      {path: '/docs/stage-9', minutes: 20},
      {path: '/docs/eks', minutes: 20},
    ],
  },
  {
    id: 'capstone',
    badge: 'END',
    title: 'Capstone · End-to-End Booking',
    stageLabel: 'Capstone',
    status: 'runnable',
    statusText: 'Synthesis',
    question: 'Trace one booking through everything.',
    summary:
      'Connect every layer from DNS and Gateway routing through PostgreSQL persistence, Prometheus metrics, OTel traces, and autoscaling in one end-to-end walkthrough.',
    tools: ['End-to-End Trace', 'Architecture Defense'],
    briefingHref: '/docs/learn/capstone/a-booking-through-kubernetes',
    walkthroughHref: '/docs/capstone',
    walkthroughLabel: 'Capstone challenge',
    lessons: [
      {path: '/docs/learn/capstone/a-booking-through-kubernetes', minutes: 30},
      {path: '/docs/capstone', minutes: 35},
      {path: '/docs/capstone-incident', minutes: 35},
    ],
  },
  {
    id: 'beyond',
    badge: '10–11',
    title: 'Mission Extensions & Mars',
    stageLabel: 'Stages 10–11 · Optional',
    status: 'partial',
    statusText: '2 Live + Planned',
    question: 'Where do platform teams go next?',
    summary:
      'Optional deep-dive tracks: CloudNativePG and Falco runtime security are runnable today; Linkerd, Argo Rollouts, KEDA, Kubecost, and operator authoring are planned.',
    tools: ['CloudNativePG', 'Falco', 'Linkerd', 'KEDA'],
    briefingHref: '/docs/stage-10',
    walkthroughHref: '/docs/stage-11',
    walkthroughLabel: 'Towards Mars (Stage 11)',
    lessons: [
      {path: '/docs/stage-10', minutes: 15},
      {path: '/docs/labs/cloudnativepg', minutes: 35},
      {path: '/docs/labs/falco', minutes: 35},
      {path: '/docs/stage-11', minutes: 15},
    ],
  },
];

const EXTRA_LESSONS: LessonEntry[] = [
  {path: '/docs/start/prerequisites', stageId: 'start', stageLabel: 'Mission Briefing', minutes: 10},
  {path: '/docs/start/how-to-use-this-course', stageId: 'start', stageLabel: 'Mission Briefing', minutes: 10},
  {path: '/docs/start/terminal-git-and-yaml', stageId: 'start', stageLabel: 'Mission Briefing', minutes: 20},
  {path: '/docs/start/apollo-airlines', stageId: 'start', stageLabel: 'Mission Briefing', minutes: 15},
  {path: '/docs/labs/setup', stageId: 'labs', stageLabel: 'Flight Kit', minutes: 20},
  {path: '/docs/labs/local-access', stageId: 'labs', stageLabel: 'Flight Kit', minutes: 15},
];

export const COURSE_LESSONS: LessonEntry[] = [
  ...EXTRA_LESSONS,
  ...COURSE_STAGES.flatMap((stage) =>
    stage.lessons.map((lesson) => ({
      path: lesson.path,
      stageId: stage.id,
      stageLabel: stage.stageLabel,
      minutes: lesson.minutes,
    })),
  ),
];

const LESSON_MAP = new Map<string, LessonEntry>(
  COURSE_LESSONS.map((entry) => [normalizeDocPath(entry.path), entry]),
);

const STORAGE_KEY = 'apollo11.completedLessons.v1';
const CHANGE_EVENT = 'apollo11-progress-change';

export function normalizeDocPath(path: string): string {
  if (!path) {
    return '/';
  }
  const clean = path.split('#')[0].split('?')[0];
  if (clean.length > 1 && clean.endsWith('/')) {
    return clean.slice(0, -1);
  }
  return clean;
}

export function findLessonMeta(path: string): LessonEntry | undefined {
  return LESSON_MAP.get(normalizeDocPath(path));
}

function readStoredLessons(): string[] {
  if (typeof window === 'undefined') {
    return [];
  }
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      return [];
    }
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string').map(normalizeDocPath)
      : [];
  } catch {
    return [];
  }
}

function writeStoredLessons(paths: string[]): void {
  if (typeof window === 'undefined') {
    return;
  }
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(paths));
    window.dispatchEvent(new CustomEvent(CHANGE_EVENT));
  } catch {
    // Ignore quota or storage restriction errors cleanly.
  }
}

export function useLessonProgress() {
  const [completed, setCompleted] = useState<string[]>([]);

  useEffect(() => {
    const sync = () => setCompleted(readStoredLessons());
    sync();
    window.addEventListener(CHANGE_EVENT, sync);
    window.addEventListener('storage', sync);
    return () => {
      window.removeEventListener(CHANGE_EVENT, sync);
      window.removeEventListener('storage', sync);
    };
  }, []);

  const isCompleted = useCallback(
    (path: string) => completed.includes(normalizeDocPath(path)),
    [completed],
  );

  const toggleLesson = useCallback((path: string) => {
    const normalized = normalizeDocPath(path);
    const current = readStoredLessons();
    const next = current.includes(normalized)
      ? current.filter((item) => item !== normalized)
      : [...current, normalized];
    setCompleted(next);
    writeStoredLessons(next);
  }, []);

  const resetProgress = useCallback(() => {
    setCompleted([]);
    writeStoredLessons([]);
  }, []);

  const getStageStats = useCallback(
    (stageId: string) => {
      const stage = COURSE_STAGES.find((item) => item.id === stageId);
      if (!stage) {
        return {done: 0, total: 0};
      }
      const total = stage.lessons.length;
      const done = stage.lessons.filter((lesson) =>
        completed.includes(normalizeDocPath(lesson.path)),
      ).length;
      return {done, total};
    },
    [completed],
  );

  const totalLessons = COURSE_LESSONS.length;
  const totalDone = COURSE_LESSONS.filter((lesson) =>
    completed.includes(normalizeDocPath(lesson.path)),
  ).length;

  return {
    completed,
    isCompleted,
    toggleLesson,
    resetProgress,
    getStageStats,
    totalDone,
    totalLessons,
  };
}

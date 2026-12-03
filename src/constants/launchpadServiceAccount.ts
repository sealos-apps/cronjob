import type { V1PolicyRule } from '@kubernetes/client-node';

export const LAUNCHPAD_CRONJOB_SERVICE_ACCOUNT = 'sealos-cronjob-launchpad';
export const LAUNCHPAD_CRONJOB_ROLE = 'sealos-cronjob-launchpad';
export const LAUNCHPAD_CRONJOB_ROLE_BINDING = 'sealos-cronjob-launchpad';
export const LAUNCHPAD_CRONJOB_MANAGED_BY_LABEL = 'sealos-cronjob';

export const LAUNCHPAD_CRONJOB_ROLE_RULES: V1PolicyRule[] = [
  {
    apiGroups: ['apps'],
    resources: ['deployments', 'statefulsets'],
    verbs: ['get', 'list', 'update', 'patch']
  },
  {
    apiGroups: ['autoscaling'],
    resources: ['horizontalpodautoscalers'],
    verbs: ['get', 'list', 'create', 'update', 'patch', 'delete']
  },
  {
    apiGroups: ['networking.k8s.io'],
    resources: ['ingresses'],
    verbs: ['get', 'list', 'patch']
  }
];

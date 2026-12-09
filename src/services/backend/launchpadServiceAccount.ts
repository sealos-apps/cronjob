import {
  LAUNCHPAD_CRONJOB_MANAGED_BY_LABEL,
  LAUNCHPAD_CRONJOB_ROLE,
  LAUNCHPAD_CRONJOB_ROLE_BINDING,
  LAUNCHPAD_CRONJOB_ROLE_RULES,
  LAUNCHPAD_CRONJOB_SERVICE_ACCOUNT
} from '@/constants/launchpadServiceAccount';
import type * as k8s from '@kubernetes/client-node';
import yaml from 'js-yaml';

type RBACClients = {
  k8sCore: Pick<
    k8s.CoreV1Api,
    'readNamespacedServiceAccount' | 'createNamespacedServiceAccount'
  >;
  k8sAuth: Pick<
    k8s.RbacAuthorizationV1Api,
    | 'readNamespacedRole'
    | 'createNamespacedRole'
    | 'replaceNamespacedRole'
    | 'readNamespacedRoleBinding'
    | 'createNamespacedRoleBinding'
    | 'replaceNamespacedRoleBinding'
    | 'deleteNamespacedRoleBinding'
  >;
  namespace: string;
};

function getK8sStatusCode(err: unknown): number | undefined {
  const e = err as {
    statusCode?: unknown;
    code?: unknown;
    response?: { statusCode?: unknown; body?: { code?: unknown } };
    body?: { code?: unknown };
  };
  for (const candidate of [
    e?.statusCode,
    e?.response?.statusCode,
    e?.body?.code,
    e?.response?.body?.code,
    e?.code
  ]) {
    if (typeof candidate === 'number') return candidate;
  }
  return undefined;
}

function normalizeRules(rules: k8s.V1PolicyRule[] = []) {
  return rules.map((r) => ({
    apiGroups: [...(r.apiGroups || [])],
    resources: [...(r.resources || [])],
    verbs: [...(r.verbs || [])],
    ...(r.resourceNames?.length ? { resourceNames: [...r.resourceNames] } : {}),
    ...(r.nonResourceURLs?.length ? { nonResourceURLs: [...r.nonResourceURLs] } : {})
  }));
}

function rolesMatch(existing: k8s.V1PolicyRule[] | undefined, desired: k8s.V1PolicyRule[]): boolean {
  return JSON.stringify(normalizeRules(existing)) === JSON.stringify(normalizeRules(desired));
}

function subjectsMatch(
  existing: k8s.V1Subject[] | undefined,
  desired: k8s.V1Subject[]
): boolean {
  const norm = (items: k8s.V1Subject[] = []) =>
    items.map((s) => ({
      kind: s.kind,
      name: s.name,
      namespace: s.namespace || ''
    }));
  return JSON.stringify(norm(existing)) === JSON.stringify(norm(desired));
}

function roleRefMatches(existing: k8s.V1RoleRef | undefined, desired: k8s.V1RoleRef): boolean {
  return (
    existing?.apiGroup === desired.apiGroup &&
    existing?.kind === desired.kind &&
    existing?.name === desired.name
  );
}

/** Determine whether any CronJob document in `yamlList` references the dedicated launchpad SA. */
export function yamlNeedsLaunchpadServiceAccount(yamlList: string[]): boolean {
  for (const item of yamlList) {
    try {
      const docs = yaml.loadAll(item) as Array<k8s.V1CronJob | null | undefined>;
      for (const doc of docs) {
        if (
          doc?.kind === 'CronJob' &&
          doc?.spec?.jobTemplate?.spec?.template?.spec?.serviceAccountName ===
            LAUNCHPAD_CRONJOB_SERVICE_ACCOUNT
        ) {
          return true;
        }
      }
    } catch {
      // Ignore invalid YAML here so applyYamlList handles normal validation errors.
    }
  }
  return false;
}

async function ensureServiceAccount(k8sCore: RBACClients['k8sCore'], namespace: string) {
  try {
    await k8sCore.readNamespacedServiceAccount(LAUNCHPAD_CRONJOB_SERVICE_ACCOUNT, namespace);
    return;
  } catch (err) {
    if (getK8sStatusCode(err) !== 404) throw err;
  }

  try {
    await k8sCore.createNamespacedServiceAccount(namespace, {
      apiVersion: 'v1',
      kind: 'ServiceAccount',
      metadata: {
        name: LAUNCHPAD_CRONJOB_SERVICE_ACCOUNT,
        namespace,
        labels: {
          'app.kubernetes.io/managed-by': LAUNCHPAD_CRONJOB_MANAGED_BY_LABEL
        }
      }
    });
  } catch (err) {
    if (getK8sStatusCode(err) !== 409) throw err;
  }
}

async function ensureRole(k8sAuth: RBACClients['k8sAuth'], namespace: string) {
  const desiredRole: k8s.V1Role = {
    apiVersion: 'rbac.authorization.k8s.io/v1',
    kind: 'Role',
    metadata: {
      name: LAUNCHPAD_CRONJOB_ROLE,
      namespace,
      labels: {
        'app.kubernetes.io/managed-by': LAUNCHPAD_CRONJOB_MANAGED_BY_LABEL
      }
    },
    rules: LAUNCHPAD_CRONJOB_ROLE_RULES
  };

  let existing: k8s.V1Role | undefined;
  try {
    existing = (await k8sAuth.readNamespacedRole(LAUNCHPAD_CRONJOB_ROLE, namespace)).body;
  } catch (err) {
    if (getK8sStatusCode(err) !== 404) throw err;
  }

  if (!existing) {
    try {
      await k8sAuth.createNamespacedRole(namespace, desiredRole);
      return;
    } catch (err) {
      if (getK8sStatusCode(err) !== 409) throw err;
      existing = (await k8sAuth.readNamespacedRole(LAUNCHPAD_CRONJOB_ROLE, namespace)).body;
    }
  }

  if (existing && !rolesMatch(existing.rules, LAUNCHPAD_CRONJOB_ROLE_RULES)) {
    try {
      await k8sAuth.replaceNamespacedRole(LAUNCHPAD_CRONJOB_ROLE, namespace, {
        ...existing,
        metadata: {
          ...existing.metadata,
          labels: {
            ...existing.metadata?.labels,
            'app.kubernetes.io/managed-by': LAUNCHPAD_CRONJOB_MANAGED_BY_LABEL
          }
        },
        rules: LAUNCHPAD_CRONJOB_ROLE_RULES
      });
    } catch (err) {
      if (getK8sStatusCode(err) !== 409) throw err;
      const latest = (await k8sAuth.readNamespacedRole(LAUNCHPAD_CRONJOB_ROLE, namespace)).body;
      if (!rolesMatch(latest.rules, LAUNCHPAD_CRONJOB_ROLE_RULES)) {
        await k8sAuth.replaceNamespacedRole(LAUNCHPAD_CRONJOB_ROLE, namespace, {
          ...latest,
          metadata: {
            ...latest.metadata,
            labels: {
              ...latest.metadata?.labels,
              'app.kubernetes.io/managed-by': LAUNCHPAD_CRONJOB_MANAGED_BY_LABEL
            }
          },
          rules: LAUNCHPAD_CRONJOB_ROLE_RULES
        });
      }
    }
  }
}

async function ensureRoleBinding(k8sAuth: RBACClients['k8sAuth'], namespace: string) {
  const desiredRoleRef: k8s.V1RoleRef = {
    apiGroup: 'rbac.authorization.k8s.io',
    kind: 'Role',
    name: LAUNCHPAD_CRONJOB_ROLE
  };
  const desiredSubjects: k8s.V1Subject[] = [
    {
      kind: 'ServiceAccount',
      name: LAUNCHPAD_CRONJOB_SERVICE_ACCOUNT,
      namespace
    }
  ];
  const desiredBinding: k8s.V1RoleBinding = {
    apiVersion: 'rbac.authorization.k8s.io/v1',
    kind: 'RoleBinding',
    metadata: {
      name: LAUNCHPAD_CRONJOB_ROLE_BINDING,
      namespace,
      labels: {
        'app.kubernetes.io/managed-by': LAUNCHPAD_CRONJOB_MANAGED_BY_LABEL
      }
    },
    roleRef: desiredRoleRef,
    subjects: desiredSubjects
  };

  let existing: k8s.V1RoleBinding | undefined;
  try {
    existing = (await k8sAuth.readNamespacedRoleBinding(LAUNCHPAD_CRONJOB_ROLE_BINDING, namespace))
      .body;
  } catch (err) {
    if (getK8sStatusCode(err) !== 404) throw err;
  }

  if (!existing) {
    try {
      await k8sAuth.createNamespacedRoleBinding(namespace, desiredBinding);
      return;
    } catch (err) {
      if (getK8sStatusCode(err) !== 409) throw err;
      existing = (await k8sAuth.readNamespacedRoleBinding(LAUNCHPAD_CRONJOB_ROLE_BINDING, namespace))
        .body;
    }
  }

  if (!existing) return;

  if (!roleRefMatches(existing.roleRef, desiredRoleRef)) {
    try {
      await k8sAuth.deleteNamespacedRoleBinding(LAUNCHPAD_CRONJOB_ROLE_BINDING, namespace);
    } catch (err) {
      if (getK8sStatusCode(err) !== 404) throw err;
    }
    try {
      await k8sAuth.createNamespacedRoleBinding(namespace, desiredBinding);
    } catch (err) {
      if (getK8sStatusCode(err) !== 409) throw err;
    }
    return;
  }

  if (!subjectsMatch(existing.subjects, desiredSubjects)) {
    await k8sAuth.replaceNamespacedRoleBinding(LAUNCHPAD_CRONJOB_ROLE_BINDING, namespace, {
      ...existing,
      metadata: {
        ...existing.metadata,
        labels: {
          ...existing.metadata?.labels,
          'app.kubernetes.io/managed-by': LAUNCHPAD_CRONJOB_MANAGED_BY_LABEL
        }
      },
      subjects: desiredSubjects
    });
  }
}

/**
 * Idempotently ensures the low-privilege `sealos-cronjob-launchpad` ServiceAccount,
 * Role, and RoleBinding exist and match the minimal required permissions in `namespace`.
 */
export async function ensureLaunchpadCronJobRBAC({ k8sCore, k8sAuth, namespace }: RBACClients) {
  await ensureServiceAccount(k8sCore, namespace);
  await ensureRole(k8sAuth, namespace);
  await ensureRoleBinding(k8sAuth, namespace);
}

import { describe, expect, it, vi } from 'vitest';
import {
  LAUNCHPAD_CRONJOB_ROLE,
  LAUNCHPAD_CRONJOB_ROLE_BINDING,
  LAUNCHPAD_CRONJOB_ROLE_RULES,
  LAUNCHPAD_CRONJOB_SERVICE_ACCOUNT
} from '@/constants/launchpadServiceAccount';
import {
  ensureLaunchpadCronJobRBAC,
  yamlNeedsLaunchpadServiceAccount
} from '@/services/backend/launchpadServiceAccount';

const notFound = () => Object.assign(new Error('not found'), { statusCode: 404 });
const conflict = () => Object.assign(new Error('already exists'), { statusCode: 409 });

describe('yamlNeedsLaunchpadServiceAccount', () => {
  it('returns true only when a CronJob references the dedicated launchpad ServiceAccount', () => {
    const launchpadYaml = `
apiVersion: batch/v1
kind: CronJob
metadata:
  name: scale-app
spec:
  jobTemplate:
    spec:
      template:
        spec:
          serviceAccountName: ${LAUNCHPAD_CRONJOB_SERVICE_ACCOUNT}
`;
    const urlYaml = `
apiVersion: batch/v1
kind: CronJob
metadata:
  name: ping-url
spec:
  jobTemplate:
    spec:
      template:
        spec:
          serviceAccountName: default
`;
    expect(yamlNeedsLaunchpadServiceAccount([launchpadYaml])).toBe(true);
    expect(yamlNeedsLaunchpadServiceAccount([urlYaml])).toBe(false);
    expect(yamlNeedsLaunchpadServiceAccount(['kind: Deployment\nmetadata:\n  name: d\n'])).toBe(false);
    expect(yamlNeedsLaunchpadServiceAccount(['not: [valid: yaml'])).toBe(false);
  });
});

describe('ensureLaunchpadCronJobRBAC', () => {
  const createClients = () => ({
    k8sCore: {
      readNamespacedServiceAccount: vi.fn(),
      createNamespacedServiceAccount: vi.fn()
    },
    k8sAuth: {
      readNamespacedRole: vi.fn(),
      createNamespacedRole: vi.fn(),
      replaceNamespacedRole: vi.fn(),
      readNamespacedRoleBinding: vi.fn(),
      createNamespacedRoleBinding: vi.fn(),
      replaceNamespacedRoleBinding: vi.fn(),
      deleteNamespacedRoleBinding: vi.fn()
    }
  });

  it('creates ServiceAccount, minimal Role, and RoleBinding on 404', async () => {
    const clients = createClients();
    clients.k8sCore.readNamespacedServiceAccount.mockRejectedValue(notFound());
    clients.k8sCore.createNamespacedServiceAccount.mockResolvedValue({ body: {} });
    clients.k8sAuth.readNamespacedRole.mockRejectedValue(notFound());
    clients.k8sAuth.createNamespacedRole.mockResolvedValue({ body: {} });
    clients.k8sAuth.readNamespacedRoleBinding.mockRejectedValue(notFound());
    clients.k8sAuth.createNamespacedRoleBinding.mockResolvedValue({ body: {} });

    await ensureLaunchpadCronJobRBAC({ ...clients, namespace: 'ns-alice' });

    expect(clients.k8sCore.createNamespacedServiceAccount).toHaveBeenCalledWith(
      'ns-alice',
      expect.objectContaining({
        metadata: expect.objectContaining({ name: LAUNCHPAD_CRONJOB_SERVICE_ACCOUNT })
      })
    );
    expect(clients.k8sAuth.createNamespacedRole).toHaveBeenCalledWith(
      'ns-alice',
      expect.objectContaining({
        metadata: expect.objectContaining({ name: LAUNCHPAD_CRONJOB_ROLE }),
        rules: LAUNCHPAD_CRONJOB_ROLE_RULES
      })
    );
    expect(clients.k8sAuth.createNamespacedRoleBinding).toHaveBeenCalledWith(
      'ns-alice',
      expect.objectContaining({
        metadata: expect.objectContaining({ name: LAUNCHPAD_CRONJOB_ROLE_BINDING }),
        roleRef: {
          apiGroup: 'rbac.authorization.k8s.io',
          kind: 'Role',
          name: LAUNCHPAD_CRONJOB_ROLE
        },
        subjects: [
          {
            kind: 'ServiceAccount',
            name: LAUNCHPAD_CRONJOB_SERVICE_ACCOUNT,
            namespace: 'ns-alice'
          }
        ]
      })
    );
  });

  it('is an idempotent no-op when existing RBAC matches', async () => {
    const clients = createClients();
    clients.k8sCore.readNamespacedServiceAccount.mockResolvedValue({ body: {} });
    clients.k8sAuth.readNamespacedRole.mockResolvedValue({
      body: { metadata: { name: LAUNCHPAD_CRONJOB_ROLE }, rules: LAUNCHPAD_CRONJOB_ROLE_RULES }
    });
    clients.k8sAuth.readNamespacedRoleBinding.mockResolvedValue({
      body: {
        metadata: { name: LAUNCHPAD_CRONJOB_ROLE_BINDING },
        roleRef: {
          apiGroup: 'rbac.authorization.k8s.io',
          kind: 'Role',
          name: LAUNCHPAD_CRONJOB_ROLE
        },
        subjects: [
          {
            kind: 'ServiceAccount',
            name: LAUNCHPAD_CRONJOB_SERVICE_ACCOUNT,
            namespace: 'ns-alice'
          }
        ]
      }
    });

    await ensureLaunchpadCronJobRBAC({ ...clients, namespace: 'ns-alice' });

    expect(clients.k8sCore.createNamespacedServiceAccount).not.toHaveBeenCalled();
    expect(clients.k8sAuth.createNamespacedRole).not.toHaveBeenCalled();
    expect(clients.k8sAuth.replaceNamespacedRole).not.toHaveBeenCalled();
    expect(clients.k8sAuth.createNamespacedRoleBinding).not.toHaveBeenCalled();
    expect(clients.k8sAuth.replaceNamespacedRoleBinding).not.toHaveBeenCalled();
  });

  it('repairs drifted Role rules and RoleBinding subjects, and recreates RoleBinding on roleRef drift', async () => {
    const clients = createClients();
    clients.k8sCore.readNamespacedServiceAccount.mockResolvedValue({ body: {} });
    clients.k8sAuth.readNamespacedRole.mockResolvedValue({
      body: { metadata: { name: LAUNCHPAD_CRONJOB_ROLE, resourceVersion: '42' }, rules: [] }
    });
    clients.k8sAuth.replaceNamespacedRole.mockResolvedValue({ body: {} });
    clients.k8sAuth.readNamespacedRoleBinding.mockResolvedValue({
      body: {
        metadata: { name: LAUNCHPAD_CRONJOB_ROLE_BINDING, resourceVersion: '7' },
        roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'Role', name: 'wrong-role' },
        subjects: []
      }
    });
    clients.k8sAuth.deleteNamespacedRoleBinding.mockResolvedValue({ body: {} });
    clients.k8sAuth.createNamespacedRoleBinding.mockResolvedValue({ body: {} });

    await ensureLaunchpadCronJobRBAC({ ...clients, namespace: 'ns-alice' });

    expect(clients.k8sAuth.replaceNamespacedRole).toHaveBeenCalledWith(
      LAUNCHPAD_CRONJOB_ROLE,
      'ns-alice',
      expect.objectContaining({
        metadata: expect.objectContaining({ resourceVersion: '42' }),
        rules: LAUNCHPAD_CRONJOB_ROLE_RULES
      })
    );
    expect(clients.k8sAuth.deleteNamespacedRoleBinding).toHaveBeenCalledWith(
      LAUNCHPAD_CRONJOB_ROLE_BINDING,
      'ns-alice'
    );
    expect(clients.k8sAuth.createNamespacedRoleBinding).toHaveBeenCalled();

    // Subjects-only drift updates in place
    clients.k8sAuth.deleteNamespacedRoleBinding.mockClear();
    clients.k8sAuth.readNamespacedRoleBinding.mockResolvedValue({
      body: {
        metadata: { name: LAUNCHPAD_CRONJOB_ROLE_BINDING, resourceVersion: '8' },
        roleRef: {
          apiGroup: 'rbac.authorization.k8s.io',
          kind: 'Role',
          name: LAUNCHPAD_CRONJOB_ROLE
        },
        subjects: []
      }
    });
    clients.k8sAuth.replaceNamespacedRoleBinding.mockResolvedValue({ body: {} });

    await ensureLaunchpadCronJobRBAC({ ...clients, namespace: 'ns-alice' });
    expect(clients.k8sAuth.deleteNamespacedRoleBinding).not.toHaveBeenCalled();
    expect(clients.k8sAuth.replaceNamespacedRoleBinding).toHaveBeenCalledWith(
      LAUNCHPAD_CRONJOB_ROLE_BINDING,
      'ns-alice',
      expect.objectContaining({
        metadata: expect.objectContaining({ resourceVersion: '8' }),
        subjects: [
          {
            kind: 'ServiceAccount',
            name: LAUNCHPAD_CRONJOB_SERVICE_ACCOUNT,
            namespace: 'ns-alice'
          }
        ]
      })
    );
  });

  it('tolerates 409 AlreadyExists during concurrent creation', async () => {
    const clients = createClients();
    clients.k8sCore.readNamespacedServiceAccount.mockRejectedValue(notFound());
    clients.k8sCore.createNamespacedServiceAccount.mockRejectedValue(conflict());
    clients.k8sAuth.readNamespacedRole
      .mockRejectedValueOnce(notFound())
      .mockResolvedValueOnce({
        body: { metadata: { name: LAUNCHPAD_CRONJOB_ROLE }, rules: LAUNCHPAD_CRONJOB_ROLE_RULES }
      });
    clients.k8sAuth.createNamespacedRole.mockRejectedValue(conflict());
    clients.k8sAuth.readNamespacedRoleBinding
      .mockRejectedValueOnce(notFound())
      .mockResolvedValueOnce({
        body: {
          metadata: { name: LAUNCHPAD_CRONJOB_ROLE_BINDING },
          roleRef: {
            apiGroup: 'rbac.authorization.k8s.io',
            kind: 'Role',
            name: LAUNCHPAD_CRONJOB_ROLE
          },
          subjects: [
            {
              kind: 'ServiceAccount',
              name: LAUNCHPAD_CRONJOB_SERVICE_ACCOUNT,
              namespace: 'ns-alice'
            }
          ]
        }
      });
    clients.k8sAuth.createNamespacedRoleBinding.mockRejectedValue(conflict());

    await expect(
      ensureLaunchpadCronJobRBAC({ ...clients, namespace: 'ns-alice' })
    ).resolves.toBeUndefined();
  });
});

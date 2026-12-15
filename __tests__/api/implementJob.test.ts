const mocks = vi.hoisted(() => ({
  authSession: vi.fn(),
  getK8s: vi.fn(),
  ensureLaunchpadCronJobRBAC: vi.fn()
}));

vi.mock('@/services/backend/auth', () => ({
  authSession: mocks.authSession
}));

vi.mock('@/services/backend/kubernetes', () => ({
  getK8s: mocks.getK8s
}));

vi.mock('@/services/backend/launchpadServiceAccount', () => ({
  ensureLaunchpadCronJobRBAC: mocks.ensureLaunchpadCronJobRBAC
}));

import handler from '@/pages/api/cronjob/implementJob';
import { LAUNCHPAD_CRONJOB_SERVICE_ACCOUNT } from '@/constants/launchpadServiceAccount';

describe('/api/cronjob/implementJob', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('ensures launchpad RBAC before instantiating a manual Job for launchpad CronJobs', async () => {
    const order: string[] = [];
    const readNamespacedCronJob = vi.fn().mockResolvedValue({
      body: {
        metadata: {
          name: 'scale-app',
          uid: 'cronjob-scale-app'
        },
        spec: {
          jobTemplate: {
            spec: {
              template: {
                spec: {
                  serviceAccountName: LAUNCHPAD_CRONJOB_SERVICE_ACCOUNT
                }
              }
            }
          }
        }
      }
    });
    const createNamespacedJob = vi.fn().mockImplementation(async () => {
      order.push('createNamespacedJob');
      return { body: { metadata: { name: 'scale-manual' } } };
    });
    mocks.ensureLaunchpadCronJobRBAC.mockImplementation(async () => {
      order.push('ensureLaunchpadCronJobRBAC');
    });

    mocks.authSession.mockResolvedValue('kc');
    mocks.getK8s.mockResolvedValue({
      namespace: 'ns-alice',
      k8sBatch: { readNamespacedCronJob, createNamespacedJob },
      k8sCore: {},
      k8sAuth: {}
    });

    const res = { json: vi.fn() };
    await handler({ body: { jobName: 'scale-app' } } as any, res as any);

    expect(order).toEqual(['ensureLaunchpadCronJobRBAC', 'createNamespacedJob']);
    expect(createNamespacedJob).toHaveBeenCalledWith(
      'ns-alice',
      expect.objectContaining({
        metadata: expect.objectContaining({
          ownerReferences: [
            {
              apiVersion: 'batch/v1',
              kind: 'CronJob',
              name: 'scale-app',
              uid: 'cronjob-scale-app'
            }
          ]
        })
      })
    );
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 200 }));
  });

  it('does not create a manual Job when the CronJob UID is missing', async () => {
    const readNamespacedCronJob = vi.fn().mockResolvedValue({
      body: {
        metadata: {
          name: 'scale-app'
        },
        spec: {}
      }
    });
    const createNamespacedJob = vi.fn();

    mocks.authSession.mockResolvedValue('kc');
    mocks.getK8s.mockResolvedValue({
      namespace: 'ns-alice',
      k8sBatch: { readNamespacedCronJob, createNamespacedJob },
      k8sCore: {},
      k8sAuth: {}
    });

    const res = { json: vi.fn() };
    await handler({ body: { jobName: 'scale-app' } } as any, res as any);

    expect(createNamespacedJob).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        code: 500,
        message: 'CronJob UID not found'
      })
    );
  });
});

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

vi.mock('@/services/backend/launchpadServiceAccount', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/services/backend/launchpadServiceAccount')>();
  return {
    ...actual,
    ensureLaunchpadCronJobRBAC: mocks.ensureLaunchpadCronJobRBAC
  };
});

import handler from '@/pages/api/applyYamlList';
import { LAUNCHPAD_CRONJOB_SERVICE_ACCOUNT } from '@/constants/launchpadServiceAccount';

describe('/api/applyYamlList', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('provisions launchpad RBAC before applying launchpad CronJob manifests', async () => {
    const order: string[] = [];
    const applyYamlList = vi.fn().mockImplementation(async () => {
      order.push('applyYamlList');
      return [];
    });
    mocks.ensureLaunchpadCronJobRBAC.mockImplementation(async () => {
      order.push('ensureLaunchpadCronJobRBAC');
    });
    const k8sCore = {};
    const k8sAuth = {};
    mocks.authSession.mockResolvedValue('kc');
    mocks.getK8s.mockResolvedValue({
      applyYamlList,
      k8sCore,
      k8sAuth,
      namespace: 'ns-alice'
    });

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
    const res = { json: vi.fn() };
    await handler({ body: { yamlList: [launchpadYaml], type: 'create' } } as any, res as any);

    expect(order).toEqual(['ensureLaunchpadCronJobRBAC', 'applyYamlList']);
    expect(mocks.ensureLaunchpadCronJobRBAC).toHaveBeenCalledWith({
      k8sCore,
      k8sAuth,
      namespace: 'ns-alice'
    });
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 200 }));
  });

  it('skips launchpad RBAC provisioning for non-launchpad CronJobs', async () => {
    const applyYamlList = vi.fn().mockResolvedValue([]);
    mocks.authSession.mockResolvedValue('kc');
    mocks.getK8s.mockResolvedValue({
      applyYamlList,
      k8sCore: {},
      k8sAuth: {},
      namespace: 'ns-alice'
    });

    const urlYaml = `
apiVersion: batch/v1
kind: CronJob
metadata:
  name: curl-job
spec:
  jobTemplate:
    spec:
      template:
        spec:
          serviceAccountName: default
`;
    const res = { json: vi.fn() };
    await handler({ body: { yamlList: [urlYaml], type: 'replace' } } as any, res as any);

    expect(mocks.ensureLaunchpadCronJobRBAC).not.toHaveBeenCalled();
    expect(applyYamlList).toHaveBeenCalledWith([urlYaml], 'replace');
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 200 }));
  });
});

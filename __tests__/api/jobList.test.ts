const mocks = vi.hoisted(() => ({
  authSession: vi.fn(),
  getK8s: vi.fn()
}));

vi.mock('@/services/backend/auth', () => ({
  authSession: mocks.authSession
}));

vi.mock('@/services/backend/kubernetes', () => ({
  getK8s: mocks.getK8s
}));

import handler from '@/pages/api/job/list';
import { adaptJobItemList } from '@/utils/adapt';

describe('/api/job/list', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('filters by CronJob name and UID while retaining legacy manual Jobs', async () => {
    const cronJob = {
      metadata: {
        name: 'test',
        uid: 'cronjob-test-current'
      }
    };
    const jobs = [
      {
        metadata: {
          name: 'test-29949520-lxnnf',
          ownerReferences: [
            { kind: 'CronJob', name: 'test', uid: 'cronjob-test-current' }
          ]
        },
        status: { succeeded: 1, startTime: '2026-12-11T14:40:00Z' }
      },
      {
        metadata: {
          name: 'test-cronjob-29949520-pqtcr',
          ownerReferences: [
            { kind: 'CronJob', name: 'test-cronjob', uid: 'cronjob-other' }
          ]
        },
        status: { succeeded: 1, startTime: '2026-12-11T14:35:00Z' }
      },
      {
        metadata: {
          name: 'test-old-29949520',
          ownerReferences: [{ kind: 'CronJob', name: 'test', uid: 'cronjob-test-old' }]
        },
        status: { failed: 1, startTime: '2026-12-11T14:30:00Z' }
      },
      {
        metadata: {
          name: 'test-manual-1765453200000',
          annotations: { 'cronjob.kubernetes.io/instantiate': 'manual' }
        },
        status: { failed: 1, startTime: '2026-12-11T14:20:00Z' }
      },
      {
        metadata: {
          name: 'test-cronjob-manual-1765453200000',
          annotations: { 'cronjob.kubernetes.io/instantiate': 'manual' }
        },
        status: { succeeded: 1, startTime: '2026-12-11T14:15:00Z' }
      },
      {
        metadata: {
          name: 'test-owned-custom-name',
          ownerReferences: [
            { kind: 'CronJob', name: 'test', uid: 'cronjob-test-current' }
          ]
        },
        status: { succeeded: 1, startTime: '2026-12-11T14:10:00Z' }
      },
      {
        metadata: {
          name: 'test-unowned-29949520'
        },
        status: { failed: 1, startTime: '2026-12-11T14:05:00Z' }
      }
    ];
    const readNamespacedCronJob = vi.fn().mockResolvedValue({ body: cronJob });
    const listNamespacedJob = vi.fn().mockResolvedValue({ body: { items: jobs } });

    mocks.authSession.mockResolvedValue('kubeconfig');
    mocks.getK8s.mockResolvedValue({
      namespace: 'ns-test',
      k8sBatch: { readNamespacedCronJob, listNamespacedJob }
    });

    const res = { json: vi.fn() };
    await handler({ query: { cronJobName: 'test' } } as any, res as any);

    expect(readNamespacedCronJob).toHaveBeenCalledWith('test', 'ns-test');
    expect(listNamespacedJob).toHaveBeenCalledWith('ns-test');
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        code: 200,
        data: [jobs[0], jobs[3], jobs[5]]
      })
    );

    const responseJobs = res.json.mock.calls[0][0].data;
    const statistics = adaptJobItemList(responseJobs);
    expect(statistics.total).toBe(3);
    expect(statistics.successAmount).toBe(2);
    expect(statistics.history.map((job) => job.name)).toEqual([
      'test-29949520-lxnnf',
      'test-manual-1765453200000',
      'test-owned-custom-name'
    ]);
  });
});

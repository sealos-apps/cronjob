import { LAUNCHPAD_CRONJOB_SERVICE_ACCOUNT } from '@/constants/launchpadServiceAccount';
import { authSession } from '@/services/backend/auth';
import { getK8s } from '@/services/backend/kubernetes';
import { ensureLaunchpadCronJobRBAC } from '@/services/backend/launchpadServiceAccount';
import { jsonRes } from '@/services/backend/response';
import { withErrorHandler } from '@/services/backend/middleware';
import type { NextApiRequest, NextApiResponse } from 'next';

export default withErrorHandler(async function handler(req: NextApiRequest, res: NextApiResponse) {
  const { jobName } = req.body;
  const { namespace, k8sBatch, k8sCore, k8sAuth } = await getK8s({
    kubeconfig: await authSession(req)
  });

  const cronJob = await k8sBatch.readNamespacedCronJob(jobName, namespace);
  if (!cronJob.body) {
    throw new Error('CronJob not found');
  }
  const cronJobUid = cronJob.body.metadata?.uid;
  if (!cronJobUid) {
    throw new Error('CronJob UID not found');
  }

  const jobSpec = cronJob.body.spec?.jobTemplate.spec;
  if (jobSpec?.template?.spec?.serviceAccountName === LAUNCHPAD_CRONJOB_SERVICE_ACCOUNT) {
    await ensureLaunchpadCronJobRBAC({ k8sCore, k8sAuth, namespace });
  }
  const job = {
    metadata: {
      name: `${jobName}-manual-${Date.now()}`,
      namespace: namespace,
      annotations: {
        'cronjob.kubernetes.io/instantiate': 'manual'
      },
      ownerReferences: [
        {
          apiVersion: 'batch/v1',
          kind: 'CronJob',
          name: cronJob.body.metadata?.name || jobName,
          uid: cronJobUid
        }
      ]
    },
    spec: jobSpec
  };

  const response = await k8sBatch.createNamespacedJob(namespace, job);

  jsonRes(res, { data: response.body });
});

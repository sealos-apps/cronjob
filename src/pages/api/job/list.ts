import { authSession } from '@/services/backend/auth';
import { getK8s } from '@/services/backend/kubernetes';
import { jsonRes } from '@/services/backend/response';
import { ApiResp } from '@/services/kubernet';
import type { V1Job } from '@kubernetes/client-node';
import type { NextApiRequest, NextApiResponse } from 'next';

const MANUAL_JOB_ANNOTATION = 'cronjob.kubernetes.io/instantiate';

export function isJobForCronJob(job: V1Job, cronJobName: string, cronJobUid: string) {
  const metadata = job.metadata;
  const ownerReferences = metadata?.ownerReferences;

  if (ownerReferences?.length) {
    return ownerReferences.some(
      (ownerReference) =>
        ownerReference.kind === 'CronJob' &&
        ownerReference.name === cronJobName &&
        ownerReference.uid === cronJobUid
    );
  }

  return (
    metadata?.annotations?.[MANUAL_JOB_ANNOTATION] === 'manual' &&
    Boolean(metadata.name?.startsWith(`${cronJobName}-manual-`))
  );
}

export default async function handler(req: NextApiRequest, res: NextApiResponse<ApiResp>) {
  try {
    const { cronJobName } = req.query as { cronJobName: string };
    const { namespace, k8sBatch } = await getK8s({
      kubeconfig: await authSession(req)
    });

    const cronJobResponse = await k8sBatch.readNamespacedCronJob(cronJobName, namespace);
    const cronJobUid = cronJobResponse.body?.metadata?.uid;
    if (!cronJobUid) {
      throw new Error('CronJob UID not found');
    }

    const response = await k8sBatch.listNamespacedJob(namespace);
    const jobs = response.body.items.filter((job) =>
      isJobForCronJob(job, cronJobName, cronJobUid)
    );

    jsonRes(res, { data: jobs });
  } catch (err: any) {
    jsonRes(res, {
      code: 500,
      error: err
    });
  }
}

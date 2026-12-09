import { CronJobEditType } from '@/types/job';
import { getUserTimeZone, str2Num } from '@/utils/tools';
import yaml from 'js-yaml';
import { cronJobKey } from '@/constants/keys';
import { LAUNCHPAD_CRONJOB_SERVICE_ACCOUNT } from '@/constants/launchpadServiceAccount';

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export type LaunchpadCronJobCommandInput = {
  enableNumberCopies: boolean;
  enableResources: boolean;
  launchpadName: string;
  launchpadKind: string;
  replicas: number;
  cpu: number;
  memory: number;
  updateReplicaBaseUrl?: string;
};

/**
 * Build the shell command executed inside a `launchpad` CronJob Pod.
 * Reads the Pod's mounted projected ServiceAccount token/namespace at runtime
 * instead of embedding a user's static kubeconfig in the CronJob manifest.
 */
export function buildLaunchpadCronJobCommand(input: LaunchpadCronJobCommandInput): string {
  const steps: string[] = [];
  const baseUrl = (input.updateReplicaBaseUrl || '').replace(/\/+$/, '');

  if (input.enableNumberCopies && baseUrl) {
    const replicaValue = Number.isFinite(Number(input.replicas)) ? String(Number(input.replicas)) : '0';
    const endpoint = `${baseUrl}/api/v1alpha/updateReplica`;
    const kubeconfigBuilder =
      `KC=$(jq -cn --arg ns "$(cat /var/run/secrets/kubernetes.io/serviceaccount/namespace)" ` +
      `--arg token "$(cat /var/run/secrets/kubernetes.io/serviceaccount/token)" ` +
      `'{apiVersion:"v1",kind:"Config","current-context":"c",clusters:[{name:"c",cluster:{server:"https://kubernetes.default.svc"}}],contexts:[{name:"c",context:{cluster:"c",user:"u",namespace:$ns}}],users:[{name:"u",user:{token:$token}}]}' ` +
      `| jq -sRr @uri)`;
    const updateReplicaCall =
      `RESP=$(curl -k -fsS -X POST -H "Authorization: \${KC}" ` +
      `--data-urlencode ${shellQuote(`appName=${input.launchpadName}`)} ` +
      `--data-urlencode ${shellQuote(`replica=${replicaValue}`)} ` +
      `${shellQuote(endpoint)}) && ` +
      `printf '%s\\n' "$RESP" && ` +
      `printf '%s\\n' "$RESP" | jq -e '(.code // 200) >= 200 and (.code // 200) < 400' >/dev/null`;

    steps.push(`${kubeconfigBuilder} && ${updateReplicaCall}`);
  }

  if (input.enableResources) {
    const limitsCpu = `${str2Num(input.cpu)}m`;
    const limitsMem = `${str2Num(input.memory)}Mi`;
    const requestsCpu = `${str2Num(Math.floor(input.cpu * 0.1))}m`;
    const requestsMem = `${str2Num(Math.floor(input.memory * 0.1))}Mi`;
    const kind = input.launchpadKind || 'Deployment';

    steps.push(
      `kubectl set resources ${shellQuote(kind)} ${shellQuote(input.launchpadName)} ` +
        `-n "$(cat /var/run/secrets/kubernetes.io/serviceaccount/namespace)" ` +
        `--limits=${shellQuote(`cpu=${limitsCpu},memory=${limitsMem}`)} ` +
        `--requests=${shellQuote(`cpu=${requestsCpu},memory=${requestsMem}`)}`
    );
  }

  return steps.join(' && ');
}

export const json2CronJob = (
  data: CronJobEditType,
  cronjobConfig: {
    url: string;
    successfulLimit: number;
    failedLimit: number;
  }
) => {
  const timeZone = getUserTimeZone();
  const isLaunchpad = data.jobType === 'launchpad';

  const metadata: {
    name: string;
    annotations: Record<string, string>;
    labels: Record<string, string>;
  } = {
    name: data.jobName,
    annotations: {},
    labels: {
      'cronjob-type': data.jobType,
      'cronjob-launchpad-name': data.launchpadName,
      [cronJobKey]: data.jobName
    }
  };

  const imagePullSecrets = data.secret.use
    ? [
        {
          name: data.jobName
        }
      ]
    : undefined;

  let imageName = data.imageName;
  let command: string[] | undefined;
  let args: string[] | undefined;

  if (data.jobType === 'url') {
    imageName = 'curlimages/curl';
    args = [`curl ${data.url}`];
  } else if (isLaunchpad) {
    imageName = 'labring4docker/curl-kubectl:v1.0.0';
    command = ['/bin/sh', '-c'];
    const launchpadCmd = buildLaunchpadCronJobCommand({
      enableNumberCopies: data.enableNumberCopies,
      enableResources: data.enableResources,
      launchpadName: data.launchpadName,
      launchpadKind: data.launchpadKind,
      replicas: data.replicas,
      cpu: data.cpu,
      memory: data.memory,
      updateReplicaBaseUrl: cronjobConfig.url
    });
    args = launchpadCmd ? [launchpadCmd] : undefined;
    metadata.annotations = {
      enableNumberCopies: `${data.enableNumberCopies}`,
      enableResources: `${data.enableResources}`,
      cpu: `${str2Num(data.cpu)}m`,
      memory: `${str2Num(data.memory)}Mi`,
      launchpadName: data.launchpadName,
      launchpadId: data.launchpadId,
      replicas: `${data.replicas}`,
      launchpadKind: data.launchpadKind
    };
  } else {
    command = (() => {
      if (!data.runCMD) return undefined;
      try {
        return JSON.parse(data.runCMD) as string[];
      } catch {
        return data.runCMD.split(' ').filter((item) => item);
      }
    })();
    args = (() => {
      if (!data.cmdParam) return undefined;
      try {
        return JSON.parse(data.cmdParam) as string[];
      } catch {
        return [data.cmdParam];
      }
    })();
  }

  const commonContainer = {
    name: data.jobName,
    image: `${data.secret.use ? `${data.secret.serverAddress}/` : ''}${imageName}`,
    env:
      data.envs.length > 0
        ? data.envs.map((env) => ({
            name: env.key,
            value: env.valueFrom ? undefined : env.value,
            valueFrom: env.valueFrom
          }))
        : [],
    command,
    args,
    imagePullPolicy: 'IfNotPresent'
  };

  const template = {
    apiVersion: 'batch/v1',
    kind: 'CronJob',
    metadata: metadata,
    spec: {
      schedule: data.schedule,
      concurrencyPolicy: 'Replace',
      startingDeadlineSeconds: 60,
      successfulJobsHistoryLimit: cronjobConfig.successfulLimit,
      failedJobsHistoryLimit: cronjobConfig.failedLimit,
      timeZone: timeZone,
      jobTemplate: {
        activeDeadlineSeconds: 600,
        spec: {
          template: {
            spec: {
              serviceAccountName: isLaunchpad ? LAUNCHPAD_CRONJOB_SERVICE_ACCOUNT : 'default',
              automountServiceAccountToken: isLaunchpad,
              imagePullSecrets,
              containers: [
                {
                  ...commonContainer
                }
              ],
              restartPolicy: 'OnFailure'
            }
          }
        }
      }
    }
  };

  return yaml.dump(template);
};

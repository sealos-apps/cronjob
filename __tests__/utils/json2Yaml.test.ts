import * as k8s from '@kubernetes/client-node';
import yaml from 'js-yaml';
import { describe, expect, it } from 'vitest';
import { LAUNCHPAD_CRONJOB_SERVICE_ACCOUNT } from '@/constants/launchpadServiceAccount';
import { parseInlineKubeconfig } from '@/services/backend/kubeconfig';
import type { CronJobEditType } from '@/types/job';
import { DefaultJobEditValue } from '@/constants/job';
import { buildLaunchpadCronJobCommand, json2CronJob } from '@/utils/json2Yaml';

const cronjobConfig = {
  url: 'https://applaunchpad.example.com/',
  successfulLimit: 3,
  failedLimit: 1
};

const baseLaunchpadData = (): CronJobEditType => ({
  ...DefaultJobEditValue,
  jobType: 'launchpad',
  jobName: 'scale-web',
  schedule: '0 2 * * *',
  enableNumberCopies: true,
  enableResources: true,
  replicas: 0,
  cpu: 500,
  memory: 512,
  launchpadName: 'web-app',
  launchpadId: 'id-1',
  launchpadKind: 'Deployment'
});

describe('json2CronJob', () => {
  it('uses the dedicated launchpad ServiceAccount and mounts SA token without embedding user kubeconfig', () => {
    const input = baseLaunchpadData();
    const snapshot = structuredClone(input);

    const rendered = json2CronJob(input, cronjobConfig);
    expect(input).toEqual(snapshot);
    expect(rendered).not.toContain('~/.kube/config');
    expect(rendered).not.toContain('base64 -d');

    const doc = yaml.load(rendered) as k8s.V1CronJob;
    const podSpec = doc.spec?.jobTemplate.spec?.template.spec;
    const container = podSpec?.containers?.[0];

    expect(podSpec?.serviceAccountName).toBe(LAUNCHPAD_CRONJOB_SERVICE_ACCOUNT);
    expect(podSpec?.automountServiceAccountToken).toBe(true);
    expect(container?.image).toBe('labring4docker/curl-kubectl:v1.0.0');
    expect(container?.command).toEqual(['/bin/sh', '-c']);

    const script = container?.args?.[0] ?? '';
    expect(script).toContain('/var/run/secrets/kubernetes.io/serviceaccount/token');
    expect(script).toContain('/var/run/secrets/kubernetes.io/serviceaccount/namespace');
    expect(script).toContain('https://applaunchpad.example.com/api/v1alpha/updateReplica');
    expect(script).toContain("'appName=web-app'");
    expect(script).toContain("'replica=0'");
    expect(script).toContain("kubectl set resources 'Deployment' 'web-app'");
  });

  it('builds a runtime JSON kubeconfig template accepted by parseInlineKubeconfig', () => {
    const script = buildLaunchpadCronJobCommand({
      enableNumberCopies: true,
      enableResources: false,
      launchpadName: 'app-a',
      launchpadKind: 'StatefulSet',
      replicas: 2,
      cpu: 1000,
      memory: 1024,
      updateReplicaBaseUrl: 'https://applaunchpad.example.com'
    });
    expect(script).not.toContain('kubectl set resources');

    // Mirror the jq object structure built in buildLaunchpadCronJobCommand
    const runtimeKubeconfig = JSON.stringify({
      apiVersion: 'v1',
      kind: 'Config',
      'current-context': 'c',
      clusters: [{ name: 'c', cluster: { server: 'https://kubernetes.default.svc' } }],
      contexts: [{ name: 'c', context: { cluster: 'c', user: 'u', namespace: 'ns-alice' } }],
      users: [{ name: 'u', user: { token: 'sa-jwt-token' } }]
    });
    const parsed = parseInlineKubeconfig(decodeURIComponent(encodeURIComponent(runtimeKubeconfig)), k8s.loadYaml);
    expect(parsed.namespace).toBe('ns-alice');
    expect(parsed.user.token).toBe('sa-jwt-token');
  });

  it('supports resources-only and disabled flags for launchpad jobs', () => {
    const resourcesOnly = buildLaunchpadCronJobCommand({
      enableNumberCopies: false,
      enableResources: true,
      launchpadName: "app's",
      launchpadKind: 'Deployment',
      replicas: 1,
      cpu: 500,
      memory: 256,
      updateReplicaBaseUrl: 'https://applaunchpad.example.com'
    });
    expect(resourcesOnly).not.toContain('updateReplica');
    expect(resourcesOnly).toContain("kubectl set resources 'Deployment' 'app'\\''s'");
    expect(resourcesOnly).toContain("--limits='cpu=500m,memory=256Mi'");
    expect(resourcesOnly).toContain("--requests='cpu=50m,memory=25Mi'");

    const empty = json2CronJob(
      {
        ...baseLaunchpadData(),
        enableNumberCopies: false,
        enableResources: false
      },
      cronjobConfig
    );
    const doc = yaml.load(empty) as k8s.V1CronJob;
    expect(doc.spec?.jobTemplate.spec?.template.spec?.containers?.[0]?.args).toBeUndefined();
  });

  it('keeps default ServiceAccount and disables token automount for url and image jobs', () => {
    for (const jobType of ['url', 'image'] as const) {
      const data: CronJobEditType = {
        ...DefaultJobEditValue,
        jobType,
        jobName: `job-${jobType}`,
        schedule: '*/5 * * * *',
        url: 'https://example.com/hook',
        imageName: 'busybox:latest',
        runCMD: '["/bin/sh","-c"]',
        cmdParam: '["echo hi"]'
      };
      const doc = yaml.load(json2CronJob(data, cronjobConfig)) as k8s.V1CronJob;
      const podSpec = doc.spec?.jobTemplate.spec?.template.spec;
      expect(podSpec?.serviceAccountName).toBe('default');
      expect(podSpec?.automountServiceAccountToken).toBe(false);
    }
  });
});

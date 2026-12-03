import { AxiosError, AxiosHeaders, type InternalAxiosRequestConfig } from 'axios';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn()
}));

vi.mock('@labring/sealos-desktop-sdk/app', () => ({
  sealosApp: {
    getSession: mocks.getSession
  }
}));

import { GET, request } from '@/services/request';
import { useUserStore } from '@/store/user';

const originalAdapter = request.defaults.adapter;

describe('request 401 session refresh retry', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('window', {});
    useUserStore.setState({
      session: {
        kubeconfig: 'stale-kc',
        token: 'app-token',
        user: { id: 'u1', name: 'alice', avatar: '' }
      } as any
    });
  });

  afterEach(() => {
    request.defaults.adapter = originalAdapter;
    vi.unstubAllGlobals();
  });

  it('refreshes session once on API 401 envelope and replays with updated Authorization', async () => {
    const seenAuthHeaders: string[] = [];
    request.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
      seenAuthHeaders.push(String(config.headers.get('Authorization') || ''));
      if (seenAuthHeaders.length === 1) {
        return {
          data: { code: 401, message: 'unauthorized' },
          status: 200,
          statusText: 'OK',
          headers: new AxiosHeaders(),
          config
        };
      }
      return {
        data: { code: 200, message: 'Success', data: { ok: true } },
        status: 200,
        statusText: 'OK',
        headers: new AxiosHeaders(),
        config
      };
    };

    mocks.getSession.mockResolvedValue({
      kubeconfig: 'fresh-kc',
      token: 'app-token',
      user: { id: 'u1', name: 'alice', avatar: '' }
    });

    const data = await GET('/api/cronjob/getCronJobList');
    expect(data).toEqual({ ok: true });
    expect(mocks.getSession).toHaveBeenCalledTimes(1);
    expect(seenAuthHeaders).toEqual([
      encodeURIComponent('stale-kc'),
      encodeURIComponent('fresh-kc')
    ]);
    expect(useUserStore.getState().session?.kubeconfig).toBe('fresh-kc');
  });

  it('refreshes session once on HTTP 401 rejection and deduplicates concurrent refreshes', async () => {
    let releaseRefresh!: (value: any) => void;
    mocks.getSession.mockImplementation(
      () =>
        new Promise((resolve) => {
          releaseRefresh = resolve;
        })
    );

    request.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
      const auth = String(config.headers.get('Authorization') || '');
      if (auth === encodeURIComponent('stale-kc')) {
        throw new AxiosError('Request failed with status code 401', 'ERR_BAD_REQUEST', config, undefined, {
          data: { code: 401, message: 'unauthorized' },
          status: 401,
          statusText: 'Unauthorized',
          headers: new AxiosHeaders(),
          config
        });
      }
      return {
        data: { code: 200, message: 'Success', data: config.url },
        status: 200,
        statusText: 'OK',
        headers: new AxiosHeaders(),
        config
      };
    };

    const p1 = GET('/api/first');
    const p2 = GET('/api/second');
    await vi.waitFor(() => expect(mocks.getSession).toHaveBeenCalledTimes(1));

    releaseRefresh({
      kubeconfig: 'fresh-concurrent-kc',
      token: 'app-token',
      user: { id: 'u1', name: 'alice', avatar: '' }
    });

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toBe('/api/first');
    expect(r2).toBe('/api/second');
    expect(mocks.getSession).toHaveBeenCalledTimes(1);
  });

  it('never retries more than once when the refreshed credential also returns 401', async () => {
    let calls = 0;
    request.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
      calls += 1;
      return {
        data: { code: 401, message: 'still unauthorized' },
        status: 200,
        statusText: 'OK',
        headers: new AxiosHeaders(),
        config
      };
    };

    mocks.getSession.mockResolvedValue({
      kubeconfig: 'fresh-but-rejected-kc',
      token: 'app-token',
      user: { id: 'u1', name: 'alice', avatar: '' }
    });

    await expect(GET('/api/cronjob/getCronJobList')).rejects.toEqual({
      code: 401,
      message: 'still unauthorized'
    });
    expect(calls).toBe(2);
    expect(mocks.getSession).toHaveBeenCalledTimes(1);
  });

  it('treats legacy route { code: 500, error: { statusCode: 401 } } as 401 and retries once', async () => {
    let calls = 0;
    request.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
      calls += 1;
      if (calls === 1) {
        return {
          data: { code: 500, message: 'Server error', error: { statusCode: 401 } },
          status: 200,
          statusText: 'OK',
          headers: new AxiosHeaders(),
          config
        };
      }
      return {
        data: { code: 200, message: 'Success', data: ['job-1'] },
        status: 200,
        statusText: 'OK',
        headers: new AxiosHeaders(),
        config
      };
    };

    mocks.getSession.mockResolvedValue({
      kubeconfig: 'fresh-500-401-kc',
      token: 'app-token',
      user: { id: 'u1', name: 'alice', avatar: '' }
    });

    const res = await GET('/api/cronjob/getCronJobList');
    expect(res).toEqual(['job-1']);
    expect(calls).toBe(2);
    expect(mocks.getSession).toHaveBeenCalledTimes(1);
  });
});

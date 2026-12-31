import { env, SELF } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import worker from '../src/index';
import { clientKey } from '../src/rateLimit';
import type { Env } from '../src/types';

const ORIGIN = 'http://localhost';
const PAYLOAD = { version: 1, uids: ['event_1@connpass.com'] };

function readRequest(code: string, ip = '192.0.2.1') {
  return new Request(`${ORIGIN}/sync/${code}`, { headers: { 'CF-Connecting-IP': ip } });
}

function issueRequest(body: unknown = PAYLOAD, ip = '192.0.2.1') {
  return new Request(`${ORIGIN}/sync`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': ip },
    body: JSON.stringify(body),
  });
}

function fakeLimiter(success: boolean) {
  return { limit: vi.fn(async (_options: RateLimitOptions) => ({ success })) };
}

function setup({ read = true, issue = true } = {}) {
  const readLimiter = fakeLimiter(read);
  const issueLimiter = fakeLimiter(issue);
  const kv = {
    get: vi.fn(async () => null),
    put: vi.fn(async () => undefined),
  };
  const testEnv: Env = {
    ...env,
    SYNC_KV: kv as unknown as KVNamespace,
    READ_RATE_LIMITER: readLimiter,
    ISSUE_RATE_LIMITER: issueLimiter,
  };
  return { testEnv, kv, readLimiter, issueLimiter };
}

async function expectTooManyRequests(response: Response) {
  expect(response.status).toBe(429);
  expect(await response.json()).toEqual({ error: 'Too Many Requests' });
  // CORSヘッダーがないと、ブラウザ側で429と通信エラーを区別できない。
  expect(response.headers.get('Access-Control-Allow-Origin')).toBe('https://hub.yamanashi.dev');
  expect(response.headers.get('Cache-Control')).toBe('no-store');
}

describe('読み出しの回数制限', () => {
  it('制限を超えると429を返し、KVを読まない', async () => {
    const { testEnv, kv } = setup({ read: false });
    await expectTooManyRequests(await worker.fetch(readRequest('ZZZZZZ'), testEnv));
    expect(kv.get).not.toHaveBeenCalled();
  });

  it('見つからなかった読み出しも、相手のIPごとに数える', async () => {
    const { testEnv, readLimiter, issueLimiter } = setup();
    const response = await worker.fetch(readRequest('ZZZZZZ'), testEnv);
    expect(response.status).toBe(404);
    expect(readLimiter.limit).toHaveBeenCalledExactlyOnceWith({ key: '192.0.2.1' });
    expect(issueLimiter.limit).not.toHaveBeenCalled();
  });

  it('形式が不正なコードは数えずに404を返す', async () => {
    const { testEnv, readLimiter } = setup({ read: false });
    const response = await worker.fetch(readRequest('!!!'), testEnv);
    expect(response.status).toBe(404);
    expect(readLimiter.limit).not.toHaveBeenCalled();
  });
});

describe('発行の回数制限', () => {
  it('制限を超えると429を返し、KVに触れない', async () => {
    const { testEnv, kv } = setup({ issue: false });
    await expectTooManyRequests(await worker.fetch(issueRequest(), testEnv));
    expect(kv.get).not.toHaveBeenCalled();
    expect(kv.put).not.toHaveBeenCalled();
  });

  it('発行は読み出しとは別に数える', async () => {
    const { testEnv, readLimiter, issueLimiter } = setup();
    const response = await worker.fetch(issueRequest(), testEnv);
    expect(response.status).toBe(200);
    expect(issueLimiter.limit).toHaveBeenCalledExactlyOnceWith({ key: '192.0.2.1' });
    expect(readLimiter.limit).not.toHaveBeenCalled();
  });

  it('中身が不正な発行も数える', async () => {
    const { testEnv, issueLimiter } = setup();
    const response = await worker.fetch(issueRequest({ version: 1, uids: [] }), testEnv);
    expect(response.status).toBe(400);
    expect(issueLimiter.limit).toHaveBeenCalledOnce();
  });

  it('制限を超えた相手の中身は読まない', async () => {
    const { testEnv } = setup({ issue: false });
    const request = issueRequest();
    await expectTooManyRequests(await worker.fetch(request, testEnv));
    expect(request.bodyUsed).toBe(false);
  });

  it('Content-Lengthで大きすぎると分かる発行は、数えずに413を返す', async () => {
    const { testEnv, issueLimiter } = setup();
    const request = issueRequest();
    request.headers.set('Content-Length', String(2 * 1024 * 1024 + 1));
    const response = await worker.fetch(request, testEnv);
    expect(response.status).toBe(413);
    expect(issueLimiter.limit).not.toHaveBeenCalled();
  });
});

describe('回数制限の仕組みが失敗したとき', () => {
  it('読み出しも発行も止めずに通し、ログに残す', async () => {
    const { testEnv, kv, readLimiter, issueLimiter } = setup();
    const failure = new Error('rate limiter unavailable');
    readLimiter.limit.mockRejectedValueOnce(failure);
    issueLimiter.limit.mockRejectedValueOnce(failure);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const readResponse = await worker.fetch(readRequest('ZZZZZZ'), testEnv);
      expect(readResponse.status).toBe(404);
      expect(kv.get).toHaveBeenCalledWith('ZZZZZZ');

      const issueResponse = await worker.fetch(issueRequest(), testEnv);
      expect(issueResponse.status).toBe(200);
      expect(kv.put).toHaveBeenCalledOnce();

      expect(errorSpy).toHaveBeenCalledTimes(2);
    } finally {
      errorSpy.mockRestore();
    }
  });
});

describe('wrangler.tomlの設定値', () => {
  // 途中で1分の区切りをまたぐと数え直しになるため、上限の2倍まで送って確かめる。
  async function countUntilLimited(send: () => Promise<Response>, limit: number) {
    for (let allowed = 0; allowed <= limit * 2; allowed++) {
      const response = await send();
      await response.arrayBuffer();
      if (response.status === 429) {
        return allowed;
      }
    }
    return Infinity;
  }

  it('読み出しは60回までは通り、続けると429になる。別の相手には影響しない', async () => {
    const allowed = await countUntilLimited(() => SELF.fetch(readRequest('ZZZZZZ', '198.51.100.1')), 60);
    expect(allowed).toBeGreaterThanOrEqual(60);
    expect(allowed).toBeLessThanOrEqual(120);

    const other = await SELF.fetch(readRequest('ZZZZZZ', '198.51.100.2'));
    expect(other.status).toBe(404);
  });

  it('発行は10回までは通り、続けると429になる', async () => {
    const allowed = await countUntilLimited(() => SELF.fetch(issueRequest(PAYLOAD, '198.51.100.1')), 10);
    expect(allowed).toBeGreaterThanOrEqual(10);
    expect(allowed).toBeLessThanOrEqual(20);
  });
});

describe('clientKey', () => {
  it.each([
    ['192.0.2.1', '192.0.2.1'],
    ['2001:db8:1:2:3:4:5:6', '2001:db8:1:2::/64'],
    ['2001:0DB8:0001:0002::1', '2001:db8:1:2::/64'],
    ['2001:db8::1', '2001:db8:0:0::/64'],
    ['2001:db8:1:2::', '2001:db8:1:2::/64'],
    ['::1', '0:0:0:0::/64'],
  ])('%s は %s として数える', (ip, expected) => {
    expect(clientKey(readRequest('ZZZZZZ', ip))).toBe(expected);
  });

  it('IPが分からないときは1つの相手として数える', () => {
    expect(clientKey(new Request(ORIGIN))).toBe('unknown');
  });
});

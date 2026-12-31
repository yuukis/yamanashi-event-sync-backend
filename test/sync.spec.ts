import { env, SELF } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';

const ORIGIN = 'http://localhost';

// 発行の回数制限に当たらないよう、送るたびに別の相手にする。
let clientCount = 0;
function postSync(body: unknown, init?: RequestInit) {
  return SELF.fetch(`${ORIGIN}/sync`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': `192.0.2.${++clientCount}` },
    body: JSON.stringify(body),
    ...init,
  });
}

function getSync(code: string) {
  return SELF.fetch(`${ORIGIN}/sync/${code}`, { method: 'GET' });
}

describe('POST /sync', () => {
  it('発行したコードで、有効期限のあいだは何度でもデータを取得できる', async () => {
    const payload = { version: 1, uids: ['event_383282@connpass.com', 'event_384783@connpass.com'] };

    const postResponse = await postSync(payload);
    expect(postResponse.status).toBe(200);

    const postBody = await postResponse.json<{ code: string; expires_at: string }>();
    expect(postBody.code).toMatch(/^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{6}$/);
    expect(postBody.expires_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+09:00$/);

    const getResponse = await getSync(postBody.code);
    expect(getResponse.status).toBe(200);
    expect(getResponse.headers.get('Cache-Control')).toBe('no-store');
    const getBody = await getResponse.json();
    expect(getBody).toEqual(payload);

    const secondGetResponse = await getSync(postBody.code);
    expect(secondGetResponse.status).toBe(200);
    expect(await secondGetResponse.json()).toEqual(payload);
  });

  it('10分で消える期限を付けてKVに保存する', async () => {
    const before = Math.floor(Date.now() / 1000);
    const postResponse = await postSync({ version: 1, uids: ['event_1@connpass.com'] });
    const after = Math.ceil(Date.now() / 1000);
    const { code } = await postResponse.json<{ code: string }>();

    const { keys } = await env.SYNC_KV.list({ prefix: code });
    expect(keys).toHaveLength(1);
    expect(keys[0]?.expiration).toBeGreaterThanOrEqual(before + 600);
    expect(keys[0]?.expiration).toBeLessThanOrEqual(after + 600);
  });

  it('レスポンスにCache-Control: no-storeが設定される', async () => {
    const response = await postSync({ version: 1, uids: ['event_1@connpass.com'] });
    expect(response.headers.get('Cache-Control')).toBe('no-store');
  });

  it('小文字のコードでも取得できる(大文字小文字を区別しない)', async () => {
    const payload = { version: 1, uids: ['event_1@connpass.com'] };
    const postResponse = await postSync(payload);
    const { code } = await postResponse.json<{ code: string }>();

    const getResponse = await getSync(code.toLowerCase());
    expect(getResponse.status).toBe(200);
  });

  it('空のuids配列は400になる', async () => {
    const response = await postSync({ version: 1, uids: [] });
    expect(response.status).toBe(400);
  });

  it('version 1の知らない項目は、断らずに落として保存する', async () => {
    const response = await postSync({ version: 1, uids: ['event_1@connpass.com'], memo: 'x' });
    expect(response.status).toBe(200);
    const { code } = await response.json<{ code: string }>();
    expect(await env.SYNC_KV.get(code)).toBe('{"version":1,"uids":["event_1@connpass.com"]}');
  });

  it('uidsが存在しない場合は400になる', async () => {
    const response = await postSync({ version: 1 });
    expect(response.status).toBe(400);
  });

  it('uidsに文字列以外が含まれる場合は400になる', async () => {
    const response = await postSync({ version: 1, uids: ['ok', 123] });
    expect(response.status).toBe(400);
  });

  it('versionが1でも2でもない場合は400になる', async () => {
    const response = await postSync({ version: 3, uids: ['event_1@connpass.com'] });
    expect(response.status).toBe(400);
  });

  it('不正なJSONの場合は400になる', async () => {
    const response = await SELF.fetch(`${ORIGIN}/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{invalid json',
    });
    expect(response.status).toBe(400);
  });

  it('ペイロードが上限サイズを超える場合は413になる', async () => {
    const payload = { version: 1, uids: Array.from({ length: 20000 }, (_, i) => `event_${i}@connpass.com`) };
    const response = await postSync(payload);
    expect(response.status).toBe(413);
  });
});

describe('GET /sync/:code', () => {
  it('存在しないコードの取得は404になる', async () => {
    const response = await getSync('ZZZZZZ');
    expect(response.status).toBe(404);
  });

  it('コード形式が不正な場合は404になる', async () => {
    const response = await getSync('!!!');
    expect(response.status).toBe(404);
  });

  it('404レスポンスのエラーメッセージ表記が統一されている', async () => {
    const notExistResponse = await getSync('ZZZZZZ');
    const invalidFormatResponse = await getSync('!!!');
    const unknownRouteResponse = await SELF.fetch(`${ORIGIN}/unknown`, { method: 'GET' });

    const bodies = await Promise.all(
      [notExistResponse, invalidFormatResponse, unknownRouteResponse].map((res) => res.json<{ error: string }>())
    );

    for (const body of bodies) {
      expect(body.error).toBe('Not Found');
    }
  });
});

describe('CORS', () => {
  it('OPTIONSリクエストにCORSヘッダーを返す', async () => {
    const response = await SELF.fetch(`${ORIGIN}/sync`, { method: 'OPTIONS' });
    expect(response.status).toBe(204);
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('https://hub.yamanashi.dev');
  });
});

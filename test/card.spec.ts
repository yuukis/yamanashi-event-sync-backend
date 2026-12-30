import { env, SELF } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import { isValidCardPayload } from '../src/card';
import worker from '../src/index';
import type { Env } from '../src/types';

const ORIGIN = 'http://localhost';
const CARD = {
  version: 1,
  name: 'やまなし',
  profile_url: 'https://github.com/yamanashi',
  groups: ['key1', 'key2'],
  events: ['event_123456@connpass.com'],
  place: 'event_789012@connpass.com',
};
const MINIMAL = { version: 1, groups: [], events: [] };

// 発行の回数制限に当たらないよう、送るたびに別の相手にする。
let clientCount = 0;
function post(path: string, body: string) {
  return SELF.fetch(`${ORIGIN}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': `192.0.2.${++clientCount}` },
    body,
  });
}

async function issue(path: string, payload: unknown) {
  const response = await post(path, JSON.stringify(payload));
  expect(response.status).toBe(200);
  return response.json<{ code: string; expires_at: string }>();
}

function read(path: string, code: string) {
  return SELF.fetch(`${ORIGIN}${path}/${code}`);
}

describe('POST /card・GET /card/:code', () => {
  it('発行したコードで、カードの中身を何度でも取得できる', async () => {
    const { code, expires_at } = await issue('/card', CARD);
    expect(code).toMatch(/^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{6}$/);
    expect(expires_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+09:00$/);

    for (const input of [code, code, code.toLowerCase()]) {
      const response = await read('/card', input);
      expect(response.status).toBe(200);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      expect(response.headers.get('Access-Control-Allow-Origin')).toBe('https://hub.yamanashi.dev');
      expect(await response.json()).toEqual(CARD);
    }
  });

  it('card:を付けたキーに、10分で消える期限を付けて保存する', async () => {
    const before = Math.floor(Date.now() / 1000);
    const { code } = await issue('/card', MINIMAL);
    const after = Math.ceil(Date.now() / 1000);

    const { keys } = await env.SYNC_KV.list({ prefix: `card:${code}` });
    expect(keys).toHaveLength(1);
    expect(keys[0]?.expiration).toBeGreaterThanOrEqual(before + 600);
    expect(keys[0]?.expiration).toBeLessThanOrEqual(after + 600);
  });

  it('存在しないコードと形式が不正なコードは404になる', async () => {
    expect((await read('/card', 'ZZZZZZ')).status).toBe(404);
    expect((await read('/card', '!!!')).status).toBe(404);
  });

  it('カードのコードと引き継ぎのコードは混ざらない', async () => {
    const card = await issue('/card', CARD);
    const sync = await issue('/sync', { version: 1, uids: ['event_1@connpass.com'] });

    expect((await read('/sync', card.code)).status).toBe(404);
    expect((await read('/sync', `card:${card.code}`)).status).toBe(404);
    expect((await read('/card', sync.code)).status).toBe(404);
  });

  it('中身や JSON が不正な場合は400になる', async () => {
    expect((await post('/card', JSON.stringify({ ...CARD, version: 2 }))).status).toBe(400);
    expect((await post('/card', '{invalid json')).status).toBe(400);
  });

  it('4KBちょうどまでは受け付け、超えると413になる', async () => {
    const json = JSON.stringify(CARD);
    const padding = 4096 - new TextEncoder().encode(json).byteLength;
    expect((await post('/card', json + ' '.repeat(padding))).status).toBe(200);
    expect((await post('/card', json + ' '.repeat(padding + 1))).status).toBe(413);
  });

  it('同じ項目が重なったJSONでも、確かめた中身だけを保存する', async () => {
    const response = await post('/card', '{"version":1,"name":"unchecked\\n","name":"ok","groups":[],"events":[]}');
    const { code } = await response.json<{ code: string }>();
    expect(await env.SYNC_KV.get(`card:${code}`)).toBe('{"version":1,"name":"ok","groups":[],"events":[]}');
  });
});

describe('カードの回数制限', () => {
  function limiter(success: boolean) {
    return { limit: vi.fn(async (_options: RateLimitOptions) => ({ success })) };
  }

  it('カード用の制限だけを使い、超えると429を返す', async () => {
    const sync = limiter(true);
    const cardRead = limiter(false);
    const cardIssue = limiter(false);
    const testEnv: Env = {
      ...env,
      READ_RATE_LIMITER: sync,
      ISSUE_RATE_LIMITER: sync,
      CARD_READ_RATE_LIMITER: cardRead,
      CARD_ISSUE_RATE_LIMITER: cardIssue,
    };

    const readResponse = await worker.fetch(new Request(`${ORIGIN}/card/ZZZZZZ`), testEnv);
    expect(readResponse.status).toBe(429);
    const issueResponse = await worker.fetch(
      new Request(`${ORIGIN}/card`, { method: 'POST', body: JSON.stringify(CARD) }),
      testEnv
    );
    expect(issueResponse.status).toBe(429);

    expect(cardRead.limit).toHaveBeenCalledOnce();
    expect(cardIssue.limit).toHaveBeenCalledOnce();
    expect(sync.limit).not.toHaveBeenCalled();
  });

  // 途中で1分の区切りをまたぐと数え直しになるため、上限の2倍まで送って確かめる。
  it.each([
    ['読み出し', 60, () => new Request(`${ORIGIN}/card/ZZZZZZ`, { headers: { 'CF-Connecting-IP': '198.51.100.1' } })],
    [
      '発行',
      20,
      () =>
        new Request(`${ORIGIN}/card`, {
          method: 'POST',
          headers: { 'CF-Connecting-IP': '198.51.100.1' },
          body: JSON.stringify(MINIMAL),
        }),
    ],
  ])('wrangler.tomlの設定で、%sは%i回までは通り、続けると429になる', async (_label, limit, buildRequest) => {
    let allowed = 0;
    let limited = false;
    while (!limited && allowed <= limit * 2) {
      const response = await SELF.fetch(buildRequest());
      await response.arrayBuffer();
      limited = response.status === 429;
      if (!limited) {
        allowed++;
      }
    }
    expect(limited).toBe(true);
    expect(allowed).toBeGreaterThanOrEqual(limit);
  });
});

describe('isValidCardPayload', () => {
  const id = (length: number) => 'a'.repeat(length);
  const url = (length: number) => 'https://example.com/'.padEnd(length, 'a');

  it.each<[string, unknown]>([
    ['すべての項目', CARD],
    ['必須の項目だけ', MINIMAL],
    ['20文字のなまえ', { ...MINIMAL, name: 'あ'.repeat(20) }],
    ['20文字の絵文字のなまえ', { ...MINIMAL, name: '🍇'.repeat(20) }],
    ['200文字のURL', { ...MINIMAL, profile_url: url(200) }],
    ['末尾に/のないURL', { ...MINIMAL, profile_url: 'https://github.com' }],
    ['パスに@が入るURL', { ...MINIMAL, profile_url: 'https://example.com/@name' }],
    ['日本語の入ったURL', { ...MINIMAL, profile_url: 'https://example.com/やまなし?q=ぶどう#頁' }],
    ['5件の並び', { ...MINIMAL, groups: Array(5).fill('g'), events: Array(5).fill('e') }],
    ['200文字のid', { ...MINIMAL, groups: [id(200)], events: [id(200)], place: id(200) }],
  ])('受け付ける: %s', (_label, payload) => {
    expect(isValidCardPayload(payload)).toBe(true);
  });

  it.each<[string, unknown]>([
    ['null', null],
    ['配列', []],
    ['文字列', 'card'],
    ['versionなし', { groups: [], events: [] }],
    ['versionが文字列', { ...MINIMAL, version: '1' }],
    ['知らない項目', { ...MINIMAL, memo: 'x' }],
    ['__proto__という項目', JSON.parse('{"version":1,"groups":[],"events":[],"__proto__":{}}')],
    ['21文字のなまえ', { ...MINIMAL, name: 'あ'.repeat(21) }],
    ['文字列でないなまえ', { ...MINIMAL, name: 1 }],
    ['nullのなまえ', { ...MINIMAL, name: null }],
    ['改行の入ったなまえ', { ...MINIMAL, name: 'a\nb' }],
    ['制御文字の入ったなまえ', { ...MINIMAL, name: 'a\u0000b' }],
    ['行区切り文字の入ったなまえ', { ...MINIMAL, name: 'a\u2028b' }],
    ['双方向制御文字の入ったなまえ', { ...MINIMAL, name: 'a\u202Eb' }],
    ['LRMの入ったなまえ', { ...MINIMAL, name: 'a\u200Eb' }],
    ['RLMの入ったなまえ', { ...MINIMAL, name: 'a\u200Fb' }],
    ['ALMの入ったなまえ', { ...MINIMAL, name: 'a\u061Cb' }],
    ['ユーザー名で別のサイトに見せかけたURL', { ...MINIMAL, profile_url: 'https://github.com@evil.example/' }],
    ['パスワードの入ったURL', { ...MINIMAL, profile_url: 'https://:pass@example.com/' }],
    ['https://の直後にホスト名がないURL', { ...MINIMAL, profile_url: 'https:///evil.example' }],
    ['空白の入ったURL', { ...MINIMAL, profile_url: 'https://example.com/a b' }],
    ['バックスラッシュの入ったURL', { ...MINIMAL, profile_url: 'https://evil.example\\@github.com/' }],
    ['httpのURL', { ...MINIMAL, profile_url: 'http://example.com/' }],
    ['javascriptのURL', { ...MINIMAL, profile_url: 'javascript:alert(1)' }],
    ['URLとして読めない文字列', { ...MINIMAL, profile_url: 'https://' }],
    ['改行の入ったURL', { ...MINIMAL, profile_url: 'https://example.com/\na' }],
    ['201文字のURL', { ...MINIMAL, profile_url: url(201) }],
    ['groupsなし', { version: 1, events: [] }],
    ['eventsなし', { version: 1, groups: [] }],
    ['配列でないgroups', { ...MINIMAL, groups: 'key1' }],
    ['6件のgroups', { ...MINIMAL, groups: Array(6).fill('g') }],
    ['6件のevents', { ...MINIMAL, events: Array(6).fill('e') }],
    ['文字列でないid', { ...MINIMAL, events: [1] }],
    ['空のid', { ...MINIMAL, groups: [''] }],
    ['201文字のid', { ...MINIMAL, events: [id(201)] }],
    ['改行の入ったid', { ...MINIMAL, events: ['a\nb'] }],
    ['並びのplace', { ...MINIMAL, place: ['e'] }],
    ['空のplace', { ...MINIMAL, place: '' }],
    ['201文字のplace', { ...MINIMAL, place: id(201) }],
  ])('受け付けない: %s', (_label, payload) => {
    expect(isValidCardPayload(payload)).toBe(false);
  });
});

import { env, SELF } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import { isValidCardPayload } from '../src/card';
import worker from '../src/index';
import type { Env } from '../src/types';
import { IMAGES } from './avatarImages';

const ORIGIN = 'http://localhost';
const CARD = {
  version: 1,
  name: 'やまなし',
  profile_url: 'https://github.com/yamanashi',
  groups: ['key1', 'key2'],
  events: ['event_123456@connpass.com'],
  place: 'event_789012@connpass.com',
};

function avatar(type: string, bytes: string) {
  return `data:image/${type};base64,${btoa(bytes)}`;
}

function bytesOf(dataUrl: string) {
  return atob(dataUrl.slice(dataUrl.indexOf(',') + 1));
}

const WEBP = bytesOf(IMAGES['webpLossy 96x96']);
const JPEG = bytesOf(IMAGES['jpegBaseline 96x96']);
// data: URLが、長さの上限(16,384文字)に収まる最長の16,383文字になるバイト数。
const MAX_AVATAR_BYTES = 12270;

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

  it('アイコンの画像を、受け取ったとおりに返す', async () => {
    const card = { ...CARD, avatar: IMAGES['webpLossy 96x96'] };
    const { code } = await issue('/card', card);
    expect(await (await read('/card', code)).json()).toEqual(card);
  });

  it('すべての項目を長さの上限まで入れても(idは半角)、大きさの上限に収まる', async () => {
    const id = 'a'.repeat(200);
    await issue('/card', {
      version: 1,
      name: '🍇'.repeat(20),
      profile_url: 'https://example.com/'.padEnd(200, 'a'),
      avatar: avatar('jpeg', JPEG.padEnd(MAX_AVATAR_BYTES, '\x00')),
      groups: Array(5).fill(id),
      events: Array(5).fill(id),
      place: id,
    });
  });

  it('20KBちょうどまでは受け付け、超えると413になる', async () => {
    const json = JSON.stringify(CARD);
    const padding = 20480 - new TextEncoder().encode(json).byteLength;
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
    ['大文字で始まるURL', { ...MINIMAL, profile_url: 'Https://github.com/yamanashi' }],
    ['末尾に/のないURL', { ...MINIMAL, profile_url: 'https://github.com' }],
    ['パスに@が入るURL', { ...MINIMAL, profile_url: 'https://example.com/@name' }],
    ['日本語の入ったURL', { ...MINIMAL, profile_url: 'https://example.com/やまなし?q=ぶどう#頁' }],
    ['長さの上限に収まるアイコン', { ...MINIMAL, avatar: avatar('webp', WEBP.padEnd(MAX_AVATAR_BYTES, '\x00')) }],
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
    ['21文字の絵文字のなまえ', { ...MINIMAL, name: '🍇'.repeat(21) }],
    ['41文字のなまえ', { ...MINIMAL, name: 'a'.repeat(41) }],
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
    ['長さの上限を超えるアイコン', { ...MINIMAL, avatar: avatar('webp', WEBP.padEnd(MAX_AVATAR_BYTES + 1, '\x00')) }],
    ['nullのアイコン', { ...MINIMAL, avatar: null }],
    ['空のアイコン', { ...MINIMAL, avatar: '' }],
    ['中身のないアイコン', { ...MINIMAL, avatar: 'data:image/webp;base64,' }],
    ['SVGのアイコン', { ...MINIMAL, avatar: avatar('svg+xml', '<svg onload="alert(1)"/>') }],
    ['PNGのアイコン', { ...MINIMAL, avatar: avatar('png', '\x89PNG\r\n\x1A\n') }],
    ['GIFのアイコン', { ...MINIMAL, avatar: avatar('gif', 'GIF89a') }],
    ['WebPと名乗るJPEG', { ...MINIMAL, avatar: avatar('webp', JPEG) }],
    ['JPEGと名乗るWebP', { ...MINIMAL, avatar: avatar('jpeg', WEBP) }],
    ['WebPと名乗るSVG', { ...MINIMAL, avatar: avatar('webp', '<svg onload="alert(1)"/>') }],
    ['WebPでないRIFF', { ...MINIMAL, avatar: avatar('webp', WEBP.replace('WEBP', 'WAVE')) }],
    ['縦横が分かる前に終わるWebP', { ...MINIMAL, avatar: avatar('webp', WEBP.slice(0, 24)) }],
    ['縦横が分かる前に終わるJPEG', { ...MINIMAL, avatar: avatar('jpeg', JPEG.slice(0, 20)) }],
    ['縦横を持たないJPEG', { ...MINIMAL, avatar: avatar('jpeg', '\xFF\xD8\xFF\xD9') }],
    ['httpsの画像のURL', { ...MINIMAL, avatar: 'https://example.com/a.webp' }],
    ['base64でないdata: URL', { ...MINIMAL, avatar: 'data:image/webp,RIFF0000WEBP' }],
    ['base64にない文字の入ったアイコン', { ...MINIMAL, avatar: `${avatar('jpeg', JPEG.padEnd(600, '\x00'))}!AAA` }],
    ['改行の入ったアイコン', { ...MINIMAL, avatar: `${avatar('jpeg', JPEG.padEnd(600, '\x00'))}\n` }],
    ['base64として長さの合わないアイコン', { ...MINIMAL, avatar: `${avatar('jpeg', JPEG.padEnd(600, '\x00'))}A` }],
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

  it.each(Object.entries(IMAGES))('96×96までの、動かない画像だけを受け付ける: %s', (label, image) => {
    const expected = label.endsWith('96x96') && !label.startsWith('webpAnimated');
    expect(isValidCardPayload({ ...MINIMAL, avatar: image })).toBe(expected);
  });

  it('外側の大きさを小さく偽ったWebPも、中の画像の大きさで拒否する', () => {
    const outer = bytesOf(IMAGES['webpExtended 96x96']);
    const inner = bytesOf(IMAGES['webpLossless 97x96']);
    // RIFFの頭(12バイト)とVP8X(18バイト)だけを小さい画像から取り、中身を大きい画像に差し替える。
    const forged = outer.slice(0, 30) + inner.slice(12);
    expect(isValidCardPayload({ ...MINIMAL, avatar: avatar('webp', forged) })).toBe(false);
  });

  it('画像の本体より前の区切りは15個まで受け付け、大量に詰めたWebPは拒否する', () => {
    const padded = (count: number) => WEBP.slice(0, 12) + 'JUNK\x00\x00\x00\x00'.repeat(count) + WEBP.slice(12);
    expect(isValidCardPayload({ ...MINIMAL, avatar: avatar('webp', padded(15)) })).toBe(true);
    expect(isValidCardPayload({ ...MINIMAL, avatar: avatar('webp', padded(16)) })).toBe(false);
    expect(isValidCardPayload({ ...MINIMAL, avatar: avatar('webp', padded(1500)) })).toBe(false);
  });

  it.each([
    ['詰め物のFF', '\xFF'],
    ['長さを持たない区切り(RST0)', '\xFF\xD0'],
    ['長さを持たない区切り(TEM)', '\xFF\x01'],
  ])('%sを挟んで本当の縦横を隠したJPEGを拒否する', (_label, filler) => {
    const large = bytesOf(IMAGES['jpegBaseline 97x96']);
    const forged = large.slice(0, 2) + filler + large.slice(2);
    expect(isValidCardPayload({ ...MINIMAL, avatar: avatar('jpeg', forged) })).toBe(false);
    const small = JPEG.slice(0, 2) + filler + JPEG.slice(2);
    expect(isValidCardPayload({ ...MINIMAL, avatar: avatar('jpeg', small) })).toBe(false);
  });
});

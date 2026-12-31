import { env, SELF } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { parseSyncPayload } from '../src/sync';
import { IMAGES } from './avatarImages';

const ORIGIN = 'http://localhost';
const AVATAR = IMAGES['webpLossy 96x96'];

const OWN = {
  name: 'やまなし',
  profile_url: 'https://github.com/yamanashi',
  avatar: AVATAR,
  groups: ['key1', 'key2'],
  events: ['event_1@connpass.com'],
  seen_marked_uids: ['event_1@connpass.com', 'event_2@connpass.com'],
};
const RECEIVED = {
  code: 'A3K9P2',
  issued_on: '20261231',
  received_at: '2026-12-31T03:00:00.000Z',
  name: 'ぶどう',
  profile_url: 'https://example.com/budo',
  avatar: IMAGES['jpegBaseline 96x96'],
  groups: ['key1'],
  events: ['event_3@connpass.com'],
  place: 'event_4@connpass.com',
  place_title: 'もくもく会',
};
const FULL = { version: 2, uids: ['event_1@connpass.com'], card: OWN, received_cards: [RECEIVED] };

const MIN_OWN = { groups: [], events: [], seen_marked_uids: [] };
const MIN_RECEIVED = {
  code: 'A3K9P2',
  issued_on: '20261231',
  received_at: '2026-12-31T03:00:00Z',
  groups: [],
  events: [],
};

const V1_LIMIT = 100 * 1024;
const V2_LIMIT = 2 * 1024 * 1024;

// 発行の回数制限に当たらないよう、送るたびに別の相手にする。
let clientCount = 0;
function post(body: string) {
  return SELF.fetch(`${ORIGIN}/sync`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': `203.0.113.${++clientCount}` },
    body,
  });
}

function padTo(payload: unknown, bytes: number) {
  const json = JSON.stringify(payload);
  return json + ' '.repeat(bytes - new TextEncoder().encode(json).byteLength);
}

function without(target: object, key: string) {
  return Object.fromEntries(Object.entries(target).filter(([name]) => name !== key));
}

describe('POST /sync の version 2', () => {
  it('星・自分の名刺・もらった名刺を、送ったとおりに取得できる', async () => {
    const response = await post(JSON.stringify(FULL));
    expect(response.status).toBe(200);
    const { code } = await response.json<{ code: string }>();

    const readResponse = await SELF.fetch(`${ORIGIN}/sync/${code}`);
    expect(readResponse.status).toBe(200);
    expect(await readResponse.json()).toEqual(FULL);
  });

  it('中身が不正な場合は400になる', async () => {
    expect((await post(JSON.stringify({ version: 2, uids: [] }))).status).toBe(400);
  });

  it('同じ項目が重なったJSONでも、確かめた中身だけを保存する', async () => {
    const response = await post('{"version":2,"uids":["bad\\n"],"uids":["ok"]}');
    const { code } = await response.json<{ code: string }>();
    expect(await env.SYNC_KV.get(code)).toBe('{"version":2,"uids":["ok"]}');
  });

  it('もらった名刺200枚と、合計1MBほどの画像を受け付ける', async () => {
    const bytes = atob(AVATAR.slice(AVATAR.indexOf(',') + 1)).padEnd(12270, '\x00');
    const avatar = `data:image/webp;base64,${btoa(bytes)}`;
    const cards = Array.from({ length: 200 }, (_, i) => (i < 64 ? { ...RECEIVED, avatar } : without(RECEIVED, 'avatar')));
    expect((await post(JSON.stringify({ ...FULL, received_cards: cards }))).status).toBe(200);
  });

  it.each([
    ['version 1は100KB', { version: 1, uids: ['a'] }, V1_LIMIT],
    ['version 2は2MB', { version: 2, uids: ['a'] }, V2_LIMIT],
  ])('%sちょうどまでは受け付け、超えると413になる', async (_label, payload, limit) => {
    expect((await post(padTo(payload, limit))).status).toBe(200);
    expect((await post(padTo(payload, limit + 1))).status).toBe(413);
  });
});

describe('parseSyncPayload', () => {
  const id = (length: number) => 'a'.repeat(length);
  const own = (patch: object) => ({ version: 2, uids: [], card: { ...MIN_OWN, ...patch } });
  const received = (patch: object) => ({ version: 2, uids: [], received_cards: [{ ...MIN_RECEIVED, ...patch }] });

  it.each<[string, unknown]>([
    ['すべての項目', FULL],
    ['星だけ', { version: 2, uids: ['a'] }],
    ['自分の名刺だけ', own({})],
    ['もらった名刺だけ', received({})],
    ['星と、0件のもらった名刺', { version: 2, uids: ['a'], received_cards: [] }],
    ['200文字のuid', { version: 2, uids: [id(200)] }],
    ['5,000件のuid', { version: 2, uids: Array(5000).fill('a') }],
    ['2,000件のseen_marked_uids', own({ seen_marked_uids: Array(2000).fill('a') })],
    ['200件のもらった名刺', { version: 2, uids: [], received_cards: Array(200).fill(MIN_RECEIVED) }],
    ['うるう日', received({ issued_on: '20280229' })],
    ['時差の付いた日時', received({ received_at: '2026-12-31T12:00:00+09:00' })],
    ['200文字の会の名前', received({ place_title: '🍇'.repeat(200) })],
    ['version 1', { version: 1, uids: ['a', 'b'] }],
  ])('受け付ける: %s', (_label, payload) => {
    expect(parseSyncPayload(payload)).toEqual(payload);
  });

  it.each<[string, unknown]>([
    ['null', null],
    ['配列', []],
    ['versionが文字列', { version: '2', uids: ['a'] }],
    ['version 1の、形の正しいuidが1件も無い', { version: 1, uids: ['', id(201), 'a\nb'] }],
    ['送るものが無い', { version: 2, uids: [] }],
    ['もらった名刺も0件で、送るものが無い', { version: 2, uids: [], received_cards: [] }],
    ['名刺だけでuidsが無い', { version: 2, card: MIN_OWN }],
    ['文字列でないuid', { version: 2, uids: [1] }],
    ['空のuid', { version: 2, uids: [''] }],
    ['5,001件のuid', { version: 2, uids: Array(5001).fill('a') }],
    ['201文字のuid', { version: 2, uids: [id(201)] }],
    ['改行の入ったuid', { version: 2, uids: ['a\nb'] }],
    ['知らない項目', { version: 2, uids: ['a'], memo: 'x' }],
    ['nullの自分の名刺', { version: 2, uids: ['a'], card: null }],
    ['配列の自分の名刺', { version: 2, uids: ['a'], card: [] }],
    ['自分の名刺の知らない項目', own({ memo: 'x' })],
    ['自分の名刺のversion', own({ version: 1 })],
    ['自分の名刺のplace', own({ place: 'a' })],
    ['2,001件のseen_marked_uids', own({ seen_marked_uids: Array(2001).fill('a') })],
    ['空のidの入ったseen_marked_uids', own({ seen_marked_uids: [''] })],
    ['配列でないもらった名刺', { version: 2, uids: ['a'], received_cards: MIN_RECEIVED }],
    ['201件のもらった名刺', { version: 2, uids: [], received_cards: Array(201).fill(MIN_RECEIVED) }],
    ['nullのもらった名刺', { version: 2, uids: ['a'], received_cards: [null] }],
    ['2枚目だけが不正', { version: 2, uids: ['a'], received_cards: [MIN_RECEIVED, { ...MIN_RECEIVED, code: 'x' }] }],
    ['もらった名刺の知らない項目', received({ seen_marked_uids: [] })],
    ['小文字のコード', received({ code: 'a3k9p2' })],
    ['使わない文字の入ったコード', received({ code: 'A3K9P0' })],
    ['7文字のコード', received({ code: 'A3K9P22' })],
    ['文字列でないコード', received({ code: 234567 })],
    ['実在しない日付', received({ issued_on: '20260230' })],
    ['うるう年でない2月29日', received({ issued_on: '20260229' })],
    ['13月', received({ issued_on: '20261301' })],
    ['8桁でない日付', received({ issued_on: '2026-12-31' })],
    ['数の日付', received({ issued_on: 20261231 })],
    ['読めない日時', received({ received_at: '2026-13-31T03:00:00Z' })],
    ['ISO 8601でない日時', received({ received_at: 'Dec 31, 2026 03:00:00' })],
    ['日付だけの日時', received({ received_at: '2026-12-31' })],
    ['40文字を超える日時', received({ received_at: `2026-12-31T03:00:00.${'0'.repeat(20)}Z` })],
    ['空のplace', received({ place: '' })],
    ['201文字の会の名前', received({ place_title: id(201) })],
    ['改行の入った会の名前', received({ place_title: 'a\nb' })],
    ['nullの会の名前', received({ place_title: null })],
  ])('受け付けない: %s', (_label, payload) => {
    expect(parseSyncPayload(payload)).toBeNull();
  });

  it('version 1の、知らない項目と形の正しくないuidは、断らずに落とす', () => {
    const payload = { version: 1, uids: ['a', '', id(201), 'a\nb', 'b'], memo: 'x' };
    expect(parseSyncPayload(payload)).toEqual({ version: 1, uids: ['a', 'b'] });
  });

  it.each(['groups', 'events', 'seen_marked_uids'])('自分の名刺に%sが無いと受け付けない', (key) => {
    expect(parseSyncPayload({ version: 2, uids: ['a'], card: without(MIN_OWN, key) })).toBeNull();
  });

  it.each(['code', 'issued_on', 'received_at', 'groups', 'events'])('もらった名刺に%sが無いと受け付けない', (key) => {
    expect(parseSyncPayload({ version: 2, uids: ['a'], received_cards: [without(MIN_RECEIVED, key)] })).toBeNull();
  });

  // 細かい決まりは isValidCardPayload のテストで確かめているため、ここでは同じ確かめを通ることだけを見る。
  it.each<[string, object]>([
    ['21文字のなまえ', { name: 'あ'.repeat(21) }],
    ['httpのURL', { profile_url: 'http://example.com/' }],
    ['96×96を超えるアイコン', { avatar: IMAGES['webpLossy 97x96'] }],
    ['6件のgroups', { groups: Array(6).fill('g') }],
    ['6件のevents', { events: Array(6).fill('e') }],
  ])('自分の名刺・もらった名刺とも、POST /cardと同じ決まりで受け付けない: %s', (_label, patch) => {
    expect(parseSyncPayload(own(patch))).toBeNull();
    expect(parseSyncPayload(received(patch))).toBeNull();
  });
});

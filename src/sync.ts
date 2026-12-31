import { CARD_FIELD_KEYS, hasValidCardFields, isId, isIdList, isRecordWithKeys, isSafeText } from './card';
import { CODE_PATTERN } from './code';
import type { SyncOwnCard, SyncPayload, SyncPayloadV1, SyncPayloadV2, SyncReceivedCard } from './types';

const MAX_V1_BYTES = 100 * 1024;
export const MAX_SYNC_BYTES = 2 * 1024 * 1024;
export const TTL_SECONDS = 600;

const MAX_UIDS = 5000;
const MAX_RECEIVED_CARDS = 200;
const MAX_SEEN_MARKED_UIDS = 2000;
const MAX_RECEIVED_AT_LENGTH = 40;
const MAX_PLACE_TITLE_LENGTH = 200;

const V2_KEYS = new Set(['version', 'uids', 'card', 'received_cards']);
const OWN_CARD_KEYS = new Set([...CARD_FIELD_KEYS, 'seen_marked_uids']);
const RECEIVED_CARD_KEYS = new Set([
  ...CARD_FIELD_KEYS,
  'code',
  'issued_on',
  'received_at',
  'place',
  'place_title',
]);

const DAY_PATTERN = /^(\d{4})(\d{2})(\d{2})$/;
const DATE_TIME_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

// 2MBまで受け付けるのは、名刺の画像が入るversion 2だけ。
export function maxSyncBytes(payload: unknown): number {
  const isV2 = typeof payload === 'object' && payload !== null && 'version' in payload && payload.version === 2;
  return isV2 ? MAX_SYNC_BYTES : MAX_V1_BYTES;
}

function isDay(value: unknown): value is string {
  const [, year, month, day] = (typeof value === 'string' && value.match(DAY_PATTERN)) || [];
  if (year === undefined) {
    return false;
  }

  // Dateは2月30日を3月2日のように繰り越すため、読み取った結果が元の日付と同じかで確かめる。
  const isoDay = `${year}-${month}-${day}`;
  const date = new Date(`${isoDay}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(isoDay);
}

function isDateTime(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= MAX_RECEIVED_AT_LENGTH &&
    DATE_TIME_PATTERN.test(value) &&
    !Number.isNaN(Date.parse(value))
  );
}

function isOwnCard(value: unknown): value is SyncOwnCard {
  return (
    isRecordWithKeys(value, OWN_CARD_KEYS) &&
    hasValidCardFields(value) &&
    isIdList(value.seen_marked_uids, MAX_SEEN_MARKED_UIDS)
  );
}

function isReceivedCard(value: unknown): value is SyncReceivedCard {
  return (
    isRecordWithKeys(value, RECEIVED_CARD_KEYS) &&
    typeof value.code === 'string' &&
    CODE_PATTERN.test(value.code) &&
    isDay(value.issued_on) &&
    isDateTime(value.received_at) &&
    hasValidCardFields(value) &&
    (value.place === undefined || isId(value.place)) &&
    (value.place_title === undefined || isSafeText(value.place_title, MAX_PLACE_TITLE_LENGTH))
  );
}

function isReceivedCardList(value: unknown): value is SyncReceivedCard[] {
  return Array.isArray(value) && value.length <= MAX_RECEIVED_CARDS && value.every(isReceivedCard);
}

function isValidV1(payload: unknown): payload is SyncPayloadV1 {
  if (typeof payload !== 'object' || payload === null) {
    return false;
  }

  const { version, uids } = payload as Record<string, unknown>;
  return version === 1 && Array.isArray(uids) && uids.length > 0 && uids.every((uid) => typeof uid === 'string');
}

function isValidV2(payload: unknown): payload is SyncPayloadV2 {
  if (!isRecordWithKeys(payload, V2_KEYS) || payload.version !== 2) {
    return false;
  }

  const { uids, card, received_cards: receivedCards } = payload;
  return (
    isIdList(uids, MAX_UIDS) &&
    (card === undefined || isOwnCard(card)) &&
    (receivedCards === undefined || isReceivedCardList(receivedCards)) &&
    (uids.length > 0 || card !== undefined || (receivedCards !== undefined && receivedCards.length > 0))
  );
}

// 確かめた中身のうち、保存するものを返す。保存するものが無ければnull。
export function parseSyncPayload(payload: unknown): SyncPayload | null {
  if (isValidV2(payload)) {
    return payload;
  }
  if (!isValidV1(payload)) {
    return null;
  }

  // version 1は、古いフロントエンドのために、知らない項目や形の正しくないuidがあっても断らずに落とす。
  // 形の正しくないuidを返すと、取り込んだ端末がversion 2で送るときに全体を断られてしまう。
  const uids = payload.uids.filter(isId);
  return uids.length > 0 ? { version: 1, uids } : null;
}

export function formatExpiresAt(expiresAtMs: number): string {
  // 中継サーバー・フロントエンドともに山梨県内での利用を前提としているため、
  // タイムゾーンは JST (+09:00) に固定してフォーマットする。
  const JST_OFFSET_MS = 9 * 60 * 60 * 1000;
  const jst = new Date(expiresAtMs + JST_OFFSET_MS);

  const pad = (n: number) => String(n).padStart(2, '0');
  const yyyy = jst.getUTCFullYear();
  const mm = pad(jst.getUTCMonth() + 1);
  const dd = pad(jst.getUTCDate());
  const hh = pad(jst.getUTCHours());
  const mi = pad(jst.getUTCMinutes());
  const ss = pad(jst.getUTCSeconds());

  return `${yyyy}-${mm}-${dd}T${hh}:${mi}:${ss}+09:00`;
}

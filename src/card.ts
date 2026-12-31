import { isValidAvatar } from './avatar';
import type { CardFields, CardPayload } from './types';

export const MAX_CARD_BYTES = 20 * 1024;

const MAX_NAME_LENGTH = 20;
const MAX_PROFILE_URL_LENGTH = 200;
const MAX_LIST_ITEMS = 5;
const MAX_ID_LENGTH = 200;

export const CARD_FIELD_KEYS = ['name', 'profile_url', 'avatar', 'groups', 'events'];
const ALLOWED_KEYS = new Set(['version', 'place', ...CARD_FIELD_KEYS]);

// 制御文字・改行のほか、表示の並びを入れ替えて別の文字列に見せられる双方向制御文字も拒否する。
const UNSAFE_CHARS = /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\p{Bidi_Control}]/u;

export function isSafeText(value: unknown, maxLength: number): value is string {
  // 1文字(コードポイント)はlengthで1か2になるため、2倍を超えるものは数えるまでもなく長すぎる。
  if (typeof value !== 'string' || value.length > maxLength * 2) {
    return false;
  }

  // 絵文字などのサロゲートペアも1文字と数えるため、コードポイントで数える。
  // 引き継ぎでは数千件を確かめるので、lengthで収まると分かるものは配列に広げない。
  return (value.length <= maxLength || [...value].length <= maxLength) && !UNSAFE_CHARS.test(value);
}

export function isId(value: unknown): value is string {
  return isSafeText(value, MAX_ID_LENGTH) && value !== '';
}

export function isIdList(value: unknown, maxItems: number): value is string[] {
  return Array.isArray(value) && value.length <= maxItems && value.every(isId);
}

function isProfileUrl(value: unknown): value is string {
  // URLの解析は空白や余分なスラッシュを黙って直すため、見た目と違う場所を指す書き方を先に拒否する。
  if (!isSafeText(value, MAX_PROFILE_URL_LENGTH) || !/^https:\/\/[^/\\\s][^\\\s]*$/i.test(value) || !URL.canParse(value)) {
    return false;
  }

  // https://github.com@evil.example/ のように、別のサイトに見せかけられるため拒否する。
  const { username, password } = new URL(value);
  return username === '' && password === '';
}

export function isRecordWithKeys(value: unknown, allowedKeys: Set<string>): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && Object.keys(value).every((key) => allowedKeys.has(key));
}

// POST /card と、POST /sync で引き継ぐ名刺に共通の項目を確かめる。
export function hasValidCardFields(candidate: Record<string, unknown>): candidate is Record<string, unknown> & CardFields {
  return (
    (candidate.name === undefined || isSafeText(candidate.name, MAX_NAME_LENGTH)) &&
    (candidate.profile_url === undefined || isProfileUrl(candidate.profile_url)) &&
    (candidate.avatar === undefined || isValidAvatar(candidate.avatar)) &&
    isIdList(candidate.groups, MAX_LIST_ITEMS) &&
    isIdList(candidate.events, MAX_LIST_ITEMS)
  );
}

export function isValidCardPayload(payload: unknown): payload is CardPayload {
  return (
    isRecordWithKeys(payload, ALLOWED_KEYS) &&
    payload.version === 1 &&
    hasValidCardFields(payload) &&
    (payload.place === undefined || isId(payload.place))
  );
}

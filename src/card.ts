import type { CardPayload } from './types';

export const MAX_CARD_BYTES = 4 * 1024;

const MAX_NAME_LENGTH = 20;
const MAX_PROFILE_URL_LENGTH = 200;
const MAX_LIST_ITEMS = 5;
const MAX_ID_LENGTH = 200;

const ALLOWED_KEYS = new Set(['version', 'name', 'profile_url', 'groups', 'events', 'place']);

// 制御文字・改行のほか、表示の並びを入れ替えて別の文字列に見せられる双方向制御文字も拒否する。
const UNSAFE_CHARS = /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\u202A-\u202E\u2066-\u2069]/u;

function isSafeText(value: unknown, maxLength: number): value is string {
  // 絵文字などのサロゲートペアも1文字と数えるため、lengthではなくコードポイントで数える。
  return typeof value === 'string' && [...value].length <= maxLength && !UNSAFE_CHARS.test(value);
}

function isId(value: unknown): value is string {
  return isSafeText(value, MAX_ID_LENGTH) && value !== '';
}

function isIdList(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= MAX_LIST_ITEMS && value.every(isId);
}

function isProfileUrl(value: unknown): value is string {
  return isSafeText(value, MAX_PROFILE_URL_LENGTH) && value.startsWith('https://') && URL.canParse(value);
}

export function isValidCardPayload(payload: unknown): payload is CardPayload {
  if (typeof payload !== 'object' || payload === null) {
    return false;
  }

  const candidate = payload as Record<string, unknown>;

  return (
    Object.keys(candidate).every((key) => ALLOWED_KEYS.has(key)) &&
    candidate.version === 1 &&
    (candidate.name === undefined || isSafeText(candidate.name, MAX_NAME_LENGTH)) &&
    (candidate.profile_url === undefined || isProfileUrl(candidate.profile_url)) &&
    isIdList(candidate.groups) &&
    isIdList(candidate.events) &&
    (candidate.place === undefined || isId(candidate.place))
  );
}

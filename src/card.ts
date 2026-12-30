import type { CardPayload } from './types';

export const MAX_CARD_BYTES = 20 * 1024;

const MAX_NAME_LENGTH = 20;
const MAX_PROFILE_URL_LENGTH = 200;
const MAX_AVATAR_LENGTH = 16 * 1024;
const MAX_LIST_ITEMS = 5;
const MAX_ID_LENGTH = 200;

const ALLOWED_KEYS = new Set(['version', 'name', 'profile_url', 'avatar', 'groups', 'events', 'place']);

// 制御文字・改行のほか、表示の並びを入れ替えて別の文字列に見せられる双方向制御文字も拒否する。
const UNSAFE_CHARS = /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\p{Bidi_Control}]/u;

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
  // URLの解析は空白や余分なスラッシュを黙って直すため、見た目と違う場所を指す書き方を先に拒否する。
  if (!isSafeText(value, MAX_PROFILE_URL_LENGTH) || !/^https:\/\/[^/\\\s][^\\\s]*$/.test(value) || !URL.canParse(value)) {
    return false;
  }

  // https://github.com@evil.example/ のように、別のサイトに見せかけられるため拒否する。
  const { username, password } = new URL(value);
  return username === '' && password === '';
}

// SVGはスクリプトを含められるため、WebPとJPEGだけを受け付ける。
const AVATAR_PATTERN = /^data:image\/(webp|jpeg);base64,([A-Za-z0-9+/]+={0,2})$/;

function isAvatar(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > MAX_AVATAR_LENGTH) {
    return false;
  }

  const [, type, base64] = value.match(AVATAR_PATTERN) ?? [];
  if (base64 === undefined) {
    return false;
  }

  let bytes: string;
  try {
    bytes = atob(base64);
  } catch {
    return false;
  }

  // 名乗った形と中身が違うものを拒否するため、先頭のバイトを確かめる。
  return type === 'jpeg'
    ? bytes.startsWith('\xFF\xD8\xFF')
    : bytes.startsWith('RIFF') && bytes.slice(8, 12) === 'WEBP';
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
    (candidate.avatar === undefined || isAvatar(candidate.avatar)) &&
    isIdList(candidate.groups) &&
    isIdList(candidate.events) &&
    (candidate.place === undefined || isId(candidate.place))
  );
}

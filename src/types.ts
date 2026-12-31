export interface Env {
  SYNC_KV: KVNamespace;
  READ_RATE_LIMITER: RateLimit;
  ISSUE_RATE_LIMITER: RateLimit;
  CARD_READ_RATE_LIMITER: RateLimit;
  CARD_ISSUE_RATE_LIMITER: RateLimit;
  ALLOWED_ORIGIN?: string;
  // 開発環境などの追加許可オリジン。リポジトリに公開したくない値のため
  // wrangler.toml の [vars] には書かず、`wrangler secret put` で設定する。
  EXTRA_ALLOWED_ORIGIN?: string;
}

export interface CardFields {
  name?: string;
  profile_url?: string;
  avatar?: string;
  groups: string[];
  events: string[];
}

export interface CardPayload extends CardFields {
  version: 1;
  place?: string;
}

export interface SyncPayloadV1 {
  version: 1;
  uids: string[];
}

export interface SyncOwnCard extends CardFields {
  seen_marked_uids: string[];
}

export interface SyncReceivedCard extends CardFields {
  code: string;
  issued_on: string;
  received_at: string;
  place?: string;
  place_title?: string;
}

export interface SyncPayloadV2 {
  version: 2;
  uids: string[];
  card?: SyncOwnCard;
  received_cards?: SyncReceivedCard[];
}

export type SyncPayload = SyncPayloadV1 | SyncPayloadV2;

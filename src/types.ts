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

export interface SyncPayload {
  version: 1;
  uids: string[];
}

export interface CardPayload {
  version: 1;
  name?: string;
  profile_url?: string;
  avatar?: string;
  groups: string[];
  events: string[];
  place?: string;
}

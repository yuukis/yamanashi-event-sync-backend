import { isValidCardPayload, MAX_CARD_BYTES } from './card';
import { generateUniqueCode, CODE_PATTERN } from './code';
import { corsHeaders } from './cors';
import { isRateLimited } from './rateLimit';
import {
  isValidSyncPayload,
  formatExpiresAt,
  maxSyncBytes,
  toStoredSyncPayload,
  MAX_SYNC_BYTES,
  TTL_SECONDS,
} from './sync';
import type { Env } from './types';

interface Relay {
  // 引き継ぎとカードのコードが混ざらないよう、KVのキーの頭に付けて分ける。
  keyPrefix: string;
  maxBytes: number;
  // 中身によって上限が変わるときに、読み取った後で確かめる上限。
  maxBytesFor?: (payload: unknown) => number;
  // 確かめた中身のうち、保存するものを返す。受け付けない中身ならnull。
  parsePayload: (payload: unknown) => object | null;
  readLimiter: (env: Env) => RateLimit;
  issueLimiter: (env: Env) => RateLimit;
}

const RELAYS = new Map<string, Relay>([
  [
    'sync',
    {
      keyPrefix: '',
      maxBytes: MAX_SYNC_BYTES,
      maxBytesFor: maxSyncBytes,
      parsePayload: (payload) => (isValidSyncPayload(payload) ? toStoredSyncPayload(payload) : null),
      readLimiter: (env) => env.READ_RATE_LIMITER,
      issueLimiter: (env) => env.ISSUE_RATE_LIMITER,
    },
  ],
  [
    'card',
    {
      keyPrefix: 'card:',
      maxBytes: MAX_CARD_BYTES,
      parsePayload: (payload) => (isValidCardPayload(payload) ? payload : null),
      readLimiter: (env) => env.CARD_READ_RATE_LIMITER,
      issueLimiter: (env) => env.CARD_ISSUE_RATE_LIMITER,
    },
  ],
]);

function responseHeaders(request: Request, env: Env): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    ...corsHeaders(request, env),
  };
}

function jsonResponse(request: Request, body: unknown, status: number, env: Env): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: responseHeaders(request, env),
  });
}

async function handleIssue(request: Request, relay: Relay, env: Env): Promise<Response> {
  const contentLength = request.headers.get('content-length');
  if (contentLength !== null && Number(contentLength) > relay.maxBytes) {
    return jsonResponse(request, { error: 'Payload too large' }, 413, env);
  }

  // 不正な中身を何度も送ってCPUを使わせられないよう、中身を読む前に数える。
  if (await isRateLimited(request, relay.issueLimiter(env))) {
    return jsonResponse(request, { error: 'Too Many Requests' }, 429, env);
  }

  const bodyBuffer = await request.arrayBuffer();
  if (bodyBuffer.byteLength > relay.maxBytes) {
    return jsonResponse(request, { error: 'Payload too large' }, 413, env);
  }
  const rawBody = new TextDecoder().decode(bodyBuffer);

  let payload: unknown;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return jsonResponse(request, { error: 'Invalid JSON' }, 400, env);
  }

  if (relay.maxBytesFor && bodyBuffer.byteLength > relay.maxBytesFor(payload)) {
    return jsonResponse(request, { error: 'Payload too large' }, 413, env);
  }

  const stored = relay.parsePayload(payload);
  if (stored === null) {
    return jsonResponse(request, { error: 'Invalid payload' }, 400, env);
  }

  const code = await generateUniqueCode(env.SYNC_KV, relay.keyPrefix);
  // 同じ項目が重なったJSONなど、確かめていない中身を残さないよう、読み取った結果のほうを保存する。
  await env.SYNC_KV.put(relay.keyPrefix + code, JSON.stringify(stored), { expirationTtl: TTL_SECONDS });

  const expiresAt = formatExpiresAt(Date.now() + TTL_SECONDS * 1000);

  return jsonResponse(request, { code, expires_at: expiresAt }, 200, env);
}

async function handleRead(request: Request, relay: Relay, rawCode: string, env: Env): Promise<Response> {
  const code = rawCode.toUpperCase();

  if (!CODE_PATTERN.test(code)) {
    return jsonResponse(request, { error: 'Not Found' }, 404, env);
  }

  // 超過した相手に中身を返さず、KVの読み込みも発生させないよう、KVを読む前に数える。
  if (await isRateLimited(request, relay.readLimiter(env))) {
    return jsonResponse(request, { error: 'Too Many Requests' }, 429, env);
  }

  const value = await env.SYNC_KV.get(relay.keyPrefix + code);
  if (value === null) {
    return jsonResponse(request, { error: 'Not Found' }, 404, env);
  }

  return new Response(value, {
    status: 200,
    headers: responseHeaders(request, env),
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(request, env) });
    }

    const [, name = '', code] = url.pathname.match(/^\/([^/]+)(?:\/([^/]+))?$/) ?? [];
    const relay = RELAYS.get(name);

    try {
      if (relay && request.method === 'POST' && code === undefined) {
        return await handleIssue(request, relay, env);
      }
      if (relay && request.method === 'GET' && code !== undefined) {
        return await handleRead(request, relay, code, env);
      }
    } catch (err) {
      console.error(err);
      return jsonResponse(request, { error: 'Internal Server Error' }, 500, env);
    }

    return jsonResponse(request, { error: 'Not Found' }, 404, env);
  },
} satisfies ExportedHandler<Env>;

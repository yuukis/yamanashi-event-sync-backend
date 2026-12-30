import { generateUniqueCode, CODE_CHARSET, CODE_LENGTH } from './code';
import { corsHeaders } from './cors';
import { isRateLimited } from './rateLimit';
import { isValidSyncPayload, formatExpiresAt, MAX_PAYLOAD_BYTES, TTL_SECONDS } from './sync';
import type { Env } from './types';

const CODE_PATTERN = new RegExp(`^[${CODE_CHARSET}]{${CODE_LENGTH}}$`);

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

async function handlePostSync(request: Request, env: Env): Promise<Response> {
  const contentLength = request.headers.get('content-length');
  if (contentLength !== null && Number(contentLength) > MAX_PAYLOAD_BYTES) {
    return jsonResponse(request, { error: 'Payload too large' }, 413, env);
  }

  const bodyBuffer = await request.arrayBuffer();
  if (bodyBuffer.byteLength > MAX_PAYLOAD_BYTES) {
    return jsonResponse(request, { error: 'Payload too large' }, 413, env);
  }
  const rawBody = new TextDecoder().decode(bodyBuffer);

  let payload: unknown;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return jsonResponse(request, { error: 'Invalid JSON' }, 400, env);
  }

  if (!isValidSyncPayload(payload)) {
    return jsonResponse(request, { error: 'Invalid payload' }, 400, env);
  }

  if (await isRateLimited(request, env.ISSUE_RATE_LIMITER)) {
    return jsonResponse(request, { error: 'Too Many Requests' }, 429, env);
  }

  const code = await generateUniqueCode(env.SYNC_KV);
  await env.SYNC_KV.put(code, rawBody, { expirationTtl: TTL_SECONDS });

  const expiresAt = formatExpiresAt(Date.now() + TTL_SECONDS * 1000);

  return jsonResponse(request, { code, expires_at: expiresAt }, 200, env);
}

async function handleGetSync(request: Request, rawCode: string, env: Env): Promise<Response> {
  const code = rawCode.toUpperCase();

  if (!CODE_PATTERN.test(code)) {
    return jsonResponse(request, { error: 'Not Found' }, 404, env);
  }

  // 超過した相手に中身を返さず、KVの読み込みも発生させないよう、KVを読む前に数える。
  if (await isRateLimited(request, env.READ_RATE_LIMITER)) {
    return jsonResponse(request, { error: 'Too Many Requests' }, 429, env);
  }

  const value = await env.SYNC_KV.get(code);
  if (value === null) {
    return jsonResponse(request, { error: 'Not Found' }, 404, env);
  }

  // delete失敗時もクライアントは取得自体には成功しているため、
  // ログにのみ残しレスポンスは通常通り返す(取得可否の一貫性を優先)。
  try {
    await env.SYNC_KV.delete(code);
  } catch (err) {
    console.error('Failed to delete sync code after retrieval', err);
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

    if (request.method === 'POST' && url.pathname === '/sync') {
      try {
        return await handlePostSync(request, env);
      } catch (err) {
        console.error(err);
        return jsonResponse(request, { error: 'Internal Server Error' }, 500, env);
      }
    }

    const getSyncMatch = url.pathname.match(/^\/sync\/([^/]+)$/);
    if (request.method === 'GET' && getSyncMatch) {
      const code = getSyncMatch[1];
      if (code === undefined) {
        return jsonResponse(request, { error: 'Not Found' }, 404, env);
      }
      try {
        return await handleGetSync(request, code, env);
      } catch (err) {
        console.error(err);
        return jsonResponse(request, { error: 'Internal Server Error' }, 500, env);
      }
    }

    return jsonResponse(request, { error: 'Not Found' }, 404, env);
  },
} satisfies ExportedHandler<Env>;

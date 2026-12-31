# yamanashi-event-sync-backend

A short-lived relay server used by the [yamanashi-event-frontend](https://github.com/yuukis/yamanashi-event-frontend) multi-device sync feature ([frontend#60](https://github.com/yuukis/yamanashi-event-frontend/issues/60)).

Built on Cloudflare Workers + Workers KV. Data (such as a list of "planning to attend" event UIDs and self-introduction cards) is registered and issued a 6-character code, which can then be read on another device to retrieve the original data. Data is stored in KV for 10 minutes only. Until it expires, it can be read any number of times with the same code, by anyone who has the code. This service has no authentication or account features — it is for anonymous, short-lived use only.

Note: Workers KV is eventually consistent. A newly issued code can take up to about 60 seconds to become visible in other Cloudflare locations, so a read right after issuing may briefly return `404`.

## API

### `POST /sync`

Registers data and issues a 6-character code.

The request body is JSON in one of two versions.

#### Version 1 (100KB limit)

```json
{ "version": 1, "uids": ["event_383282@connpass.com", "event_384783@connpass.com"] }
```

- `uids` must be a non-empty array of strings
- Unknown fields, and `uids` that are empty, over 200 characters or contain control or bidirectional control characters, are accepted but not stored. If no `uids` are left, the request is rejected

#### Version 2 (2MB limit)

Also carries self-introduction cards: the user's own card and the cards received from others.

```json
{
  "version": 2,
  "uids": ["event_383282@connpass.com"],
  "card": {
    "name": "やまなし",
    "profile_url": "https://github.com/yamanashi",
    "avatar": "data:image/webp;base64,UklGR...",
    "groups": ["key1", "key2"],
    "events": ["event_123456@connpass.com"],
    "seen_marked_uids": ["event_123456@connpass.com"]
  },
  "received_cards": [
    {
      "code": "A3K9P2",
      "issued_on": "20261231",
      "received_at": "2026-12-31T03:00:00.000Z",
      "name": "ぶどう",
      "groups": ["key1"],
      "events": [],
      "place": "event_789012@connpass.com",
      "place_title": "もくもく会"
    }
  ]
}
```

| Field            | Required | Rules                                                      |
| ---------------- | -------- | ---------------------------------------------------------- |
| `version`        | yes      | Must be `2`                                                |
| `uids`           | yes      | Array of up to 5,000 event UIDs (may be empty), 1–200 characters each |
| `card`           | no       | The user's own card (see below)                            |
| `received_cards` | no       | Array of up to 200 received cards (see below)              |

At least one of `uids`, `card` and `received_cards` must have content.

`name`, `profile_url`, `avatar`, `groups` and `events` follow the same rules as in [`POST /card`](#post-card), in both `card` and `received_cards`. The other fields are:

| Field                             | Required | Rules                                                                                |
| --------------------------------- | -------- | ------------------------------------------------------------------------------------ |
| `card.seen_marked_uids`           | yes      | Array of up to 2,000 event UIDs (may be empty), 1–200 characters each                |
| `received_cards[].code`           | yes      | A 6-character card code, in upper case                                               |
| `received_cards[].issued_on`      | yes      | The day the card was issued, as an existing date in `YYYYMMDD` form                  |
| `received_cards[].received_at`    | yes      | An ISO 8601 date and time with a UTC offset (or `Z`), up to 40 characters            |
| `received_cards[].place`          | no       | One event UID, 1–200 characters                                                      |
| `received_cards[].place_title`    | no       | Up to 200 characters                                                                 |

As in `POST /card`, unknown fields, `null`, control characters and bidirectional control characters are rejected. If any one item is invalid, the whole request is rejected.

Response (200):

```json
{ "code": "A3K9P2", "expires_at": "2026-07-18T12:10:00+09:00" }
```

Errors:

- `400` — invalid request body (malformed JSON, unknown `version`, invalid fields, or nothing to transfer)
- `413` — payload exceeds the limit of its version
- `429` — too many requests from the same client (see [Rate limits](#rate-limits))

### `GET /sync/:code`

Retrieves the data associated with a code. `code` is case-insensitive.

- The same code can be read any number of times until it expires (10 minutes after it was issued)
- Returns `404` if the code does not exist or has expired
- Returns `429` if there are too many requests from the same client (see [Rate limits](#rate-limits))

Response (200): the registered data, in the version it was sent in.

```json
{ "version": 1, "uids": ["event_383282@connpass.com", "event_384783@connpass.com"] }
```

As with `GET /card/:code`, clients must re-check the contents of cards before using them.

### `POST /card`

Registers a self-introduction card ([frontend#224](https://github.com/yuukis/yamanashi-event-frontend/issues/224)) and issues a 6-character code. The response has the same form as `POST /sync`.

Request body (JSON, 20KB limit):

```json
{
  "version": 1,
  "name": "やまなし",
  "profile_url": "https://github.com/yamanashi",
  "avatar": "data:image/webp;base64,UklGR...",
  "groups": ["key1", "key2"],
  "events": ["event_123456@connpass.com"],
  "place": "event_789012@connpass.com"
}
```

| Field         | Required | Rules                                                                                                      |
| ------------- | -------- | ---------------------------------------------------------------------------------------------------------- |
| `version`     | yes      | Must be `1`                                                                                                |
| `name`        | no       | Up to 20 characters                                                                                        |
| `profile_url` | no       | A valid URL starting with `https://` (case-insensitive), up to 200 characters. No username, password, whitespace or backslash |
| `avatar`      | no       | A base64 `data:` URL of a WebP or JPEG image, up to 16,384 characters (see below)                          |
| `groups`      | yes      | Array of up to 5 group keys (may be empty), 1–200 characters each                                          |
| `events`      | yes      | Array of up to 5 event UIDs (may be empty), 1–200 characters each                                          |
| `place`       | no       | One event UID, 1–200 characters                                                                            |

- Omit optional fields that have no value; `null` is rejected
- Unknown fields are rejected
- Control characters (including line breaks) and bidirectional control characters are rejected in every string
- Characters are counted as Unicode code points
- `avatar` must start with `data:image/webp;base64,` or `data:image/jpeg;base64,`, be decodable as base64, and contain a still image of the declared type no larger than 96×96 pixels. A WebP image may have at most 15 chunks before its image data. Other types, including SVG, are rejected

Errors:

- `400` — invalid request body
- `413` — payload exceeds 20KB
- `429` — too many requests from the same client (see [Rate limits](#rate-limits))

### `GET /card/:code`

Retrieves the card associated with a code. It behaves the same as `GET /sync/:code`. Sync codes and card codes are separate: using one with the other endpoint returns `404`.

`name` and `profile_url` are free input from the sender. Clients must display `name` as plain text and re-check `profile_url` before linking to it. `avatar` is returned as sent; only its headers are checked, so clients must display it only as an image.

### Rate limits

| Endpoint          | Limit per client       | What is counted                                                    |
| ----------------- | ---------------------- | ------------------------------------------------------------------ |
| `GET /sync/:code` | 60 requests per minute | Every read of a well-formed code, whether or not the code is found |
| `POST /sync`      | 10 requests per minute | Every request, valid or not, unless its `Content-Length` is over the limit |
| `GET /card/:code` | 60 requests per minute | Same as `GET /sync/:code`                                          |
| `POST /card`      | 20 requests per minute | Same as `POST /sync`                                               |

Each endpoint is counted separately.

Requests over the limit get `429` with `{ "error": "Too Many Requests" }`.

- A client is identified by its IP address. IPv6 addresses are grouped by their first 64 bits. People on the same network (e.g. venue Wi-Fi) may share one limit.
- The limits use the [Workers Rate Limiting binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/), configured in the `[[ratelimits]]` sections of `wrangler.toml`. Counts are approximate and separate for each Cloudflare location. Each `namespace_id` must be unique within the Cloudflare account.

## Local development

```bash
npm install
npm run dev
```

`wrangler dev` starts the Worker locally (using a local KV store automatically).

### Tests

```bash
npm test
```

Runs tests inside the Workers runtime via `vitest` + `@cloudflare/vitest-pool-workers`.

### Type checking

```bash
npm run typecheck
```

## Deployment

```bash
npx wrangler login

# First time only: create the KV namespace and set the resulting IDs in wrangler.toml
npx wrangler kv namespace create SYNC_KV
npx wrangler kv namespace create SYNC_KV --preview

npm run deploy
```

Replace the `id` / `preview_id` values in the `[[kv_namespaces]]` section of `wrangler.toml` with the namespace IDs created by the commands above.

## Environment variables

| Variable               | Description                                                                    | Default                     |
| ----------------------- | -------------------------------------------------------------------------------- | ---------------------------- |
| `ALLOWED_ORIGIN`       | CORS-allowed origin (a single origin only; wildcards are not supported)          | `https://hub.yamanashi.dev` |
| `EXTRA_ALLOWED_ORIGIN` | An additional CORS-allowed origin (also a single origin; optional)               | _(none)_                     |

`ALLOWED_ORIGIN` is set in the `[vars]` section of `wrangler.toml` and is public (visible in this repository). To prevent abuse of this service for relaying data from arbitrary origins, wildcards (`*`) and multiple origins in one variable are intentionally unsupported — each variable holds exactly one origin.

`EXTRA_ALLOWED_ORIGIN` is meant for an origin you don't want to expose in the repo (e.g. an internal dev environment hostname). Set it as a Cloudflare **secret** instead of a `[vars]` entry, so it's never committed:

```bash
npx wrangler secret put EXTRA_ALLOWED_ORIGIN
```

For local development, put it in a `.dev.vars` file (already gitignored) instead:

```
EXTRA_ALLOWED_ORIGIN=https://your-dev-host.example.com
```

## License

Distributed under the Apache License, Version 2.0. See [LICENSE](LICENSE) for more information.

/**
 * Minimal Meta Graph API client for the social publisher.
 *
 * Every call goes to graph.facebook.com (the "Instagram API with Facebook
 * Login" host). That route is the only one that supports deleting Instagram
 * media, and it lets one System User token cover both the Facebook Page and
 * the Instagram account linked to it.
 */

export const GRAPH_VERSION = process.env.META_GRAPH_VERSION?.trim() || 'v26.0';
const GRAPH_HOST = 'https://graph.facebook.com';

/** Meta answered with an error body: the request reached Meta and was refused. */
export class GraphError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code?: number,
    public readonly subcode?: number,
    public readonly body?: unknown
  ) {
    super(message);
    this.name = 'GraphError';
  }
}

/**
 * We never learned whether Meta acted on the request (network failure,
 * timeout). For a publish call this means the post MAY be live, so callers
 * must not blindly retry.
 */
export class GraphUnknownOutcome extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GraphUnknownOutcome';
  }
}

type Params = Record<string, string | number | boolean | undefined>;

export async function graph<T = any>(
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  token: string,
  params: Params = {},
  timeoutMs = 20_000
): Promise<T> {
  const url = new URL(`${GRAPH_HOST}/${GRAPH_VERSION}/${path.replace(/^\//, '')}`);
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined) continue;
    if (method === 'GET' || method === 'DELETE') url.searchParams.set(k, String(v));
    else body.set(k, String(v));
  }

  let res: Response;
  try {
    res = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(method === 'POST' ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
      },
      body: method === 'POST' ? body : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new GraphUnknownOutcome(`${method} ${path}: ${(err as Error).message}`);
  }

  const text = await res.text();
  let json: any;
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    if (!res.ok) throw new GraphError(`${method} ${path}: HTTP ${res.status} ${text.slice(0, 300)}`, res.status);
    throw new GraphUnknownOutcome(`${method} ${path}: unreadable response ${text.slice(0, 300)}`);
  }

  if (!res.ok || json?.error) {
    const e = json?.error ?? {};
    // A 5xx from Meta does not tell us whether the action happened.
    if (res.status >= 500 && !e.code) {
      throw new GraphUnknownOutcome(`${method} ${path}: HTTP ${res.status}`);
    }
    const msg = [e.message, e.error_user_msg].filter(Boolean).join(' | ') || `HTTP ${res.status}`;
    throw new GraphError(`${method} ${path}: ${msg}`, res.status, e.code, e.error_subcode, json);
  }
  return json as T;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

import { GraphError, GraphUnknownOutcome } from '../social/graph';

/**
 * Minimal client for LinkedIn's versioned REST API (api.linkedin.com/rest).
 *
 * Errors reuse the publisher's two classes so the runner treats LinkedIn the
 * same way as Meta: GraphError = LinkedIn refused it (nothing happened),
 * GraphUnknownOutcome = we never heard back (it may have happened).
 *
 * LinkedIn supports each monthly version for about a year. Set
 * LINKEDIN_API_VERSION (YYYYMM) to move forward without a code change.
 */
export const LINKEDIN_VERSION = process.env.LINKEDIN_API_VERSION?.trim() || '202611';
const REST = 'https://api.linkedin.com/rest';

export class LinkedInError extends GraphError {}

type Method = 'GET' | 'POST' | 'DELETE';

export interface LiResponse<T = any> {
  status: number;
  data: T;
  /** Id of an entity LinkedIn just created (x-restli-id header), if any. */
  createdId: string | null;
}

/**
 * path: after /rest, e.g. "/posts" or "/adAccounts/123/adCampaigns".
 * query: a raw query string already in Rest.li form (see restliQuery).
 */
export async function li<T = any>(
  method: Method,
  path: string,
  token: string,
  opts: { query?: string; body?: unknown; restliMethod?: string; timeoutMs?: number } = {}
): Promise<LiResponse<T>> {
  const url = `${REST}${path}${opts.query ? `?${opts.query}` : ''}`;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    'LinkedIn-Version': LINKEDIN_VERSION,
    'X-Restli-Protocol-Version': '2.0.0',
  };
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  if (opts.restliMethod) headers['X-RestLi-Method'] = opts.restliMethod;

  let res: Response;
  try {
    res = await fetch(url, {
      method,
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal: AbortSignal.timeout(opts.timeoutMs ?? 20_000),
    });
  } catch (err) {
    throw new GraphUnknownOutcome(`LinkedIn ${method} ${path}: ${(err as Error).message}`);
  }
  return readResponse<T>(res, method, path);
}

async function readResponse<T>(res: Response, method: string, path: string): Promise<LiResponse<T>> {
  const text = await res.text();
  let json: any = {};
  if (text) {
    try { json = JSON.parse(text); } catch { json = { raw: text.slice(0, 300) }; }
  }
  if (!res.ok) {
    // A 5xx does not tell us whether LinkedIn acted on a write.
    if (res.status >= 500 && method !== 'GET') throw new GraphUnknownOutcome(`LinkedIn ${method} ${path}: HTTP ${res.status}`);
    const msg = json.message || json.error_description || json.raw || `HTTP ${res.status}`;
    throw new LinkedInError(`LinkedIn ${method} ${path}: ${msg}`, res.status, json.serviceErrorCode, undefined, json);
  }
  return { status: res.status, data: json as T, createdId: res.headers.get('x-restli-id') };
}

/** Upload raw bytes to a pre-signed LinkedIn upload URL. Returns the ETag (needed for video parts). */
export async function uploadBytes(uploadUrl: string, token: string, bytes: ArrayBuffer, contentType: string): Promise<string | null> {
  let res: Response;
  try {
    res = await fetch(uploadUrl, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': contentType },
      body: bytes,
      signal: AbortSignal.timeout(45_000),
    });
  } catch (err) {
    // Nothing is public yet, so this is an ordinary (retryable) failure.
    throw new LinkedInError(`LinkedIn upload: ${(err as Error).message}`, 503);
  }
  if (!res.ok) throw new LinkedInError(`LinkedIn upload: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`, res.status);
  return res.headers.get('etag');
}

// ---------------------------------------------------------------------------
// Rest.li 2.0 encoding for query strings: objects are (k:v,k2:v2), lists are
// List(a,b), and reserved characters inside values are percent-encoded.
// ---------------------------------------------------------------------------
const encodeValue = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

export function restli(value: unknown): string {
  if (Array.isArray(value)) return `List(${value.map(restli).join(',')})`;
  if (value && typeof value === 'object') {
    return `(${Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => `${encodeValue(k)}:${restli(v)}`)
      .join(',')})`;
  }
  return encodeValue(String(value));
}

/** Builds a query string; each value is Rest.li encoded. */
export function restliQuery(params: Record<string, unknown>): string {
  return Object.entries(params)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${encodeValue(k)}=${restli(v)}`)
    .join('&');
}

/** Path segment for a URN key, e.g. /posts/urn%3Ali%3Ashare%3A123 */
export const urnKey = (urn: string) => encodeURIComponent(urn);

export const orgUrn = (id: string | number) => `urn:li:organization:${id}`;
export const adAccountUrn = (id: string | number) => `urn:li:sponsoredAccount:${id}`;
export const campaignGroupUrn = (id: string | number) => `urn:li:sponsoredCampaignGroup:${id}`;
export const campaignUrn = (id: string | number) => `urn:li:sponsoredCampaign:${id}`;
/** Last part of a URN: urn:li:organization:123 -> 123 */
export const urnId = (urn: string) => urn.slice(urn.lastIndexOf(':') + 1);

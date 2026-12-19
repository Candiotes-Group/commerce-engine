/**
 * Google sign-in for the app's Drive reads, without a key file.
 *
 * Vercel gives each function request a short-lived OIDC token that proves
 * "this is team X, project Y, environment Z". Google's Security Token Service
 * trusts that token through a workload identity pool (set up once in Google
 * Cloud), and the pool may act as one service account, which only has Viewer
 * access to the clients' posts folders. So no secret is stored anywhere:
 *
 *   Vercel OIDC token -> Google STS federated token -> service account token
 *
 * Needs, in Vercel: GCP_PROJECT_NUMBER, GCP_WORKLOAD_IDENTITY_POOL_ID,
 * GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID, GCP_SERVICE_ACCOUNT_EMAIL, and
 * "Secure backend access with OIDC federation" switched on for the project.
 * See docs/social-publisher.md.
 *
 * This file imports nothing from the app, so it can be tested on its own.
 */

const STS_URL = 'https://sts.googleapis.com/v1/token';
const IAM_CREDENTIALS = 'https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts';
const REQUEST_CONTEXT = Symbol.for('@vercel/request-context');

export class GoogleAuthError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

export interface KeylessConfig {
  projectNumber: string;
  poolId: string;
  providerId: string;
  serviceAccountEmail: string;
}

/** The keyless settings, or null when none of them is set (the app then uses a key file, if any). */
export function keylessConfig(env: Record<string, string | undefined> = process.env): KeylessConfig | null {
  const values = {
    projectNumber: env.GCP_PROJECT_NUMBER?.trim(),
    poolId: env.GCP_WORKLOAD_IDENTITY_POOL_ID?.trim(),
    providerId: env.GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID?.trim(),
    serviceAccountEmail: env.GCP_SERVICE_ACCOUNT_EMAIL?.trim(),
  };
  const names: Record<keyof typeof values, string> = {
    projectNumber: 'GCP_PROJECT_NUMBER',
    poolId: 'GCP_WORKLOAD_IDENTITY_POOL_ID',
    providerId: 'GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID',
    serviceAccountEmail: 'GCP_SERVICE_ACCOUNT_EMAIL',
  };
  const missing = (Object.keys(values) as (keyof typeof values)[]).filter((k) => !values[k]);
  if (missing.length === 4) return null;
  if (missing.length) {
    throw new GoogleAuthError(`Google Drive keyless sign-in is half set up: ${missing.map((k) => names[k]).join(', ')} missing`, 400);
  }
  if (!/^\d+$/.test(values.projectNumber!)) throw new GoogleAuthError('GCP_PROJECT_NUMBER must be the project number (digits), not the project id', 400);
  if (!/\.iam\.gserviceaccount\.com$/.test(values.serviceAccountEmail!)) {
    throw new GoogleAuthError('GCP_SERVICE_ACCOUNT_EMAIL must be a service account address (…iam.gserviceaccount.com)', 400);
  }
  return values as KeylessConfig;
}

/**
 * The Vercel OIDC token for this request: the x-vercel-oidc-token request
 * header (deployed functions) or VERCEL_OIDC_TOKEN (vercel dev / builds).
 * Same lookup as Vercel's own @vercel/oidc getVercelOidcTokenSync.
 */
export function vercelOidcToken(): string {
  const ctx = (globalThis as Record<symbol, { get?: () => { headers?: Record<string, string | undefined> } } | undefined>)[REQUEST_CONTEXT];
  const token = ctx?.get?.()?.headers?.['x-vercel-oidc-token'] ?? process.env.VERCEL_OIDC_TOKEN;
  if (!token) {
    throw new GoogleAuthError('No Vercel OIDC token on this request: switch on "Secure backend access with OIDC federation" in the Vercel project settings and redeploy', 400);
  }
  return token;
}

async function postJson(url: string, body: unknown, what: string, bearer?: string): Promise<Record<string, unknown>> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    throw new GoogleAuthError(`${what} could not be reached: ${(err as Error).message}`, 503);
  }
  const json = await res.json().catch(() => ({})) as Record<string, unknown>;
  if (!res.ok) {
    const e = json.error as { message?: string; status?: string } | string | undefined;
    const detail = typeof e === 'string' ? `${e}${json.error_description ? `: ${json.error_description}` : ''}` : (e?.message ?? `HTTP ${res.status}`);
    throw new GoogleAuthError(`${what} refused: ${detail}`, res.status >= 500 || res.status === 429 ? 503 : 400);
  }
  return json;
}

/**
 * A read-only token for the service account, made from the Vercel OIDC token.
 * Returns the token and when it expires (ms since epoch).
 */
export async function keylessAccessToken(cfg: KeylessConfig, scopes: string[], subjectToken = vercelOidcToken()): Promise<{ token: string; expires: number }> {
  const audience = `//iam.googleapis.com/projects/${cfg.projectNumber}/locations/global/workloadIdentityPools/${cfg.poolId}/providers/${cfg.providerId}`;
  const sts = await postJson(STS_URL, {
    grantType: 'urn:ietf:params:oauth:grant-type:token-exchange',
    audience,
    scope: 'https://www.googleapis.com/auth/cloud-platform',
    requestedTokenType: 'urn:ietf:params:oauth:token-type:access_token',
    subjectTokenType: 'urn:ietf:params:oauth:token-type:jwt',
    subjectToken,
  }, 'Google token exchange (workload identity pool)');
  const federated = typeof sts.access_token === 'string' ? sts.access_token : '';
  if (!federated) throw new GoogleAuthError('Google token exchange gave no token', 502);

  const sa = await postJson(
    `${IAM_CREDENTIALS}/${encodeURIComponent(cfg.serviceAccountEmail)}:generateAccessToken`,
    { scope: scopes, lifetime: '3600s' },
    'Google service account sign-in (needs the Workload Identity User role for this Vercel project)',
    federated,
  );
  const token = typeof sa.accessToken === 'string' ? sa.accessToken : '';
  if (!token) throw new GoogleAuthError('Google service account sign-in gave no token', 502);
  const expires = typeof sa.expireTime === 'string' ? Date.parse(sa.expireTime) : NaN;
  return { token, expires: Number.isFinite(expires) ? expires : Date.now() + 3_600_000 };
}

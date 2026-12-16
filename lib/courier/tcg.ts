/**
 * The Courier Guy tracking (their portal runs on ShipLogic).
 *
 * GET {base}/tracking/shipments?tracking_reference=<waybill>, with the
 * client's API key as a bearer token. The key is made in The Courier Guy
 * portal (Settings > API Keys) and lives only in a Vercel environment
 * variable: TCG_API_KEY_<SLUG> (e.g. TCG_API_KEY_BELORA), falling back to
 * TCG_API_KEY. It is never stored in the database or this repo.
 */
const DEFAULT_BASE_URL = 'https://api.portal.thecourierguy.co.za';

export function tcgApiKeyFor(slug: string): string | null {
  const perClient = process.env[`TCG_API_KEY_${slug.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`]?.trim();
  return perClient || process.env.TCG_API_KEY?.trim() || null;
}

export interface TcgTrackingResult {
  delivered: boolean;
  status: string | null;
  deliveredAt: string | null;
}

interface TcgEvent {
  status?: string;
  date?: string;
  time?: string;
}

function isDelivered(status: unknown): boolean {
  return typeof status === 'string' && status.trim().toLowerCase() === 'delivered';
}

export async function getTcgTracking(apiKey: string, trackingReference: string): Promise<TcgTrackingResult> {
  const base = (process.env.TCG_API_BASE_URL?.trim() || DEFAULT_BASE_URL).replace(/\/+$/, '');
  const url = `${base}/tracking/shipments?tracking_reference=${encodeURIComponent(trackingReference)}`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' } });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Courier Guy tracking error ${res.status} for ${trackingReference}: ${body.slice(0, 300)}`);
  }
  const data: any = await res.json();
  // The response is { shipments: [...] }; accept a bare shipment too.
  const shipment: any = Array.isArray(data?.shipments) ? data.shipments[0] : data;
  if (!shipment) return { delivered: false, status: null, deliveredAt: null };

  const events: TcgEvent[] = Array.isArray(shipment.tracking_events)
    ? shipment.tracking_events
    : Array.isArray(shipment.checkpoints)
      ? shipment.checkpoints
      : [];
  const deliveredEvent = events.find((e) => isDelivered(e?.status));
  const status: string | null = typeof shipment.status === 'string' ? shipment.status : null;

  return {
    delivered: isDelivered(status) || Boolean(deliveredEvent),
    status,
    deliveredAt: deliveredEvent?.date ?? null,
  };
}

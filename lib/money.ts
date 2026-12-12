/**
 * Shopify sends totals as "348.00". The order confirmation template already
 * puts the R in front ("Total: R{{2}}"), and Belora writes prices as R348,
 * so drop the cents when they are zero and keep them otherwise (R348.50).
 */
export function formatAmount(amount: string | number | null | undefined): string {
  const n = Number(amount);
  if (!Number.isFinite(n)) return String(amount ?? '');
  return Number.isInteger(n) ? String(n) : n.toFixed(2);
}

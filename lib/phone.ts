/**
 * Strip everything except digits and a leading +, so the same customer's
 * number compares equal however Shopify or Meta happened to format it
 * (spaces, dashes, parentheses, missing +).
 */
export function normalizePhone(phone: string): string {
  return phone.replace(/[^\d+]/g, '');
}

/**
 * The number in the international form the WhatsApp Cloud API needs
 * (country code, digits only). Shopify checkouts often hold a local South
 * African number such as 0XX XXX XXXX (10 digits starting with 0), which WhatsApp cannot deliver to as
 * is, so a 10-digit number starting with 0 gets the default country code
 * in place of the 0. Numbers that already carry a country code (with + or
 * 00, or starting 27) are kept as they are.
 */
export function toWhatsAppNumber(phone: string, defaultCountryCode = '27'): string {
  const digits = normalizePhone(phone);
  if (digits.startsWith('+')) return digits.slice(1);
  if (digits.startsWith('00')) return digits.slice(2);
  if (digits.startsWith('0') && digits.length === 10) return defaultCountryCode + digits.slice(1);
  return digits;
}

// Which numbers HoldPilot may dial when calling a real business.
// It only ever dials numbers that came from the business lookup, never one a caller reads out.
export function checkBusinessNumber(e164, cfg) {
  if (!/^\+1\d{10}$/.test(e164 || '')) return 'it is not a US phone number';
  const area = e164.slice(2, 5);
  const exchange = e164.slice(5, 8);
  if (/^[2-9]11$/.test(area) || /^[2-9]11$/.test(exchange)) return 'it is a service number';
  if (['988'].includes(area)) return 'it is a crisis line';
  if (/^(900|976)$/.test(area)) return 'it is a premium-rate number';
  const own = new Set([cfg.holdpilotNumber, cfg.businessNumber, ...cfg.ownerNumbers]);
  if (own.has(e164)) return 'it is one of our own numbers';
  return null;
}

export const isOwner = (from, cfg) => cfg.ownerNumbers.includes(from);

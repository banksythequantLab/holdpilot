// Business lookup with Google Places Text Search (New). Phone number fields are billed
// at the Text Search Enterprise tier, so we ask for as few results and fields as we need.
const FIELDS = [
  'places.id', 'places.displayName', 'places.formattedAddress', 'places.shortFormattedAddress',
  'places.internationalPhoneNumber', 'places.nationalPhoneNumber', 'places.businessStatus',
  'places.currentOpeningHours', // same Enterprise tier as the phone number, so no extra charge
].join(',');

// "Wednesday: 9:30 AM – 9:30 PM" for today, in the business's area.
export function hoursToday(p, tz = 'America/New_York', now = new Date()) {
  const day = now.toLocaleDateString('en-US', { weekday: 'long', timeZone: tz });
  const line = (p.currentOpeningHours?.weekdayDescriptions || []).find((d) => d.startsWith(day));
  return line ? line.slice(day.length + 1).trim().replace(/\u2009|\u202f/g, ' ') : null;
}

export function toE164(intl) {
  const digits = String(intl || '').replace(/[^\d+]/g, '');
  if (/^\+\d{8,15}$/.test(digits)) return digits;
  const d = digits.replace(/\D/g, '');
  if (d.length === 10) return `+1${d}`;
  if (d.length === 11 && d.startsWith('1')) return `+${d}`;
  return null;
}

export function createPlaces(cfg, fetchImpl = globalThis.fetch) {
  if (!cfg.placesKey) return null;
  const [lat, lng, radius] = cfg.placesBias;
  return {
    async search(query) {
      const body = { textQuery: query, pageSize: 5 };
      if ([lat, lng, radius].every(Number.isFinite)) {
        body.locationBias = { circle: { center: { latitude: lat, longitude: lng }, radius: Math.min(radius, 50000) } };
      }
      const request = () => fetchImpl('https://places.googleapis.com/v1/places:searchText', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': cfg.placesKey, 'X-Goog-FieldMask': FIELDS },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(5000),
      });
      let res;
      try { res = await request(); } catch { res = await request(); } // one retry on a network blip
      if (!res.ok) throw new Error(`Places lookup failed: HTTP ${res.status}`);
      const data = await res.json();
      return (data.places || [])
        .filter((p) => p.businessStatus !== 'CLOSED_PERMANENTLY')
        .map((p) => ({
          id: p.id,
          name: p.displayName?.text || 'the business',
          address: p.shortFormattedAddress || p.formattedAddress || '',
          number: toE164(p.internationalPhoneNumber || p.nationalPhoneNumber),
          hoursToday: hoursToday(p),
          openNow: p.currentOpeningHours?.openNow,
        }))
        .filter((p) => p.number);
    },
  };
}

import tzlookup from '@photostructure/tz-lookup';

export function safeTzLookup(lat, lon) {
  try {
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return 'UTC';
    const clampedLat = Math.max(-89.9, Math.min(89.9, lat));
    const wrappedLon = ((((lon + 180) % 360) + 360) % 360) - 180;
    return tzlookup(clampedLat, wrappedLon) || 'UTC';
  } catch {
    return 'UTC';
  }
}

export function isDayInTimezone(timezone) {
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: timezone || 'UTC',
      hour: '2-digit',
      hour12: false,
    }).formatToParts(new Date());
    const hr = Number(parts.find((p) => p.type === 'hour')?.value ?? 12);
    return hr >= 6 && hr < 18 ? 1 : 0;
  } catch {
    return 1;
  }
}

export function metSymbolToWmo(symbol = '') {
  const s = String(symbol).toLowerCase();
  if (s.includes('thunder')) return 95;
  if (s.includes('heavysnow')) return 75;
  if (s.includes('snow')) return 71;
  if (s.includes('heavyrain')) return 65;
  if (s.includes('rainshowers')) return 80;
  if (s.includes('lightrain')) return 61;
  if (s.includes('rain') || s.includes('sleet')) return 63;
  if (s.includes('fog')) return 45;
  if (s.includes('cloudy')) return 3;
  if (s.includes('partlycloudy')) return 2;
  if (s.includes('fair')) return 1;
  if (s.includes('clearsky')) return 0;
  return 2;
}

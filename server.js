import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { getAllCameras, fetchSingaporeFreshImage, getAllowedMediaHosts } from './src/cameraSources.js';
import { safeTzLookup, isDayInTimezone, metSymbolToWmo } from './src/tzHelper.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const PORT = Number(process.env.PORT) || 3847;
const HOST = process.env.HOST || '0.0.0.0';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

const apiCache = new Map();
function getApiCache(key, ttlMs) {
  const hit = apiCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.ts > ttlMs) return null;
  return hit.data;
}
function setApiCache(key, data) {
  apiCache.set(key, { ts: Date.now(), data });
  return data;
}

function sendJson(req, res, status, data) {
  const raw = Buffer.from(JSON.stringify(data), 'utf8');
  const acceptEnc = String(req?.headers?.['accept-encoding'] || '');
  if (raw.length > 2048 && acceptEnc.includes('gzip')) {
    const gz = zlib.gzipSync(raw);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Encoding': 'gzip',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-store',
    });
    res.end(gz);
    return;
  }
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-store',
  });
  res.end(raw);
}

function isAllowedMediaUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    const { hosts, suffixes, isPrivateHost } = getAllowedMediaHosts();
    const host = u.hostname.toLowerCase();
    if (isPrivateHost(host)) return false;
    if (hosts.has(host)) return true;
    return suffixes.some((sfx) => host.endsWith(sfx) || host === sfx.slice(1));
  } catch {
    return false;
  }
}

async function handleHlsProxy(req, reqUrl, res) {
  const target = reqUrl.searchParams.get('url');
  if (!target || !isAllowedMediaUrl(target)) {
    sendJson(req, res, 403, { error: 'Forbidden upstream host for HLS proxy' });
    return;
  }
  try {
    const upstream = await fetch(target, {
      signal: AbortSignal.timeout(9000),
      headers: { 'User-Agent': 'ArgosPersonalAtlas/1.0' },
    });
    if (!upstream.ok) {
      res.writeHead(upstream.status, { 'Access-Control-Allow-Origin': '*' });
      res.end();
      return;
    }
    const contentType = upstream.headers.get('content-type') || '';
    if (target.includes('.m3u8') || contentType.includes('mpegurl')) {
      const playlist = await upstream.text();
      const base = new URL(target);
      const rewritten = playlist
        .split(/\r?\n/)
        .map((line) => {
          const trimmed = line.trim();
          if (!trimmed) return line;
          if (trimmed.startsWith('#')) {
            // Rewrite URI="..." attributes inside tags like #EXT-X-KEY or #EXT-X-MAP
            return line.replace(/URI="([^"]+)"/g, (_, uri) => {
              const resolved = new URL(uri, base).toString();
              return `URI="/api/proxy-hls?url=${encodeURIComponent(resolved)}"`;
            });
          }
          const resolved = new URL(trimmed, base).toString();
          return `/api/proxy-hls?url=${encodeURIComponent(resolved)}`;
        })
        .join('\n');
      res.writeHead(200, {
        'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'no-cache',
      });
      res.end(rewritten);
      return;
    }

    const buf = Buffer.from(await upstream.arrayBuffer());
    res.writeHead(200, {
      'Content-Type': contentType || 'video/mp2t',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-cache',
    });
    res.end(buf);
  } catch (err) {
    sendJson(req, res, 502, { error: err.message });
  }
}

async function handleImageProxy(req, reqUrl, res) {
  const target = reqUrl.searchParams.get('url');
  if (!target || !isAllowedMediaUrl(target)) {
    sendJson(req, res, 403, { error: 'Forbidden upstream host for image proxy' });
    return;
  }
  try {
    const upstream = await fetch(target, {
      signal: AbortSignal.timeout(7000),
      headers: { 'User-Agent': 'ArgosPersonalAtlas/1.0' },
    });
    if (!upstream.ok) {
      res.writeHead(upstream.status, { 'Access-Control-Allow-Origin': '*' });
      res.end();
      return;
    }
    const contentType = upstream.headers.get('content-type') || 'image/jpeg';
    const buf = Buffer.from(await upstream.arrayBuffer());
    res.writeHead(200, {
      'Content-Type': contentType,
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-store',
    });
    res.end(buf);
  } catch (err) {
    sendJson(req, res, 502, { error: err.message });
  }
}

async function handlePlaceInfo(req, reqUrl, res) {
  const lat = Number(reqUrl.searchParams.get('lat'));
  const lon = Number(reqUrl.searchParams.get('lon'));
  const lang = reqUrl.searchParams.get('lang') === 'en' ? 'en' : 'th';
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
    sendJson(req, res, 400, { error: 'Invalid lat/lon' });
    return;
  }

  const rLat = lat.toFixed(2);
  const rLon = lon.toFixed(2);
  const cacheKey = `place:${rLat},${rLon}:${lang}`;
  const cached = getApiCache(cacheKey, 5 * 60 * 1000);
  if (cached) {
    sendJson(req, res, 200, cached);
    return;
  }

  const weatherUrl = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=temperature_2m,apparent_temperature,relative_humidity_2m,precipitation,cloud_cover,weather_code,wind_speed_10m,wind_direction_10m,wind_gusts_10m,is_day&timezone=auto`;
  const nomUrl = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${lat}&lon=${lon}&accept-language=${lang}`;
  const commonsUrl = `https://commons.wikimedia.org/w/api.php?action=query&generator=geosearch&ggscoord=${lat}|${lon}&ggsradius=10000&ggsnamespace=6&ggslimit=8&prop=imageinfo&iiprop=url|extmetadata&iiurlwidth=640&format=json`;
  const wikiLang = lang === 'th' ? 'th' : 'en';
  const wikiGeoUrl = `https://${wikiLang}.wikipedia.org/w/api.php?action=query&list=geosearch&gscoord=${lat}|${lon}&gsradius=10000&gslimit=3&format=json`;

  const headers = { 'User-Agent': 'ArgosPersonalAtlas/1.0 (github.com/StarlightZipX/argos-personal-atlas)' };
  const exactTz = safeTzLookup(lat, lon);

  const [weatherRes, nomRes, commonsRes, wikiRes] = await Promise.allSettled([
    fetch(weatherUrl, { signal: AbortSignal.timeout(5500), headers }).then(async (r) => {
      if (!r.ok) throw new Error(`Open-Meteo HTTP ${r.status}`);
      return r.json();
    }),
    fetch(nomUrl, { signal: AbortSignal.timeout(5500), headers }).then((r) => r.json()),
    fetch(commonsUrl, { signal: AbortSignal.timeout(5500), headers }).then((r) => r.json()),
    fetch(wikiGeoUrl, { signal: AbortSignal.timeout(5500), headers }).then((r) => r.json()),
  ]);

  let weather = null;
  let timezone = exactTz;
  if (weatherRes.status === 'fulfilled' && weatherRes.value?.current) {
    const w = weatherRes.value;
    timezone = w.timezone || exactTz;
    weather = {
      timezone,
      timezoneAbbr: w.timezone_abbreviation || '',
      elevation: w.elevation,
      ...w.current,
    };
  } else {
    // Fallback to MET Norway Locationforecast (free, no key, global coverage) if Open-Meteo rate-limits cloud IPs
    try {
      const metRes = await fetch(
        `https://api.met.no/weatherapi/locationforecast/2.0/compact?lat=${lat.toFixed(4)}&lon=${lon.toFixed(4)}`,
        { signal: AbortSignal.timeout(5500), headers }
      );
      if (metRes.ok) {
        const met = await metRes.json();
        const ts0 = met?.properties?.timeseries?.[0];
        const inst = ts0?.data?.instant?.details;
        const sym =
          ts0?.data?.next_1_hours?.summary?.symbol_code ||
          ts0?.data?.next_6_hours?.summary?.symbol_code ||
          '';
        if (inst) {
          weather = {
            timezone,
            temperature_2m: inst.air_temperature,
            apparent_temperature: inst.air_temperature,
            relative_humidity_2m: inst.relative_humidity ?? 0,
            cloud_cover: Math.round(inst.cloud_area_fraction ?? 0),
            wind_speed_10m: inst.wind_speed != null ? Number((inst.wind_speed * 3.6).toFixed(1)) : 0,
            weather_code: metSymbolToWmo(sym),
            is_day: isDayInTimezone(timezone),
          };
        }
      }
    } catch {
      // keep timezone accurate even if both weather providers are unreachable
    }
  }

  let place = null;
  if (nomRes.status === 'fulfilled' && nomRes.value && !nomRes.value.error) {
    const addr = nomRes.value.address || {};
    place = {
      displayName: nomRes.value.display_name || '',
      name:
        nomRes.value.name ||
        addr.city ||
        addr.town ||
        addr.village ||
        addr.county ||
        addr.state ||
        addr.country ||
        `${lat.toFixed(3)}, ${lon.toFixed(3)}`,
      city: addr.city || addr.town || addr.village || addr.state || '',
      country: addr.country || '',
      countryCode: (addr.country_code || '').toUpperCase(),
    };
  }

  const photos = [];
  if (commonsRes.status === 'fulfilled') {
    const pages = Object.values(commonsRes.value?.query?.pages || {});
    for (const p of pages) {
      const ii = p?.imageinfo?.[0];
      if (!ii?.thumburl) continue;
      if (/\.(svg|pdf|ogg|webm|tif)$/i.test(p.title || '')) continue;
      photos.push({
        title: (p.title || '').replace(/^File:/i, '').replace(/\.[^.]+$/, ''),
        thumbUrl: ii.thumburl,
        pageUrl: ii.descriptionurl || ii.url,
      });
      if (photos.length >= 6) break;
    }
  }

  let wiki = null;
  let geoHits = wikiRes.status === 'fulfilled' ? wikiRes.value?.query?.geosearch || [] : [];
  let activeWikiLang = wikiLang;
  if (geoHits.length === 0 && wikiLang === 'th') {
    try {
      const enGeo = await fetch(
        `https://en.wikipedia.org/w/api.php?action=query&list=geosearch&gscoord=${lat}|${lon}&gsradius=10000&gslimit=3&format=json`,
        { signal: AbortSignal.timeout(4500), headers }
      ).then((r) => r.json());
      geoHits = enGeo?.query?.geosearch || [];
      activeWikiLang = 'en';
    } catch {
      // ignore
    }
  }

  if (geoHits.length > 0) {
    try {
      const title = encodeURIComponent(geoHits[0].title);
      const sum = await fetch(
        `https://${activeWikiLang}.wikipedia.org/api/rest_v1/page/summary/${title}`,
        { signal: AbortSignal.timeout(4500), headers }
      ).then((r) => r.json());
      if (sum?.extract) {
        wiki = {
          title: sum.title,
          extract: sum.extract,
          url: sum.content_urls?.desktop?.page || '',
          thumbnail: sum.thumbnail?.source || null,
        };
      }
    } catch {
      // ignore
    }
  }

  const payload = { lat, lon, timezone, place, weather, photos, wiki };
  setApiCache(cacheKey, payload);
  sendJson(req, res, 200, payload);
}

async function handleFlights(req, reqUrl, res) {
  const cached = getApiCache('flights', 15 * 1000);
  if (cached) {
    sendJson(req, res, 200, cached);
    return;
  }
  try {
    const lamin = reqUrl.searchParams.get('lamin');
    const lomin = reqUrl.searchParams.get('lomin');
    const lamax = reqUrl.searchParams.get('lamax');
    const lomax = reqUrl.searchParams.get('lomax');
    const qs =
      lamin && lomin && lamax && lomax
        ? `?lamin=${lamin}&lomin=${lomin}&lamax=${lamax}&lomax=${lomax}`
        : '';
    const data = await fetch(`https://opensky-network.org/api/states/all${qs}`, {
      signal: AbortSignal.timeout(7000),
      headers: { 'User-Agent': 'ArgosPersonalAtlas/1.0' },
    }).then((r) => r.json());

    const states = (data?.states || []).filter((s) => s[5] != null && s[6] != null).slice(0, 650);
    const features = states.map((s) => ({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [s[5], s[6]] },
      properties: {
        icao24: s[0],
        callsign: (s[1] || s[0] || 'AIRCRAFT').trim(),
        country: s[2] || '',
        altitudeM: Math.round(s[7] || s[13] || 0),
        onGround: Boolean(s[8]),
        velocityKmh: s[9] != null ? Math.round(s[9] * 3.6) : 0,
        heading: s[10] != null ? Math.round(s[10]) : 0,
      },
    }));

    const fc = { type: 'FeatureCollection', features };
    setApiCache('flights', fc);
    sendJson(req, res, 200, fc);
  } catch (err) {
    sendJson(req, res, 200, { type: 'FeatureCollection', features: [], warning: err.message });
  }
}

async function handleEvents(req, res) {
  const cached = getApiCache('events', 5 * 60 * 1000);
  if (cached) {
    sendJson(req, res, 200, cached);
    return;
  }
  const [eqRes, eonetRes] = await Promise.allSettled([
    fetch('https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/2.5_day.geojson', {
      signal: AbortSignal.timeout(6000),
    }).then((r) => r.json()),
    fetch('https://eonet.gsfc.nasa.gov/api/v3/events?status=open&limit=40', {
      signal: AbortSignal.timeout(6000),
    }).then((r) => r.json()),
  ]);

  const features = [];
  if (eqRes.status === 'fulfilled') {
    for (const f of eqRes.value?.features || []) {
      const coords = f?.geometry?.coordinates;
      if (!coords || coords.length < 2) continue;
      features.push({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [coords[0], coords[1]] },
        properties: {
          kind: 'earthquake',
          title: f.properties?.title || 'Earthquake',
          mag: f.properties?.mag,
          time: f.properties?.time,
          url: f.properties?.url,
        },
      });
    }
  }

  if (eonetRes.status === 'fulfilled') {
    for (const ev of eonetRes.value?.events || []) {
      const g = ev.geometry?.[ev.geometry.length - 1];
      if (!g || g.type !== 'Point' || !Array.isArray(g.coordinates)) continue;
      features.push({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [g.coordinates[0], g.coordinates[1]] },
        properties: {
          kind: 'eonet',
          category: ev.categories?.[0]?.title || 'Natural Event',
          title: ev.title,
          time: g.date,
          url: ev.link || '',
        },
      });
    }
  }

  const fc = { type: 'FeatureCollection', features };
  setApiCache('events', fc);
  sendJson(req, res, 200, fc);
}

async function handleRain(req, res) {
  const cached = getApiCache('rain', 3 * 60 * 1000);
  if (cached) {
    sendJson(req, res, 200, cached);
    return;
  }
  try {
    const data = await fetch('https://api.rainviewer.com/public/weather-maps.json', {
      signal: AbortSignal.timeout(5000),
    }).then((r) => r.json());
    const past = data?.radar?.past || [];
    const latest = past[past.length - 1];
    const payload = {
      tileUrl: latest ? `${data.host}${latest.path}/256/{z}/{x}/{y}/2/1_1.png` : null,
      time: latest?.time || null,
    };
    setApiCache('rain', payload);
    sendJson(req, res, 200, payload);
  } catch (err) {
    sendJson(req, res, 200, { tileUrl: null, error: err.message });
  }
}

async function handleGeocode(req, reqUrl, res) {
  const q = (reqUrl.searchParams.get('q') || '').trim();
  const lang = reqUrl.searchParams.get('lang') === 'en' ? 'en' : 'th';
  if (q.length < 2) {
    sendJson(req, res, 200, { results: [] });
    return;
  }
  try {
    const data = await fetch(
      `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(q)}&count=8&language=${lang}&format=json`,
      { signal: AbortSignal.timeout(5000) }
    ).then((r) => r.json());
    sendJson(req, res, 200, { results: data?.results || [] });
  } catch (err) {
    sendJson(req, res, 200, { results: [], error: err.message });
  }
}

const server = http.createServer(async (req, res) => {
  const reqUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = reqUrl.pathname;

  try {
    if (pathname === '/healthz') {
      sendJson(req, res, 200, { ok: true });
      return;
    }
    if (pathname === '/api/cameras') {
      const bundle = await getAllCameras();
      sendJson(req, res, 200, bundle);
      return;
    }
    if (pathname === '/api/cameras/sg-fresh') {
      const cameraId = reqUrl.searchParams.get('cameraId') || '';
      const imageUrl = await fetchSingaporeFreshImage(cameraId);
      sendJson(req, res, 200, { imageUrl });
      return;
    }
    if (pathname === '/api/proxy-hls') {
      await handleHlsProxy(req, reqUrl, res);
      return;
    }
    if (pathname === '/api/proxy-image') {
      await handleImageProxy(req, reqUrl, res);
      return;
    }
    if (pathname === '/api/place-info') {
      await handlePlaceInfo(req, reqUrl, res);
      return;
    }
    if (pathname === '/api/layers/flights') {
      await handleFlights(req, reqUrl, res);
      return;
    }
    if (pathname === '/api/layers/events') {
      await handleEvents(req, res);
      return;
    }
    if (pathname === '/api/layers/rain') {
      await handleRain(req, res);
      return;
    }
    if (pathname === '/api/geocode') {
      await handleGeocode(req, reqUrl, res);
      return;
    }

    const safeRel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const filePath = path.resolve(PUBLIC_DIR, safeRel);
    if (!filePath.startsWith(PUBLIC_DIR)) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }
    const data = await fs.readFile(filePath);
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(data);
  } catch (err) {
    if (err.code === 'ENOENT') {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
    } else {
      sendJson(req, res, 500, { error: err.message });
    }
  }
});

server.listen(PORT, HOST, () => {
  console.log(`ARGOS Personal Atlas running at http://localhost:${PORT}`);
  // Warm up global camera feeds immediately
  getAllCameras()
    .then((b) => console.log(`Camera cache warmed: ${b.total} native cameras`))
    .catch((e) => console.error('Warmup error:', e.message));
});

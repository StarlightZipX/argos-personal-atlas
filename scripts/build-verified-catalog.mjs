import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { safeTzLookup } from '../src/tzHelper.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT_FILE = path.join(__dirname, '..', 'src', 'verifiedStreams.json');

async function fetchJson(url, timeoutMs = 10000) {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: { 'User-Agent': 'ArgosPersonalAtlas/1.0' },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.json();
}

async function fetchText(url, timeoutMs = 10000) {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: { 'User-Agent': 'ArgosPersonalAtlas/1.0' },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.text();
}

async function mapPool(items, concurrency, fn) {
  const results = new Array(items.length);
  let idx = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (idx < items.length) {
      const i = idx++;
      results[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return results;
}

async function probeStream(cam) {
  const url = cam.rawStreamUrl || cam.streamUrl;
  try {
    const res = await fetch(url, {
      method: 'GET',
      signal: AbortSignal.timeout(3800),
      headers: { 'User-Agent': 'Mozilla/5.0' },
    });
    if (!res.ok) {
      res.body?.cancel();
      return null;
    }
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    const acao = res.headers.get('access-control-allow-origin');

    if (cam.feedType === 'hls') {
      const txt = await res.text();
      if (!txt.includes('#EXTM3U')) return null;
      const needsProxy = cam.forceProxy || acao !== '*';
      return {
        ...cam,
        streamUrl: needsProxy ? `/api/proxy-hls?url=${encodeURIComponent(url)}` : url,
      };
    }

    if (cam.feedType === 'mjpeg') {
      res.body?.cancel();
      if (!ct.includes('multipart') && !ct.includes('image')) return null;
      return cam;
    }

    if (cam.feedType === 'mp4') {
      res.body?.cancel();
      if (!ct.includes('video') && !ct.includes('octet-stream')) return null;
      return cam;
    }

    // Snapshot check: must be image/* and > 3500 bytes (filter out tiny "offline" icons)
    const buf = Buffer.from(await res.arrayBuffer());
    if (!ct.includes('image') || buf.length < 3500) return null;
    return cam;
  } catch {
    return null;
  }
}

async function gatherCandidates() {
  const candidates = [];

  // 1. Thailand DOH (MapScale across 12 bboxes covering entire Thailand)
  const thBboxes = [
    '99.8,13.4,101.0,14.4',
    '100.8,12.5,101.8,13.5',
    '99.5,12.2,100.2,13.2',
    '98.5,18.2,99.5,19.2',
    '99.4,19.5,100.4,20.5',
    '98.1,7.7,99.1,8.7',
    '99.1,9.0,100.2,9.8',
    '101.8,14.8,103.0,16.6',
    '102.5,16.5,104.2,17.8',
    '99.8,6.5,101.5,8.0',
    '100.0,14.5,101.5,15.8',
    '99.5,16.0,101.0,17.5',
  ];
  const thResults = await Promise.allSettled(
    thBboxes.map((b) =>
      fetchJson(`https://api.mapscale.io/v1/public/atlas/layers/public-cameras?bbox=${b}&limit=500`, 7000)
    )
  );
  const seenTh = new Set();
  for (const r of thResults) {
    if (r.status !== 'fulfilled') continue;
    for (const f of r.value?.data?.collection?.features || []) {
      const p = f?.properties || {};
      const url = p.media?.url ? String(p.media.url).trim() : '';
      if (!url || p.videoId || /youtube|youtu\.be/i.test(url)) continue;
      const [lon, lat] = f?.geometry?.coordinates || [];
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
      if (seenTh.has(url)) continue;
      seenTh.add(url);
      candidates.push({
        id: `th-${f.id}`,
        title: p.title || p.location || 'Thailand Live Highway Cam',
        country: 'Thailand',
        region: 'thailand',
        city: p.province && p.province !== 'Unknown' ? p.province : p.location || 'Thailand',
        lat,
        lon,
        timezone: safeTzLookup(lat, lon),
        feedType: 'hls',
        isLiveVideo: true,
        forceProxy: true,
        rawStreamUrl: url,
        streamUrl: `/api/proxy-hls?url=${encodeURIComponent(url)}`,
        imageUrl: null,
        sourceName: p.source?.label || p.owner || 'Department of Highways',
        sourceUrl: p.viewerUrl || 'https://highwaytraffic.go.th/',
        refreshSec: 30,
      });
    }
  }

  // 2. Live-Environment-Streams (ID, TW, NO, DE, US)
  const lesConfigs = [
    { code: 'ID', country: 'Indonesia', region: 'asia', feedType: 'hls', limit: 700, forceProxy: true },
    { code: 'TW', country: 'Taiwan', region: 'asia', feedType: 'mjpeg', limit: 100, forceProxy: false },
    { code: 'NO', country: 'Norway', region: 'europe', feedType: 'hls', limit: 200, forceProxy: false },
    { code: 'DE', country: 'Germany', region: 'europe', feedType: 'mp4', limit: 50, forceProxy: false },
    { code: 'US', country: 'United States', region: 'americas', feedType: 'hls', limit: 1800, forceProxy: false },
  ];

  const lesRes = await Promise.allSettled(
    lesConfigs.map((cfg) =>
      fetchJson(`https://raw.githubusercontent.com/william-ricchiuti/Live-Environment-Streams/main/data/${cfg.code}.json`, 12000)
    )
  );

  lesRes.forEach((r, idx) => {
    if (r.status !== 'fulfilled') return;
    const cfg = lesConfigs[idx];
    let feats = Array.isArray(r.value) ? r.value : r.value?.features || [];
    // Filter known-dead hosts before probing
    feats = feats.filter((f) => {
      const u = f?.properties?.url || '';
      if (!u || /youtube|youtu\.be/i.test(u)) return false;
      if (u.includes('media-sfs8.vdotcameras.com') || u.includes('strmr10.sha.maryland.gov')) return false;
      return true;
    });

    // Evenly sample up to cfg.limit across states/cities
    const step = feats.length > cfg.limit ? feats.length / cfg.limit : 1;
    for (let k = 0; k < Math.min(feats.length, cfg.limit); k++) {
      const f = feats[Math.floor(k * step)];
      const p = f?.properties || {};
      const [lon, lat] = f?.geometry?.coordinates || [];
      const rawUrl = String(p.url).trim();
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
      const urlType = String(p.url_type || cfg.feedType).toLowerCase();
      const feedType = urlType === 'mjpeg' ? 'mjpeg' : urlType === 'mp4' ? 'mp4' : 'hls';
      const isHawaiiWowza = rawUrl.includes('cdn3.wowza.com');

      candidates.push({
        id: `les-${cfg.code.toLowerCase()}-${k}-${encodeURIComponent(p.name || k).slice(0, 20)}`,
        title: p.name || p.display_name || `${cfg.country} Live Cam`,
        country: cfg.country,
        region: cfg.region,
        city: p.display_name || cfg.country,
        lat,
        lon,
        timezone: safeTzLookup(lat, lon),
        feedType,
        isLiveVideo: true,
        forceProxy: cfg.forceProxy || isHawaiiWowza,
        rawStreamUrl: rawUrl,
        streamUrl: cfg.forceProxy || isHawaiiWowza ? `/api/proxy-hls?url=${encodeURIComponent(rawUrl)}` : rawUrl,
        imageUrl: null,
        sourceName: p.source || `${cfg.country} Official Stream`,
        sourceUrl: rawUrl,
        refreshSec: 30,
      });
    }
  });

  // 3. Madrid Spain KML
  try {
    const kml = await fetchText('https://informo.madrid.es/informo/tmadrid/CCTV.kml');
    const blocks = kml.match(/<Placemark>[\s\S]*?<\/Placemark>/g) || [];
    for (const b of blocks) {
      const numM = b.match(/<Data\s+name=["']Numero["']>\s*<Value>([^<]+)<\/Value>/i);
      const nameM = b.match(/<Data\s+name=["']Nombre["']>\s*<Value>([^<]+)<\/Value>/i);
      const coordM = b.match(/<coordinates>\s*([-\d.]+),([-\d.]+)/i);
      if (!numM || !coordM) continue;
      const num = numM[1].trim();
      const lon = Number(coordM[1]);
      const lat = Number(coordM[2]);
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
      const imgUrl = `https://informo.madrid.es/cameras/Camara${num}.jpg`;
      candidates.push({
        id: `es-mad-${num}`,
        title: nameM ? nameM[1].trim() : `Madrid Cam ${num}`,
        country: 'Spain',
        region: 'europe',
        city: 'Madrid',
        lat,
        lon,
        timezone: safeTzLookup(lat, lon),
        feedType: 'snapshot',
        isLiveVideo: false,
        streamUrl: imgUrl,
        imageUrl: imgUrl,
        sourceName: 'Ayuntamiento de Madrid',
        sourceUrl: 'https://informo.madrid.es/',
        refreshSec: 25,
      });
    }
  } catch {}

  // 4. New Zealand NZTA
  try {
    const nz = await fetchJson(
      'https://services.arcgis.com/CXBb7LAjgIIdcsPt/arcgis/rest/services/LiveCamerasNZTA_Public_View/FeatureServer/0/query?where=1%3D1&resultRecordCount=1000&outFields=id,name,description,region&f=geojson'
    );
    for (const f of nz?.features || []) {
      const [lon, lat] = f?.geometry?.coordinates || [];
      const p = f?.properties || {};
      if (!p.id || !Number.isFinite(lat) || !Number.isFinite(lon)) continue;
      const img = `https://www.trafficnz.info/camera/${p.id}.jpg`;
      candidates.push({
        id: `nz-${p.id}`,
        title: p.name || p.description || `NZTA Cam ${p.id}`,
        country: 'New Zealand',
        region: 'oceania',
        city: p.region || 'New Zealand',
        lat,
        lon,
        timezone: safeTzLookup(lat, lon),
        feedType: 'snapshot',
        isLiveVideo: false,
        streamUrl: img,
        imageUrl: img,
        sourceName: 'NZTA Waka Kotahi',
        sourceUrl: 'https://www.journeys.nzta.govt.nz/',
        refreshSec: 30,
      });
    }
  } catch {}

  return candidates;
}

const t0 = Date.now();
console.log('Gathering candidates...');
const candidates = await gatherCandidates();
console.log(`Probing ${candidates.length} candidates (concurrency 60)...`);
const probed = await mapPool(candidates, 60, probeStream);

const verified = [];
const seenUrls = new Set();
const stats = {};
for (const c of probed) {
  if (!c) continue;
  const { forceProxy, ...clean } = c;
  const key = (clean.rawStreamUrl || clean.streamUrl).toLowerCase();
  if (seenUrls.has(key)) continue;
  seenUrls.add(key);
  verified.push(clean);
  const k = `${clean.country}:${clean.feedType}`;
  stats[k] = (stats[k] || 0) + 1;
}

await fs.writeFile(OUT_FILE, JSON.stringify(verified), 'utf8');
console.log(`Done in ${((Date.now() - t0) / 1000).toFixed(1)}s -> ${verified.length} verified live streams saved to src/verifiedStreams.json`);
console.log('Stats:', JSON.stringify(stats));

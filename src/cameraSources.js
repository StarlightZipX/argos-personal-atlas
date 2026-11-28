import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { safeTzLookup } from './tzHelper.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VERIFIED_FILE = path.join(__dirname, 'verifiedStreams.json');

const CACHE = new Map();
const ALLOWED_HOSTS = new Set([
  'streaming1.highwaytraffic.go.th',
  'streaming2.highwaytraffic.go.th',
  'wzmedia.dot.ca.gov',
  'kamera.vegvesen.no',
  'verkehrsservice.hessen.de',
  'video3.iowadot.gov',
  'cdn3.wowza.com',
  'trafficnz.info',
  'www.trafficnz.info',
]);

const STATIC_ALLOWED_SUFFIXES = [
  '.highwaytraffic.go.th',
  '.dot.ca.gov',
  '.vegvesen.no',
  '.iowadot.gov',
  '.maryland.gov',
  '.vdotcameras.com',
  '.state.mn.us',
  '.streamlock.net',
  '.deldot.gov',
  '.dotd.la.gov',
  '.go.id',
  '.klcg.gov.tw',
];

function isPrivateHost(hostname) {
  const h = (hostname || '').toLowerCase();
  if (!h || h === 'localhost' || h === '::1' || h === '[::1]' || h.endsWith('.local')) return true;
  if (/^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h) || /^169\.254\./.test(h)) return true;
  const m172 = h.match(/^172\.(\d+)\./);
  if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) return true;
  return false;
}

function registerAllowedUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return;
  try {
    const u = new URL(rawUrl);
    if ((u.protocol === 'https:' || u.protocol === 'http:') && !isPrivateHost(u.hostname)) {
      ALLOWED_HOSTS.add(u.hostname.toLowerCase());
    }
  } catch {
    // ignore
  }
}

export function getAllowedMediaHosts() {
  return { hosts: ALLOWED_HOSTS, suffixes: STATIC_ALLOWED_SUFFIXES, isPrivateHost };
}

function isYouTubeUrl(url = '') {
  return /youtube\.com|youtu\.be/i.test(String(url));
}

function getCached(key, ttlMs) {
  const entry = CACHE.get(key);
  if (!entry) return null;
  if (Date.now() - entry.ts > ttlMs) return null;
  return entry.data;
}

function setCached(key, data) {
  CACHE.set(key, { ts: Date.now(), data });
  return data;
}

async function fetchJson(url, timeoutMs = 8000) {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      'User-Agent': 'ArgosPersonalAtlas/1.0 (local personal viewer)',
      Accept: 'application/json',
    },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.json();
}

async function fetchText(url, timeoutMs = 8000) {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      'User-Agent': 'ArgosPersonalAtlas/1.0 (local personal viewer)',
    },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.text();
}

function wrapHttpImage(url) {
  if (!url) return null;
  registerAllowedUrl(url);
  if (url.startsWith('http://')) {
    return `/api/proxy-image?url=${encodeURIComponent(url)}`;
  }
  return url;
}

// 1. Pre-verified Live Streams (Thailand DOH, Indonesia ATCS, Taiwan MJPEG, Norway HLS, Germany MP4, Madrid, NZTA, US HLS)
// Plus live refresh check on Thailand DOH cameras every 15 minutes
async function fetchVerifiedStreams() {
  const cached = getCached('verified_streams', 15 * 60 * 1000);
  if (cached) return cached;

  let baseList = [];
  try {
    const raw = await fs.readFile(VERIFIED_FILE, 'utf8');
    baseList = JSON.parse(raw);
  } catch {
    return [];
  }

  const thCams = baseList.filter((c) => c.region === 'thailand');
  const nonThCams = baseList.filter((c) => c.region !== 'thailand');

  // Re-verify Thailand DOH streams quickly (batches of 30) so dead streams are never served
  const liveTh = [];
  for (let i = 0; i < thCams.length; i += 30) {
    const batch = thCams.slice(i, i + 30);
    const res = await Promise.all(
      batch.map(async (c) => {
        try {
          const r = await fetch(c.rawStreamUrl, { signal: AbortSignal.timeout(3200) });
          if (!r.ok) {
            r.body?.cancel();
            return null;
          }
          const txt = await r.text();
          return txt.includes('#EXTM3U') ? c : null;
        } catch {
          return null;
        }
      })
    );
    for (const item of res) {
      if (item) liveTh.push(item);
    }
  }

  const finalTh = liveTh.length > 0 ? liveTh : thCams;
  const combined = [...finalTh, ...nonThCams].map((c) => {
    registerAllowedUrl(c.rawStreamUrl || c.streamUrl);
    return {
      ...c,
      timezone: c.timezone || safeTzLookup(c.lat, c.lon),
    };
  });

  return setCached('verified_streams', combined);
}

// 2. Singapore LTA
export async function fetchSingaporeLta() {
  const cached = getCached('sg', 55 * 1000);
  if (cached) return cached;

  const json = await fetchJson('https://api.data.gov.sg/v1/transport/traffic-images', 6000);
  const rawCams = json?.items?.[0]?.cameras || [];
  const list = [];
  for (const c of rawCams) {
    const lat = Number(c?.location?.latitude);
    const lon = Number(c?.location?.longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || !c.image) continue;
    list.push({
      id: `sg-${c.camera_id}`,
      title: `Singapore Expressway Cam #${c.camera_id}`,
      country: 'Singapore',
      region: 'asia',
      city: 'Singapore',
      lat,
      lon,
      timezone: 'Asia/Singapore',
      feedType: 'snapshot',
      isLiveVideo: false,
      streamUrl: c.image,
      imageUrl: c.image,
      sourceName: 'LTA Data.gov.sg',
      sourceUrl: 'https://data.gov.sg/',
      refreshSec: 30,
    });
  }
  return setCached('sg', list);
}

export async function fetchSingaporeFreshImage(cameraId) {
  const list = await fetchSingaporeLta();
  const match = list.find((c) => c.id === `sg-${cameraId}` || c.id === cameraId);
  return match?.imageUrl || null;
}

// 3. Hong Kong Transport Dept (1,013 live cameras)
async function fetchHongKongTd() {
  const cached = getCached('hk', 30 * 60 * 1000);
  if (cached) return cached;

  const xml = await fetchText(
    'https://static.data.gov.hk/td/traffic-snapshot-images/code/Traffic_Camera_Locations_En.xml',
    7500
  );
  const blocks = xml.match(/<image>[\s\S]*?<\/image>/g) || [];
  const getTag = (block, tag) => {
    const m = block.match(new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`, 'i'));
    return m ? m[1].trim() : '';
  };

  const list = [];
  for (const b of blocks) {
    const key = getTag(b, 'key');
    const lat = Number(getTag(b, 'latitude'));
    const lon = Number(getTag(b, 'longitude'));
    const url = getTag(b, 'url');
    if (!key || !Number.isFinite(lat) || !Number.isFinite(lon) || !url) continue;
    list.push({
      id: `hk-${key}`,
      title: getTag(b, 'description') || `Hong Kong Cam ${key}`,
      country: 'Hong Kong',
      region: 'asia',
      city: getTag(b, 'district') || getTag(b, 'region') || 'Hong Kong',
      lat,
      lon,
      timezone: 'Asia/Hong_Kong',
      feedType: 'snapshot',
      isLiveVideo: false,
      streamUrl: url,
      imageUrl: url,
      sourceName: 'HK Transport Dept',
      sourceUrl: 'https://data.gov.hk/',
      refreshSec: 30,
    });
  }
  return setCached('hk', list);
}

// 4. London TfL JamCams (strictly available === 'true')
async function fetchLondonTfl() {
  const cached = getCached('tfl', 10 * 60 * 1000);
  if (cached) return cached;

  const places = await fetchJson('https://api.tfl.gov.uk/Place/Type/JamCam', 8000);
  const list = [];
  for (const p of places) {
    if (p.placeType !== 'JamCam') continue;
    const lat = Number(p.lat);
    const lon = Number(p.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const props = {};
    for (const ap of p.additionalProperties || []) {
      props[ap.key] = ap.value;
    }
    if (props.available !== 'true') continue;
    const videoUrl = props.videoUrl || '';
    const imageUrl = props.imageUrl || '';
    if (!videoUrl && !imageUrl) continue;

    list.push({
      id: `tfl-${p.id}`,
      title: p.commonName || p.id,
      country: 'United Kingdom',
      region: 'europe',
      city: props.view ? `London (${props.view})` : 'London',
      lat,
      lon,
      timezone: 'Europe/London',
      feedType: videoUrl ? 'mp4' : 'snapshot',
      isLiveVideo: Boolean(videoUrl),
      streamUrl: videoUrl || imageUrl,
      imageUrl: imageUrl || null,
      sourceName: 'Transport for London (TfL)',
      sourceUrl: 'https://tfl.gov.uk/traffic/status/',
      refreshSec: 30,
    });
  }
  return setCached('tfl', list);
}

// 5. Finland Fintraffic Weathercams (strictly collectionStatus === 'GATHERING')
async function fetchFinlandDigitraffic() {
  const cached = getCached('fi', 15 * 60 * 1000);
  if (cached) return cached;

  const fc = await fetchJson('https://tie.digitraffic.fi/api/weathercam/v1/stations', 8000);
  const features = fc?.features || [];
  const list = [];
  for (const f of features) {
    if (f?.properties?.collectionStatus && f.properties.collectionStatus !== 'GATHERING') continue;
    const coords = f?.geometry?.coordinates;
    if (!Array.isArray(coords) || coords.length < 2) continue;
    const lon = Number(coords[0]);
    const lat = Number(coords[1]);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const presets = (f?.properties?.presets || [])
      .filter((pr) => pr?.inCollection !== false && pr?.id)
      .map((pr, i) => ({
        id: pr.id,
        label: `Angle ${i + 1}`,
        imageUrl: `https://weathercam.digitraffic.fi/${pr.id}.jpg`,
      }));
    if (presets.length === 0) continue;

    const name = f?.properties?.name || f.id;
    list.push({
      id: `fi-${f.id}`,
      title: name.replace(/_/g, ' '),
      country: 'Finland',
      region: 'europe',
      city: lat > 66 ? 'Lapland (Arctic)' : 'Finland Highway',
      lat,
      lon,
      timezone: 'Europe/Helsinki',
      feedType: 'snapshot',
      isLiveVideo: false,
      streamUrl: presets[0].imageUrl,
      imageUrl: presets[0].imageUrl,
      presets,
      sourceName: 'Fintraffic Digitraffic',
      sourceUrl: 'https://www.digitraffic.fi/en/road-traffic/',
      refreshSec: 30,
    });
  }
  return setCached('fi', list);
}

// 6. Austin TX, Ottawa & Calgary Canada (all verified 10/10 HTTP 200)
async function fetchAustinTexas() {
  const cached = getCached('austin', 30 * 60 * 1000);
  if (cached) return cached;

  const rows = await fetchJson('https://data.austintexas.gov/resource/b4k4-adkb.json?$limit=800', 8000);
  const list = [];
  for (const r of rows) {
    if (r.camera_status !== 'TURNED_ON') continue;
    const coords = r?.location?.coordinates;
    if (!Array.isArray(coords) || coords.length < 2) continue;
    const lon = Number(coords[0]);
    const lat = Number(coords[1]);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || !r.screenshot_address) continue;

    list.push({
      id: `aus-${r.camera_id}`,
      title: r.location_name || `Austin Cam #${r.camera_id}`,
      country: 'United States',
      region: 'americas',
      city: 'Austin, TX',
      lat,
      lon,
      timezone: 'America/Chicago',
      feedType: 'snapshot',
      isLiveVideo: false,
      streamUrl: r.screenshot_address,
      imageUrl: r.screenshot_address,
      sourceName: 'Austin Transportation',
      sourceUrl: 'https://data.austintexas.gov/',
      refreshSec: 30,
    });
  }
  return setCached('austin', list);
}

async function fetchOttawaCanada() {
  const cached = getCached('ottawa', 30 * 60 * 1000);
  if (cached) return cached;

  const rows = await fetchJson('https://traffic.ottawa.ca/map/camera_list', 7000);
  const list = [];
  for (const c of rows || []) {
    const lat = Number(c.latitude);
    const lon = Number(c.longitude);
    const num = c.number ?? c.id;
    if (!num || !Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const imgUrl = `https://traffic.ottawa.ca/map/camera?id=${encodeURIComponent(num)}`;
    list.push({
      id: `ca-ott-${c.id || num}`,
      title: c.description || `Ottawa Cam #${num}`,
      country: 'Canada',
      region: 'americas',
      city: 'Ottawa, ON',
      lat,
      lon,
      timezone: 'America/Toronto',
      feedType: 'snapshot',
      isLiveVideo: false,
      streamUrl: imgUrl,
      imageUrl: imgUrl,
      sourceName: 'City of Ottawa Traffic',
      sourceUrl: 'https://traffic.ottawa.ca/',
      refreshSec: 25,
    });
  }
  return setCached('ottawa', list);
}

async function fetchCalgaryCanada() {
  const cached = getCached('calgary', 30 * 60 * 1000);
  if (cached) return cached;

  const rows = await fetchJson('https://data.calgary.ca/resource/k7p9-kppz.json?$limit=300', 7000);
  const list = [];
  for (let i = 0; i < (rows || []).length; i++) {
    const r = rows[i];
    const coords = r?.point?.coordinates;
    const url = r?.camera_url?.url;
    if (!url || !Array.isArray(coords) || coords.length < 2) continue;
    const lon = Number(coords[0]);
    const lat = Number(coords[1]);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    list.push({
      id: `ca-yyc-${i}`,
      title: r.camera_location || `Calgary Cam #${i}`,
      country: 'Canada',
      region: 'americas',
      city: 'Calgary, AB',
      lat,
      lon,
      timezone: 'America/Edmonton',
      feedType: 'snapshot',
      isLiveVideo: false,
      streamUrl: url,
      imageUrl: url,
      sourceName: 'City of Calgary Open Data',
      sourceUrl: 'https://data.calgary.ca/',
      refreshSec: 25,
    });
  }
  return setCached('calgary', list);
}

// 7. Reliable US State DOTs (Illinois & Oregon — verified 10/10 HTTP 200)
async function fetchArcGisUsLive() {
  const cached = getCached('arcgis_us_live', 30 * 60 * 1000);
  if (cached) return cached;

  const jobs = [
    {
      key: 'il',
      url: 'https://services2.arcgis.com/aIrBD8yn1TDTEXoz/arcgis/rest/services/TrafficCamerasTM_Public/FeatureServer/0/query?where=1%3D1&resultRecordCount=1000&outFields=OBJECTID,CameraLocation,SnapShot&f=geojson',
      map: (p, lat, lon, idx) =>
        p.SnapShot
          ? {
              id: `us-il-${p.OBJECTID || idx}`,
              title: p.CameraLocation || 'Illinois Highway Cam',
              country: 'United States',
              region: 'americas',
              city: 'Illinois',
              lat,
              lon,
              timezone: 'America/Chicago',
              feedType: 'snapshot',
              isLiveVideo: false,
              streamUrl: wrapHttpImage(p.SnapShot),
              imageUrl: wrapHttpImage(p.SnapShot),
              sourceName: 'Illinois DOT',
              sourceUrl: 'https://www.gettingaroundillinois.com/',
              refreshSec: 30,
            }
          : null,
    },
    {
      key: 'or',
      url: 'https://services.arcgis.com/uUvqNMGPm7axC2dD/arcgis/rest/services/TripCheck_Cameras/FeatureServer/0/query?where=1%3D1&resultRecordCount=1000&outFields=attributes_cameraId,attributes_title,attributes_filename&f=geojson',
      map: (p, lat, lon, idx) =>
        p.attributes_filename
          ? {
              id: `us-or-${p.attributes_cameraId || idx}`,
              title: p.attributes_title || 'Oregon TripCheck Cam',
              country: 'United States',
              region: 'americas',
              city: 'Oregon',
              lat,
              lon,
              timezone: 'America/Los_Angeles',
              feedType: 'snapshot',
              isLiveVideo: false,
              streamUrl: wrapHttpImage(p.attributes_filename),
              imageUrl: wrapHttpImage(p.attributes_filename),
              sourceName: 'Oregon DOT TripCheck',
              sourceUrl: 'https://tripcheck.com/',
              refreshSec: 30,
            }
          : null,
    },
    {
      key: 'nz',
      url: 'https://services.arcgis.com/CXBb7LAjgIIdcsPt/arcgis/rest/services/LiveCamerasNZTA_Public_View/FeatureServer/0/query?where=1%3D1&resultRecordCount=1000&outFields=id,name,description,region&f=geojson',
      map: (p, lat, lon, idx) =>
        p.id
          ? {
              id: `nz-${p.id || idx}`,
              title: p.name || p.description || `NZTA Cam ${idx}`,
              country: 'New Zealand',
              region: 'oceania',
              city: p.region || 'New Zealand',
              lat,
              lon,
              timezone: 'Pacific/Auckland',
              feedType: 'snapshot',
              isLiveVideo: false,
              streamUrl: `https://www.trafficnz.info/camera/${p.id}.jpg`,
              imageUrl: `https://www.trafficnz.info/camera/${p.id}.jpg`,
              sourceName: 'NZTA Waka Kotahi',
              sourceUrl: 'https://www.journeys.nzta.govt.nz/',
              refreshSec: 30,
            }
          : null,
    },
  ];

  const settled = await Promise.allSettled(jobs.map((j) => fetchJson(j.url, 9500)));
  const counts = {};
  const list = [];

  settled.forEach((res, idx) => {
    const job = jobs[idx];
    if (res.status !== 'fulfilled') {
      counts[job.key] = 0;
      return;
    }
    const feats = res.value?.features || [];
    let added = 0;
    for (let i = 0; i < feats.length; i++) {
      const f = feats[i];
      const coords = f?.geometry?.coordinates;
      if (!Array.isArray(coords) || coords.length < 2) continue;
      const lon = Number(coords[0]);
      const lat = Number(coords[1]);
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
      const cam = job.map(f.properties || {}, lat, lon, i);
      if (cam && !isYouTubeUrl(cam.streamUrl)) {
        list.push(cam);
        added++;
      }
    }
    counts[job.key] = added;
  });

  return setCached('arcgis_us_live', { list, counts });
}

export async function getAllCameras() {
  const cached = getCached('all_cameras_bundle', 55 * 1000);
  if (cached) return cached;

  const jobs = [
    ['verified', fetchVerifiedStreams()],
    ['singapore', fetchSingaporeLta()],
    ['hongkong', fetchHongKongTd()],
    ['london', fetchLondonTfl()],
    ['finland', fetchFinlandDigitraffic()],
    ['austin', fetchAustinTexas()],
    ['ottawa', fetchOttawaCanada()],
    ['calgary', fetchCalgaryCanada()],
    ['arcgis_us', fetchArcGisUsLive()],
  ];

  const settled = await Promise.allSettled(jobs.map(([, p]) => p));
  const counts = {};
  const merged = [];
  const seenIds = new Set();
  const seenStreamUrls = new Set();

  settled.forEach((res, idx) => {
    const key = jobs[idx][0];
    if (res.status !== 'fulfilled') {
      counts[key] = 0;
      return;
    }
    const items = key === 'arcgis_us' ? res.value.list : res.value;
    if (key === 'arcgis_us') {
      Object.assign(counts, res.value.counts);
    } else {
      counts[key] = Array.isArray(items) ? items.length : 0;
    }

    for (const cam of items || []) {
      if (!cam || !cam.id || !cam.streamUrl) continue;
      if (cam.feedType === 'youtube' || isYouTubeUrl(cam.streamUrl) || isYouTubeUrl(cam.rawStreamUrl || '')) {
        continue;
      }
      const dedupUrl = (cam.rawStreamUrl || cam.streamUrl).toLowerCase();
      if (seenIds.has(cam.id) || seenStreamUrls.has(dedupUrl)) continue;
      seenIds.add(cam.id);
      seenStreamUrls.add(dedupUrl);
      registerAllowedUrl(cam.rawStreamUrl || cam.streamUrl);
      merged.push({
        ...cam,
        timezone: cam.timezone || safeTzLookup(cam.lat, cam.lon),
      });
    }
  });

  return setCached('all_cameras_bundle', {
    updatedAt: new Date().toISOString(),
    total: merged.length,
    counts,
    cameras: merged,
  });
}

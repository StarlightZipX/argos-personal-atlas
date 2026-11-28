const CACHE = new Map();
const ALLOWED_HOSTS = new Set([
  'streaming1.highwaytraffic.go.th',
  'wzmedia.dot.ca.gov',
  'kamera.vegvesen.no',
  'verkehrsservice.hessen.de',
  'video3.iowadot.gov',
  'navigator-c2c.dot.ga.gov',
  'pws.trafficwise.org',
  'trafficnz.info',
  'www.trafficnz.info',
]);

const STATIC_ALLOWED_SUFFIXES = [
  '.highwaytraffic.go.th',
  '.dot.ca.gov',
  '.vegvesen.no',
  '.iowadot.gov',
  '.maryland.gov',
  '.vdot.virginia.gov',
  '.state.mn.us',
  '.seattle.gov',
  '.deldot.gov',
  '.goakamai.org',
  '.go.id',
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
    // ignore invalid URL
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

// 1. Live-Environment-Streams (TH, ID, TW, NO, DE, US) — ~6,900 native real-time video feeds
async function fetchLiveEnvironmentStreams() {
  const cached = getCached('les_all', 30 * 60 * 1000);
  if (cached) return cached;

  const configs = [
    { code: 'ID', country: 'Indonesia', region: 'asia', feedType: 'hls', proxyHls: true },
    { code: 'TW', country: 'Taiwan', region: 'asia', feedType: 'mjpeg', proxyHls: false },
    { code: 'NO', country: 'Norway', region: 'europe', feedType: 'hls', proxyHls: false },
    { code: 'DE', country: 'Germany', region: 'europe', feedType: 'mp4', proxyHls: false },
    { code: 'US', country: 'United States', region: 'americas', feedType: 'hls', proxyHls: false },
  ];

  const settled = await Promise.allSettled(
    configs.map((cfg) =>
      fetchJson(`https://raw.githubusercontent.com/william-ricchiuti/Live-Environment-Streams/main/data/${cfg.code}.json`, 12000)
    )
  );

  const list = [];
  settled.forEach((res, idx) => {
    if (res.status !== 'fulfilled') return;
    const cfg = configs[idx];
    const raw = res.value;
    const features = Array.isArray(raw) ? raw : raw?.features || raw?.streams || [];
    for (let i = 0; i < features.length; i++) {
      const f = features[i];
      const props = f?.properties || {};
      const coords = f?.geometry?.coordinates;
      const rawUrl = props.url ? String(props.url).trim() : '';
      if (!rawUrl || isYouTubeUrl(rawUrl) || !Array.isArray(coords) || coords.length < 2) continue;

      const lon = Number(coords[0]);
      const lat = Number(coords[1]);
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;

      registerAllowedUrl(rawUrl);

      const urlType = String(props.url_type || cfg.feedType).toLowerCase();
      const feedType = urlType === 'mjpeg' ? 'mjpeg' : urlType === 'mp4' ? 'mp4' : 'hls';
      const streamUrl =
        feedType === 'hls' && cfg.proxyHls
          ? `/api/proxy-hls?url=${encodeURIComponent(rawUrl)}`
          : rawUrl;

      list.push({
        id: `les-${cfg.code.toLowerCase()}-${i}-${encodeURIComponent(props.name || i).slice(0, 24)}`,
        title: props.name || props.display_name || `${cfg.country} Live Cam`,
        country: cfg.country,
        region: cfg.region,
        city: props.display_name || cfg.country,
        lat,
        lon,
        feedType,
        isLiveVideo: true,
        rawStreamUrl: rawUrl,
        streamUrl,
        imageUrl: null,
        sourceName: props.source || `${cfg.country} Official Stream`,
        sourceUrl: rawUrl,
        refreshSec: 30,
      });
    }
  });

  return setCached('les_all', list);
}

// 2. Thailand MapScale supplement (NON-YouTube only)
async function fetchThailandMapScaleNative() {
  const cached = getCached('th_mapscale', 15 * 60 * 1000);
  if (cached) return cached;

  const bboxes = [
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

  const results = await Promise.allSettled(
    bboxes.map((bbox) =>
      fetchJson(`https://api.mapscale.io/v1/public/atlas/layers/public-cameras?bbox=${bbox}&limit=500`, 6000)
    )
  );

  const byId = new Map();
  for (const r of results) {
    if (r.status !== 'fulfilled') continue;
    const features = r.value?.data?.collection?.features || [];
    for (const f of features) {
      const props = f?.properties || {};
      if (props.videoId || isYouTubeUrl(props.viewerUrl || '') || isYouTubeUrl(props.media?.url || '')) {
        continue;
      }
      const mediaUrl = props.media?.url ? String(props.media.url).trim() : '';
      if (!mediaUrl) continue;

      const coords = f?.geometry?.coordinates;
      if (!Array.isArray(coords) || coords.length < 2) continue;
      const lon = Number(coords[0]);
      const lat = Number(coords[1]);
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;

      registerAllowedUrl(mediaUrl);
      const isHls = props.media?.kind === 'hls' || mediaUrl.includes('.m3u8');
      const id = `th-${f.id}`;
      if (byId.has(id)) continue;

      byId.set(id, {
        id,
        title: props.title || props.location || 'Thailand Live Highway Cam',
        country: 'Thailand',
        region: 'thailand',
        city: props.province && props.province !== 'Unknown' ? props.province : props.location || 'Thailand',
        lat,
        lon,
        feedType: isHls ? 'hls' : 'snapshot',
        isLiveVideo: isHls,
        rawStreamUrl: mediaUrl,
        streamUrl: isHls ? mediaUrl : wrapHttpImage(mediaUrl),
        imageUrl: null,
        sourceName: props.source?.label || props.owner || 'Department of Highways',
        sourceUrl: props.viewerUrl || props.sourceUrl || 'https://highwaytraffic.go.th/',
        refreshSec: 25,
      });
    }
  }

  return setCached('th_mapscale', Array.from(byId.values()));
}

// 3. Singapore LTA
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

// 4. Hong Kong Transport Dept (1,013 cameras)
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

// 5. London TfL JamCams (795 MP4 video streams)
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
    if (props.available === 'false') continue;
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

// 6. Finland Fintraffic Weathercams (810 multi-angle stations)
async function fetchFinlandDigitraffic() {
  const cached = getCached('fi', 15 * 60 * 1000);
  if (cached) return cached;

  const fc = await fetchJson('https://tie.digitraffic.fi/api/weathercam/v1/stations', 8000);
  const features = fc?.features || [];
  const list = [];
  for (const f of features) {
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

// 7. Madrid, Spain CCTV KML (357 cameras)
async function fetchMadridSpain() {
  const cached = getCached('madrid', 30 * 60 * 1000);
  if (cached) return cached;

  const kml = await fetchText('https://informo.madrid.es/informo/tmadrid/CCTV.kml', 8000);
  const blocks = kml.match(/<Placemark>[\s\S]*?<\/Placemark>/g) || [];
  const list = [];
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
    list.push({
      id: `es-mad-${num}`,
      title: nameM ? nameM[1].trim() : `Madrid Cam ${num}`,
      country: 'Spain',
      region: 'europe',
      city: 'Madrid',
      lat,
      lon,
      feedType: 'snapshot',
      isLiveVideo: false,
      streamUrl: imgUrl,
      imageUrl: imgUrl,
      sourceName: 'Ayuntamiento de Madrid',
      sourceUrl: 'https://informo.madrid.es/',
      refreshSec: 25,
    });
  }
  return setCached('madrid', list);
}

// 8. Austin TX, Ottawa & Calgary Canada
async function fetchAustinTexas() {
  const cached = getCached('austin', 30 * 60 * 1000);
  if (cached) return cached;

  const rows = await fetchJson('https://data.austintexas.gov/resource/b4k4-adkb.json?$limit=800', 8000);
  const list = [];
  for (const r of rows) {
    if (r.camera_status && r.camera_status !== 'TURNED_ON') continue;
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

// 9. US State DOTs & New Zealand via ArcGIS public FeatureServer GeoJSON
async function fetchArcGisCameras() {
  const cached = getCached('arcgis_all', 30 * 60 * 1000);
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
      key: 'ga',
      url: 'https://services1.arcgis.com/2iUE8l8JKrP2tygQ/arcgis/rest/services/GDOT_Live_Traffic_Cameras/FeatureServer/0/query?where=1%3D1&resultRecordCount=1000&outFields=cctv_id,location_description,county,url&f=geojson',
      map: (p, lat, lon, idx) =>
        p.url
          ? {
              id: `us-ga-${p.cctv_id || idx}`,
              title: p.location_description || `Georgia Cam ${idx}`,
              country: 'United States',
              region: 'americas',
              city: p.county ? `${p.county}, GA` : 'Georgia',
              lat,
              lon,
              feedType: 'snapshot',
              isLiveVideo: false,
              streamUrl: wrapHttpImage(p.url),
              imageUrl: wrapHttpImage(p.url),
              sourceName: 'Georgia DOT (511GA)',
              sourceUrl: 'https://511ga.org/',
              refreshSec: 30,
            }
          : null,
    },
    {
      key: 'ky',
      url: 'https://services2.arcgis.com/CcI36Pduqd0OR4W9/arcgis/rest/services/trafficCamerasCur_Prd/FeatureServer/0/query?where=1%3D1&resultRecordCount=1000&outFields=OBJECTID,description,snapshot&f=geojson',
      map: (p, lat, lon, idx) =>
        p.snapshot
          ? {
              id: `us-ky-${p.OBJECTID || idx}`,
              title: p.description || `Kentucky Cam ${idx}`,
              country: 'United States',
              region: 'americas',
              city: 'Kentucky',
              lat,
              lon,
              feedType: 'snapshot',
              isLiveVideo: false,
              streamUrl: wrapHttpImage(p.snapshot),
              imageUrl: wrapHttpImage(p.snapshot),
              sourceName: 'Kentucky KYTC',
              sourceUrl: 'https://goky.ky.gov/',
              refreshSec: 30,
            }
          : null,
    },
    {
      key: 'nz',
      url: 'https://services.arcgis.com/CXBb7LAjgIIdcsPt/arcgis/rest/services/LiveCamerasNZTA_Public_View/FeatureServer/0/query?where=1%3D1&resultRecordCount=1000&outFields=id,name,description,region,imageurl&f=geojson',
      map: (p, lat, lon, idx) => {
        const img = p.id ? `https://www.trafficnz.info/camera/${p.id}.jpg` : wrapHttpImage(p.imageurl);
        if (!img) return null;
        return {
          id: `nz-${p.id || idx}`,
          title: p.name || p.description || `NZTA Cam ${idx}`,
          country: 'New Zealand',
          region: 'oceania',
          city: p.region || 'New Zealand',
          lat,
          lon,
          feedType: 'snapshot',
          isLiveVideo: false,
          streamUrl: img,
          imageUrl: img,
          sourceName: 'NZTA Waka Kotahi',
          sourceUrl: 'https://www.journeys.nzta.govt.nz/',
          refreshSec: 30,
        };
      },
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

  return setCached('arcgis_all', { list, counts });
}

export async function getAllCameras() {
  const cached = getCached('all_cameras_bundle', 55 * 1000);
  if (cached) return cached;

  const jobs = [
    ['live_streams', fetchLiveEnvironmentStreams()],
    ['thailand_mapscale', fetchThailandMapScaleNative()],
    ['singapore', fetchSingaporeLta()],
    ['hongkong', fetchHongKongTd()],
    ['london', fetchLondonTfl()],
    ['finland', fetchFinlandDigitraffic()],
    ['madrid', fetchMadridSpain()],
    ['austin', fetchAustinTexas()],
    ['ottawa', fetchOttawaCanada()],
    ['calgary', fetchCalgaryCanada()],
    ['arcgis', fetchArcGisCameras()],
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
    const items = key === 'arcgis' ? res.value.list : res.value;
    if (key === 'arcgis') {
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
      merged.push(cam);
    }
  });

  return setCached('all_cameras_bundle', {
    updatedAt: new Date().toISOString(),
    total: merged.length,
    counts,
    cameras: merged,
  });
}

import { I18N, describeWeatherCode, weatherEmoji } from './i18n.js';
import { mountCameraPlayer } from './player.js';

const FAVORITES_KEY = 'argos_personal_favorites_v1';
const CUSTOM_CAMS_KEY = 'argos_personal_custom_cams_v1';
const WALL_PINS_KEY = 'argos_personal_wall_pins_v1';

const REGION_VIEWS = {
  all: { center: [35, 22], zoom: 2.0 },
  thailand: { center: [100.5, 13.75], zoom: 5.5 },
  asia: { center: [112, 24], zoom: 3.6 },
  europe: { center: [15, 53], zoom: 3.8 },
  americas: { center: [-96, 36], zoom: 3.3 },
  africa: { center: [18, -5], zoom: 3.2 },
  oceania: { center: [173.5, -41.2], zoom: 4.8 },
};

const state = {
  lang: localStorage.getItem('argos_lang') || 'th',
  basemap: 'dark',
  feedFilter: 'all',
  regionFilter: 'all',
  isGlobe: false,
  showCameras: true,
  showRain: false,
  showFlights: false,
  showEvents: false,
  exploreOnClick: true,
  pickingCoords: false,
  cameras: [],
  filteredCameras: [],
  favorites: new Set(JSON.parse(localStorage.getItem(FAVORITES_KEY) || '[]')),
  customCameras: JSON.parse(localStorage.getItem(CUSTOM_CAMS_KEY) || '[]'),
  wallPins: JSON.parse(localStorage.getItem(WALL_PINS_KEY) || '[]'),
  activeCam: null,
  activePlayer: null,
  fillFrame: false,
  localTimeTimer: null,
  wallPlayers: [],
  flightsTimer: null,
};

let map = null;
let clickMarker = null;

function t(key) {
  return (I18N[state.lang] || I18N.th)[key] || key;
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function haversineKm(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function saveFavorites() {
  localStorage.setItem(FAVORITES_KEY, JSON.stringify([...state.favorites]));
}

function saveCustomCameras() {
  localStorage.setItem(CUSTOM_CAMS_KEY, JSON.stringify(state.customCameras));
}

function saveWallPins() {
  localStorage.setItem(WALL_PINS_KEY, JSON.stringify(state.wallPins));
}

function applyLanguage() {
  document.documentElement.lang = state.lang;
  document.getElementById('langTh').classList.toggle('active', state.lang === 'th');
  document.getElementById('langEn').classList.toggle('active', state.lang === 'en');
  document.getElementById('searchInput').placeholder = t('searchPlaceholder');

  document.querySelectorAll('[data-i18n]').forEach((el) => {
    const k = el.getAttribute('data-i18n');
    if (k) el.textContent = t(k);
  });

  document.getElementById('globeBtnText').textContent = state.isGlobe ? t('btnMap2D') : t('btnGlobe3D');
  document.getElementById('projectionLabel').textContent = state.isGlobe
    ? t('projectionGlobe')
    : t('projectionFlat');
  if (state.cameras.length > 0) {
    document.getElementById('statusMessage').textContent =
      `${t('statusReady')} · ${getAllMergedCameras().length.toLocaleString()} ${t('camerasLabel')}`;
  } else {
    document.getElementById('statusMessage').textContent = t('loadingCams');
  }
  updateHudCount();
}

function getAllMergedCameras() {
  return [...state.customCameras, ...state.cameras].filter((c) => !c._dead);
}

function getFilteredCameras() {
  const all = getAllMergedCameras();
  return all.filter((cam) => {
    if (state.feedFilter === 'video' && !cam.isLiveVideo) return false;
    if (state.feedFilter === 'snapshot' && cam.isLiveVideo) return false;
    if (state.feedFilter === 'favorites' && !state.favorites.has(cam.id)) return false;
    if (state.regionFilter !== 'all' && cam.region !== state.regionFilter) return false;
    return true;
  });
}

function updateHudCount() {
  const count = state.filteredCameras.length;
  document.getElementById('hudCamCount').textContent = `${count.toLocaleString()} ${t('camerasLabel')}`;
  document.getElementById('countCameras').textContent = count.toLocaleString();
}

function toCameraGeoJSON(cams) {
  return {
    type: 'FeatureCollection',
    features: cams.map((c) => ({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [c.lon, c.lat] },
      properties: {
        id: c.id,
        title: c.title,
        isLiveVideo: c.isLiveVideo ? 1 : 0,
        isCustom: c.isCustom ? 1 : 0,
      },
    })),
  };
}

function refreshCameraSource() {
  state.filteredCameras = getFilteredCameras();
  updateHudCount();
  const src = map?.getSource('cameras');
  if (src) {
    src.setData(toCameraGeoJSON(state.filteredCameras));
  }
}

function buildBasemapStyle(mode) {
  const sources = {
    darkTiles: {
      type: 'raster',
      tiles: [
        'https://services.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}',
      ],
      tileSize: 256,
      maxzoom: 16,
      attribution: '© Esri, HERE, Garmin, OpenStreetMap',
    },
    darkLabels: {
      type: 'raster',
      tiles: [
        'https://services.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}',
      ],
      tileSize: 256,
      maxzoom: 16,
    },
    satTiles: {
      type: 'raster',
      tiles: [
        'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
      ],
      tileSize: 256,
      maxzoom: 18,
      attribution: '© Esri, Maxar, Earthstar Geographics',
    },
    streetTiles: {
      type: 'raster',
      tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'],
      tileSize: 256,
      maxzoom: 19,
      attribution: '© OpenStreetMap contributors',
    },
  };

  const layers = [];
  if (mode === 'satellite') {
    layers.push({ id: 'basemap-sat', type: 'raster', source: 'satTiles' });
    layers.push({ id: 'basemap-labels', type: 'raster', source: 'darkLabels' });
  } else if (mode === 'street') {
    layers.push({ id: 'basemap-street', type: 'raster', source: 'streetTiles' });
  } else {
    layers.push({ id: 'basemap-dark', type: 'raster', source: 'darkTiles' });
    layers.push({ id: 'basemap-labels', type: 'raster', source: 'darkLabels' });
  }

  return {
    version: 8,
    glyphs: 'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf',
    sources,
    layers,
  };
}

function initDataLayersOnMap() {
  if (!map) return;

  if (!map.getSource('cameras')) {
    map.addSource('cameras', {
      type: 'geojson',
      data: toCameraGeoJSON(state.filteredCameras),
      cluster: true,
      clusterMaxZoom: 12,
      clusterRadius: 46,
    });

    map.addLayer({
      id: 'cam-clusters',
      type: 'circle',
      source: 'cameras',
      filter: ['has', 'point_count'],
      layout: { visibility: state.showCameras ? 'visible' : 'none' },
      paint: {
        'circle-color': [
          'step',
          ['get', 'point_count'],
          'rgba(0, 229, 255, 0.25)',
          30,
          'rgba(0, 255, 163, 0.28)',
          150,
          'rgba(178, 125, 255, 0.34)',
          750,
          'rgba(255, 68, 102, 0.36)',
        ],
        'circle-radius': ['step', ['get', 'point_count'], 15, 30, 20, 150, 25, 750, 31],
        'circle-stroke-width': 1.5,
        'circle-stroke-color': [
          'step',
          ['get', 'point_count'],
          '#00e5ff',
          30,
          '#00ffa3',
          150,
          '#b27dff',
          750,
          '#ff4466',
        ],
      },
    });

    map.addLayer({
      id: 'cam-cluster-count',
      type: 'symbol',
      source: 'cameras',
      filter: ['has', 'point_count'],
      layout: {
        visibility: state.showCameras ? 'visible' : 'none',
        'text-field': ['get', 'point_count_abbreviated'],
        'text-size': 11,
        'text-font': ['Noto Sans Bold'],
      },
      paint: {
        'text-color': '#eef6fb',
      },
    });

    map.addLayer({
      id: 'cam-points-glow',
      type: 'circle',
      source: 'cameras',
      filter: ['!', ['has', 'point_count']],
      layout: { visibility: state.showCameras ? 'visible' : 'none' },
      paint: {
        'circle-radius': ['case', ['==', ['get', 'isLiveVideo'], 1], 11, 8],
        'circle-color': [
          'case',
          ['==', ['get', 'isCustom'], 1],
          'rgba(255, 176, 32, 0.25)',
          ['==', ['get', 'isLiveVideo'], 1],
          'rgba(255, 68, 102, 0.28)',
          'rgba(0, 229, 255, 0.22)',
        ],
      },
    });

    map.addLayer({
      id: 'cam-points',
      type: 'circle',
      source: 'cameras',
      filter: ['!', ['has', 'point_count']],
      layout: { visibility: state.showCameras ? 'visible' : 'none' },
      paint: {
        'circle-radius': ['case', ['==', ['get', 'isLiveVideo'], 1], 6, 4.5],
        'circle-color': [
          'case',
          ['==', ['get', 'isCustom'], 1],
          '#ffb020',
          ['==', ['get', 'isLiveVideo'], 1],
          '#ff4466',
          '#00e5ff',
        ],
        'circle-stroke-width': 1.5,
        'circle-stroke-color': '#050a0e',
      },
    });
  }

  if (state.showRain) enableRainLayer();
  if (state.showFlights) enableFlightsLayer();
  if (state.showEvents) enableEventsLayer();
  if (state.isGlobe) {
    try {
      map.setProjection({ type: 'globe' });
    } catch {
      // ignore if unsupported
    }
  }
}

async function enableRainLayer() {
  try {
    const res = await fetch('/api/layers/rain');
    const data = await res.json();
    if (!data.tileUrl || !map) return;
    if (map.getLayer('rain-radar')) map.removeLayer('rain-radar');
    if (map.getSource('rain-radar')) map.removeSource('rain-radar');
    map.addSource('rain-radar', {
      type: 'raster',
      tiles: [data.tileUrl],
      tileSize: 256,
    });
    map.addLayer(
      {
        id: 'rain-radar',
        type: 'raster',
        source: 'rain-radar',
        paint: { 'raster-opacity': 0.62 },
      },
      map.getLayer('cam-clusters') ? 'cam-clusters' : undefined
    );
  } catch {
    // ignore
  }
}

function disableRainLayer() {
  if (!map) return;
  if (map.getLayer('rain-radar')) map.removeLayer('rain-radar');
  if (map.getSource('rain-radar')) map.removeSource('rain-radar');
}

async function refreshFlightsData() {
  if (!map || !state.showFlights) return;
  try {
    const b = map.getBounds();
    const qs =
      map.getZoom() > 4
        ? `?lamin=${b.getSouth().toFixed(2)}&lomin=${b.getWest().toFixed(2)}&lamax=${b.getNorth().toFixed(2)}&lomax=${b.getEast().toFixed(2)}`
        : '';
    const fc = await (await fetch(`/api/layers/flights${qs}`)).json();
    document.getElementById('countFlights').textContent = (fc.features?.length || 0).toLocaleString();
    if (!map.getSource('flights')) {
      map.addSource('flights', { type: 'geojson', data: fc });
      map.addLayer({
        id: 'flights-layer',
        type: 'symbol',
        source: 'flights',
        layout: {
          'text-field': '▲',
          'text-size': 13,
          'text-font': ['Noto Sans Bold'],
          'text-rotate': ['get', 'heading'],
          'text-allow-overlap': true,
        },
        paint: {
          'text-color': '#ffd166',
          'text-halo-color': '#050a0e',
          'text-halo-width': 1,
        },
      });
    } else {
      map.getSource('flights').setData(fc);
    }
  } catch {
    // ignore
  }
}

function enableFlightsLayer() {
  refreshFlightsData();
  if (state.flightsTimer) clearInterval(state.flightsTimer);
  state.flightsTimer = setInterval(refreshFlightsData, 20000);
}

function disableFlightsLayer() {
  if (state.flightsTimer) {
    clearInterval(state.flightsTimer);
    state.flightsTimer = null;
  }
  if (!map) return;
  if (map.getLayer('flights-layer')) map.removeLayer('flights-layer');
  if (map.getSource('flights')) map.removeSource('flights');
  document.getElementById('countFlights').textContent = '0';
}

async function enableEventsLayer() {
  try {
    const fc = await (await fetch('/api/layers/events')).json();
    document.getElementById('countEvents').textContent = (fc.features?.length || 0).toLocaleString();
    if (!map) return;
    if (!map.getSource('events')) {
      map.addSource('events', { type: 'geojson', data: fc });
      map.addLayer({
        id: 'events-layer',
        type: 'circle',
        source: 'events',
        paint: {
          'circle-radius': [
            'case',
            ['==', ['get', 'kind'], 'earthquake'],
            ['max', 6, ['*', ['coalesce', ['get', 'mag'], 3], 2.1]],
            7,
          ],
          'circle-color': [
            'case',
            ['==', ['get', 'kind'], 'earthquake'],
            'rgba(255, 68, 102, 0.55)',
            'rgba(255, 176, 32, 0.65)',
          ],
          'circle-stroke-width': 1.5,
          'circle-stroke-color': '#fff',
        },
      });
    } else {
      map.getSource('events').setData(fc);
    }
  } catch {
    // ignore
  }
}

function disableEventsLayer() {
  if (!map) return;
  if (map.getLayer('events-layer')) map.removeLayer('events-layer');
  if (map.getSource('events')) map.removeSource('events');
  document.getElementById('countEvents').textContent = '0';
}

function closeDrawer() {
  document.getElementById('leftDrawer').classList.remove('open');
  if (state.activePlayer) {
    state.activePlayer.destroy();
    state.activePlayer = null;
  }
  if (state.localTimeTimer) {
    clearInterval(state.localTimeTimer);
    state.localTimeTimer = null;
  }
  state.activeCam = null;
}

function getGmtOffsetLabel(timezone) {
  try {
    return (
      new Intl.DateTimeFormat('en-US', {
        timeZone: timezone || 'UTC',
        timeZoneName: 'shortOffset',
      })
        .formatToParts(new Date())
        .find((p) => p.type === 'timeZoneName')?.value || 'GMT'
    );
  } catch {
    return 'GMT';
  }
}

function isDayInTimezoneClient(timezone) {
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: timezone || 'UTC',
      hour: '2-digit',
      hour12: false,
    }).formatToParts(new Date());
    const hr = Number(parts.find((p) => p.type === 'hour')?.value ?? 12);
    return hr >= 6 && hr < 18;
  } catch {
    return true;
  }
}

function formatLocalTime(timezone) {
  try {
    return new Intl.DateTimeFormat(state.lang === 'th' ? 'th-TH' : 'en-GB', {
      timeZone: timezone || 'UTC',
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).format(new Date());
  } catch {
    return new Date().toISOString().slice(11, 19) + ' UTC';
  }
}

function renderWeatherCard(container, info) {
  const w = info?.weather;
  const tz = info?.timezone || w?.timezone || 'UTC';
  const offset = getGmtOffsetLabel(tz);
  const box = document.createElement('div');
  box.className = 'info-box';

  const isDay = w?.is_day != null ? w.is_day === 1 : isDayInTimezoneClient(tz);
  const cond = w ? describeWeatherCode(w.weather_code, state.lang) : '-';
  const emoji = w ? weatherEmoji(w.weather_code, isDay) : '🌐';

  box.innerHTML = `
    <div class="time-banner">
      <div>
        <div style="font-size:10.5px;color:var(--text-muted)">${escapeHtml(t('localTimeLabel'))} (${escapeHtml(tz)} · ${escapeHtml(offset)})</div>
        <div id="livePlaceClock" class="local-clock-val">${escapeHtml(formatLocalTime(tz))}</div>
      </div>
      <span class="search-badge">${isDay ? `☀️ ${t('dayLabel')}` : `🌙 ${t('nightLabel')}`}</span>
    </div>
    ${
      w
        ? `
      <div class="weather-hero">
        <div>
          <div class="weather-temp">${emoji} ${Math.round(w.temperature_2m)}°C</div>
          <div class="weather-cond">${escapeHtml(cond)} · ${escapeHtml(t('feelsLikeLabel'))} ${Math.round(w.apparent_temperature)}°C</div>
        </div>
      </div>
      <div class="weather-grid">
        <div class="metric-cell"><div class="metric-label">${escapeHtml(t('humidityLabel'))}</div><div class="metric-val">${w.relative_humidity_2m ?? '-'}%</div></div>
        <div class="metric-cell"><div class="metric-label">${escapeHtml(t('windLabel'))}</div><div class="metric-val">${Math.round(w.wind_speed_10m ?? 0)} km/h</div></div>
        <div class="metric-cell"><div class="metric-label">${escapeHtml(t('cloudsLabel'))}</div><div class="metric-val">${w.cloud_cover ?? 0}%</div></div>
      </div>`
        : ''
    }
  `;
  container.appendChild(box);

  if (state.localTimeTimer) clearInterval(state.localTimeTimer);
  state.localTimeTimer = setInterval(() => {
    const el = document.getElementById('livePlaceClock');
    if (el) el.textContent = formatLocalTime(tz);
  }, 1000);
}

async function openCameraInspector(cam, options = {}) {
  if (!cam) return;
  const { fly = true, fallbackDepth = 0 } = options;

  if (state.activePlayer) {
    state.activePlayer.destroy();
    state.activePlayer = null;
  }
  if (state.localTimeTimer) {
    clearInterval(state.localTimeTimer);
    state.localTimeTimer = null;
  }

  state.activeCam = cam;
  window.history.replaceState(null, '', `?cam=${encodeURIComponent(cam.id)}#camara`);

  if (fly && map) {
    map.flyTo({
      center: [cam.lon, cam.lat],
      zoom: Math.max(map.getZoom(), 11),
      duration: 950,
    });
  }

  const drawer = document.getElementById('leftDrawer');
  const titleEl = document.getElementById('drawerTitle');
  const subEl = document.getElementById('drawerSubtitle');
  const body = document.getElementById('drawerBody');

  titleEl.textContent = cam.title;
  subEl.innerHTML = `
    <span>📍 ${escapeHtml([cam.city, cam.country].filter(Boolean).join(', '))}</span>
    <span>·</span>
    <span style="font-family:var(--font-mono)">${cam.lat.toFixed(4)}, ${cam.lon.toFixed(4)}</span>
  `;

  body.innerHTML = '';

  // Player Host with auto-heal fallback if an upstream camera temporarily goes offline
  const playerHost = document.createElement('div');
  body.appendChild(playerHost);
  state.activePlayer = mountCameraPlayer(playerHost, cam, {
    lang: state.lang,
    fillFrame: state.fillFrame,
    onStreamFailed: (failedCam) => {
      failedCam._dead = true;
      refreshCameraSource();
      if (state.activeCam?.id === failedCam.id && fallbackDepth < 3) {
        const replacement = getAllMergedCameras()
          .filter((c) => !c._dead && c.id !== failedCam.id && c.isLiveVideo === failedCam.isLiveVideo)
          .sort((a, b) => haversineKm(failedCam.lat, failedCam.lon, a.lat, a.lon) - haversineKm(failedCam.lat, failedCam.lon, b.lat, b.lon))[0];
        if (replacement) {
          openCameraInspector(replacement, { fly: false, fallbackDepth: fallbackDepth + 1 });
        }
      }
    },
  });

  // Action Toolbar
  const toolbar = document.createElement('div');
  toolbar.className = 'cam-toolbar';

  const isFav = state.favorites.has(cam.id);
  const favBtn = document.createElement('button');
  favBtn.className = `btn${isFav ? ' btn-active' : ''}`;
  favBtn.textContent = isFav ? '★ Favorite' : '☆ Favorite';
  favBtn.onclick = () => {
    if (state.favorites.has(cam.id)) state.favorites.delete(cam.id);
    else state.favorites.add(cam.id);
    saveFavorites();
    const nowFav = state.favorites.has(cam.id);
    favBtn.classList.toggle('btn-active', nowFav);
    favBtn.textContent = nowFav ? '★ Favorite' : '☆ Favorite';
    if (state.feedFilter === 'favorites') refreshCameraSource();
  };
  toolbar.appendChild(favBtn);

  const fillBtn = document.createElement('button');
  fillBtn.className = `btn${state.fillFrame ? ' btn-active' : ''}`;
  fillBtn.textContent = `⛶ ${t('fillFrame')}`;
  fillBtn.onclick = () => {
    state.fillFrame = !state.fillFrame;
    fillBtn.classList.toggle('btn-active', state.fillFrame);
    state.activePlayer?.setFillFrame(state.fillFrame);
  };
  toolbar.appendChild(fillBtn);

  if (!cam.isLiveVideo) {
    const refBtn = document.createElement('button');
    refBtn.className = 'btn';
    refBtn.textContent = `↻ ${t('refreshNow')}`;
    refBtn.onclick = () => state.activePlayer?.refreshNow();
    toolbar.appendChild(refBtn);
  }

  const isPinned = state.wallPins.includes(cam.id);
  const pinBtn = document.createElement('button');
  pinBtn.className = `btn${isPinned ? ' btn-active' : ''}`;
  pinBtn.textContent = `📌 ${isPinned ? t('pinnedWall') : t('pinWall')}`;
  pinBtn.onclick = () => {
    if (state.wallPins.includes(cam.id)) {
      state.wallPins = state.wallPins.filter((x) => x !== cam.id);
    } else {
      state.wallPins = [cam.id, ...state.wallPins].slice(0, 6);
    }
    saveWallPins();
    const nowPinned = state.wallPins.includes(cam.id);
    pinBtn.classList.toggle('btn-active', nowPinned);
    pinBtn.textContent = `📌 ${nowPinned ? t('pinnedWall') : t('pinWall')}`;
  };
  toolbar.appendChild(pinBtn);

  const svLink = document.createElement('a');
  svLink.className = 'btn';
  svLink.target = '_blank';
  svLink.rel = 'noopener noreferrer';
  svLink.href = `https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=${cam.lat},${cam.lon}`;
  svLink.textContent = `🧭 ${t('streetView')}`;
  toolbar.appendChild(svLink);

  if (cam.sourceUrl) {
    const srcLink = document.createElement('a');
    srcLink.className = 'btn';
    srcLink.target = '_blank';
    srcLink.rel = 'noopener noreferrer';
    srcLink.href = cam.sourceUrl;
    srcLink.textContent = `↗ ${t('openSource')}`;
    toolbar.appendChild(srcLink);
  }

  const embedBtn = document.createElement('button');
  embedBtn.className = 'btn';
  embedBtn.textContent = `🔗 ${t('copyEmbed')}`;
  embedBtn.onclick = () => openEmbedModal(cam);
  toolbar.appendChild(embedBtn);

  // Prev / Next navigation across filtered list
  const idx = state.filteredCameras.findIndex((c) => c.id === cam.id);
  if (idx !== -1 && state.filteredCameras.length > 1) {
    const prevBtn = document.createElement('button');
    prevBtn.className = 'btn';
    prevBtn.textContent = `◀ ${t('prevCam')}`;
    prevBtn.onclick = () => {
      const prevIdx = (idx - 1 + state.filteredCameras.length) % state.filteredCameras.length;
      openCameraInspector(state.filteredCameras[prevIdx]);
    };
    const nextBtn = document.createElement('button');
    nextBtn.className = 'btn';
    nextBtn.textContent = `${t('nextCam')} ▶`;
    nextBtn.onclick = () => {
      const nextIdx = (idx + 1) % state.filteredCameras.length;
      openCameraInspector(state.filteredCameras[nextIdx]);
    };
    toolbar.appendChild(prevBtn);
    toolbar.appendChild(nextBtn);
  }

  if (cam.isCustom) {
    const delBtn = document.createElement('button');
    delBtn.className = 'btn';
    delBtn.style.borderColor = 'rgba(255,68,102,0.5)';
    delBtn.style.color = '#ff8ca1';
    delBtn.textContent = `🗑 ${t('deleteCustomCam')}`;
    delBtn.onclick = () => {
      state.customCameras = state.customCameras.filter((c) => c.id !== cam.id);
      saveCustomCameras();
      refreshCameraSource();
      closeDrawer();
    };
    toolbar.appendChild(delBtn);
  }

  body.appendChild(toolbar);

  // Render local country clock immediately from camera timezone before weather loads
  const weatherHost = document.createElement('div');
  if (cam.timezone) {
    renderWeatherCard(weatherHost, { timezone: cam.timezone, weather: null });
  } else {
    weatherHost.innerHTML = `<div class="info-box" style="font-size:12px;color:var(--text-muted)">${escapeHtml(t('loadingPlace'))}</div>`;
  }
  body.appendChild(weatherHost);

  // Nearby cameras
  const nearby = getAllMergedCameras()
    .filter((c) => c.id !== cam.id)
    .map((c) => ({ cam: c, dist: haversineKm(cam.lat, cam.lon, c.lat, c.lon) }))
    .sort((a, b) => a.dist - b.dist)
    .slice(0, 5);

  const nearbyBox = document.createElement('div');
  nearbyBox.className = 'info-box';
  nearbyBox.innerHTML = `<div class="info-box-title"><span>${escapeHtml(t('nearbyCams'))}</span><span>${escapeHtml(cam.sourceName || '')}</span></div>`;
  const listEl = document.createElement('div');
  listEl.className = 'nearby-list';
  if (nearby.length === 0) {
    listEl.innerHTML = `<div style="font-size:12px;color:var(--text-muted)">${escapeHtml(t('noNearbyCams'))}</div>`;
  } else {
    for (const item of nearby) {
      const row = document.createElement('div');
      row.className = 'nearby-item';
      row.innerHTML = `
        <span>${item.cam.isLiveVideo ? '🔴' : '📸'} ${escapeHtml(item.cam.title)}</span>
        <span style="font-family:var(--font-mono);color:var(--cyan)">${item.dist.toFixed(1)} km</span>
      `;
      row.onclick = () => openCameraInspector(item.cam);
      listEl.appendChild(row);
    }
  }
  nearbyBox.appendChild(listEl);
  body.appendChild(nearbyBox);

  drawer.classList.add('open');

  // Async fetch real-time local weather & timezone (preserving exact cam.timezone)
  try {
    const res = await fetch(`/api/place-info?lat=${cam.lat}&lon=${cam.lon}&lang=${state.lang}`);
    if (res.ok && state.activeCam?.id === cam.id) {
      const info = await res.json();
      if (!info.timezone || (info.timezone === 'UTC' && cam.timezone && cam.timezone !== 'UTC')) {
        info.timezone = cam.timezone;
      }
      // Browser-direct Open-Meteo fallback if cloud IP had no weather
      if (!info.weather) {
        try {
          const om = await (
            await fetch(
              `https://api.open-meteo.com/v1/forecast?latitude=${cam.lat}&longitude=${cam.lon}&current=temperature_2m,apparent_temperature,relative_humidity_2m,cloud_cover,weather_code,wind_speed_10m,is_day&timezone=auto`
            )
          ).json();
          if (om?.current) {
            info.weather = om.current;
            if (om.timezone) info.timezone = om.timezone;
          }
        } catch {
          // ignore
        }
      }
      weatherHost.innerHTML = '';
      renderWeatherCard(weatherHost, info);
    }
  } catch {
    if (cam.timezone) {
      weatherHost.innerHTML = '';
      renderWeatherCard(weatherHost, { timezone: cam.timezone, weather: null });
    }
  }
}

async function openPlaceInspector(lat, lon) {
  closeDrawer();

  if (map) {
    if (clickMarker) clickMarker.remove();
    clickMarker = new window.maplibregl.Marker({ color: '#00e5ff' }).setLngLat([lon, lat]).addTo(map);
  }

  const drawer = document.getElementById('leftDrawer');
  const titleEl = document.getElementById('drawerTitle');
  const subEl = document.getElementById('drawerSubtitle');
  const body = document.getElementById('drawerBody');

  titleEl.textContent = t('placeInspectorTitle');
  subEl.innerHTML = `<span style="font-family:var(--font-mono)">LAT ${lat.toFixed(4)} · LON ${lon.toFixed(4)}</span>`;
  body.innerHTML = `<div class="info-box" style="font-size:12.5px;color:var(--text-muted)">${escapeHtml(t('loadingPlace'))}</div>`;
  drawer.classList.add('open');

  try {
    const info = await (await fetch(`/api/place-info?lat=${lat}&lon=${lon}&lang=${state.lang}`)).json();
    body.innerHTML = '';

    if (info.place?.name) {
      titleEl.textContent = info.place.name;
      subEl.innerHTML = `
        <span>📍 ${escapeHtml(info.place.displayName || info.place.country)}</span>
        <span style="font-family:var(--font-mono)">(${lat.toFixed(4)}, ${lon.toFixed(4)})</span>
      `;
    }

    // Weather & Time
    const weatherHost = document.createElement('div');
    renderWeatherCard(weatherHost, info);
    body.appendChild(weatherHost);

    // Street view button
    const svRow = document.createElement('div');
    svRow.className = 'cam-toolbar';
    svRow.innerHTML = `
      <a class="btn btn-primary" target="_blank" rel="noopener noreferrer" href="https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=${lat},${lon}">🧭 ${escapeHtml(t('streetView'))}</a>
      <a class="btn" target="_blank" rel="noopener noreferrer" href="https://www.google.com/maps/search/?api=1&query=${lat},${lon}">🗺️ Google Maps</a>
    `;
    body.appendChild(svRow);

    // Wikipedia summary
    if (info.wiki?.extract) {
      const wikiBox = document.createElement('div');
      wikiBox.className = 'info-box';
      wikiBox.innerHTML = `
        <div class="info-box-title"><span>${escapeHtml(t('wikiTitle'))}</span><a href="${escapeHtml(info.wiki.url)}" target="_blank" rel="noopener" style="color:var(--cyan)">↗</a></div>
        <div style="font-weight:600;margin-bottom:5px;font-size:13px">${escapeHtml(info.wiki.title)}</div>
        <div style="font-size:12px;line-height:1.5;color:var(--text-muted)">${escapeHtml(info.wiki.extract)}</div>
      `;
      body.appendChild(wikiBox);
    }

    // Geotagged Wikimedia photos
    const photoBox = document.createElement('div');
    photoBox.className = 'info-box';
    photoBox.innerHTML = `<div class="info-box-title"><span>${escapeHtml(t('photosTitle'))}</span><span>Wikimedia</span></div>`;
    if (info.photos?.length > 0) {
      const grid = document.createElement('div');
      grid.className = 'photo-grid';
      for (const p of info.photos) {
        const a = document.createElement('a');
        a.className = 'photo-card';
        a.href = p.pageUrl;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.innerHTML = `<img src="${escapeHtml(p.thumbUrl)}" alt="${escapeHtml(p.title)}" loading="lazy" /><div class="photo-caption">${escapeHtml(p.title)}</div>`;
        grid.appendChild(a);
      }
      photoBox.appendChild(grid);
    } else {
      photoBox.innerHTML += `<div style="font-size:12px;color:var(--text-muted)">${escapeHtml(t('noPhotos'))}</div>`;
    }
    body.appendChild(photoBox);

    // Nearest Live Cameras
    const nearest = getAllMergedCameras()
      .map((c) => ({ cam: c, dist: haversineKm(lat, lon, c.lat, c.lon) }))
      .sort((a, b) => a.dist - b.dist)
      .slice(0, 5);
    const nearBox = document.createElement('div');
    nearBox.className = 'info-box';
    nearBox.innerHTML = `<div class="info-box-title"><span>${escapeHtml(t('nearestCamsTitle'))}</span></div>`;
    const listEl = document.createElement('div');
    listEl.className = 'nearby-list';
    for (const item of nearest) {
      const row = document.createElement('div');
      row.className = 'nearby-item';
      row.innerHTML = `
        <span>${item.cam.isLiveVideo ? '🔴' : '📸'} ${escapeHtml(item.cam.title)} (${escapeHtml(item.cam.country)})</span>
        <span style="font-family:var(--font-mono);color:var(--cyan)">${Math.round(item.dist).toLocaleString()} km</span>
      `;
      row.onclick = () => openCameraInspector(item.cam);
      listEl.appendChild(row);
    }
    nearBox.appendChild(listEl);
    body.appendChild(nearBox);
  } catch (err) {
    body.innerHTML = `<div class="info-box">${escapeHtml(err.message)}</div>`;
  }
}

function openEmbedModal(cam) {
  const base = window.location.origin;
  const direct = `${base}/?cam=${encodeURIComponent(cam.id)}#camara`;
  const embedSrc = `${base}/?embed=1&cam=${encodeURIComponent(cam.id)}`;
  const iframeHtml = `<iframe src="${embedSrc}" width="100%" style="border:0;aspect-ratio:16/9" allow="autoplay; fullscreen" allowfullscreen loading="lazy"></iframe>`;
  document.getElementById('embedDirectUrl').value = direct;
  document.getElementById('embedIframeCode').value = iframeHtml;
  document.getElementById('embedModal').classList.add('open');
}

function destroyWallPlayers() {
  for (const p of state.wallPlayers) p.destroy();
  state.wallPlayers = [];
}

function pickDiverseNativeCameras(all, matchers, count = 4) {
  const picked = [];
  const used = new Set();
  for (const fn of matchers) {
    if (picked.length >= count) break;
    const pool = all.filter((c) => !used.has(c.id) && fn(c));
    if (pool.length > 0) {
      const choice = pool[Math.floor(Math.random() * Math.min(pool.length, 40))];
      picked.push(choice);
      used.add(choice.id);
    }
  }
  return picked;
}

function renderMultiWall(preset = 'highlights') {
  destroyWallPlayers();
  document.querySelectorAll('#wallPresets .chip').forEach((c) => {
    c.classList.toggle('active', c.dataset.preset === preset);
  });

  const all = getAllMergedCameras();
  let chosen = [];

  if (preset === 'favorites') {
    chosen = all.filter((c) => state.favorites.has(c.id)).slice(0, 6);
  } else if (preset === 'thailand') {
    chosen = pickDiverseNativeCameras(all, [
      (c) => c.id.startsWith('th-') && c.feedType === 'hls',
      (c) => c.country === 'Taiwan' && c.feedType === 'mjpeg',
      (c) => c.country === 'Indonesia' && c.feedType === 'hls',
      (c) => c.country === 'Hong Kong',
    ]);
  } else if (preset === 'europe') {
    chosen = pickDiverseNativeCameras(all, [
      (c) => c.country === 'Norway' && c.feedType === 'hls',
      (c) => c.country === 'United Kingdom' && c.feedType === 'mp4',
      (c) => c.country === 'Germany' && c.feedType === 'mp4',
      (c) => c.country === 'Spain' || c.country === 'Finland',
    ]);
  } else if (preset === 'random4') {
    const livePool = all.filter((c) => c.isLiveVideo);
    const pool = livePool.length >= 4 ? livePool : all;
    const copy = [...pool];
    while (chosen.length < 4 && copy.length > 0) {
      const idx = Math.floor(Math.random() * copy.length);
      chosen.push(copy.splice(idx, 1)[0]);
    }
  } else {
    // highlights: pinned first, then diverse native live streams across continents
    const pinned = state.wallPins.map((id) => all.find((c) => c.id === id)).filter(Boolean);
    const nativeDiverse = pickDiverseNativeCameras(all, [
      (c) => c.id.startsWith('th-') && c.feedType === 'hls',
      (c) => c.country === 'Norway' && c.feedType === 'hls',
      (c) => c.country === 'United Kingdom' && c.feedType === 'mp4',
      (c) => c.country === 'United States' && c.feedType === 'hls',
      (c) => c.country === 'Taiwan' && c.feedType === 'mjpeg',
    ]);
    const used = new Set(pinned.map((c) => c.id));
    chosen = [...pinned, ...nativeDiverse.filter((c) => !used.has(c.id))].slice(0, 4);
  }

  const wallBody = document.getElementById('wallBody');
  wallBody.innerHTML = '';

  if (chosen.length === 0) {
    wallBody.innerHTML = `<div class="info-box" style="text-align:center;padding:30px">${escapeHtml(t('wallEmptyFavorites'))}</div>`;
    return;
  }

  const grid = document.createElement('div');
  grid.className = 'wall-grid';

  const mountWallTile = (tile, cam, retriesLeft = 3) => {
    tile.innerHTML = '';
    const head = document.createElement('div');
    head.className = 'wall-tile-head';
    head.innerHTML = `<span>${cam.isLiveVideo ? '🔴' : '📸'} ${escapeHtml(cam.title)} <span style="color:var(--text-muted);font-weight:400">(${escapeHtml(cam.country)})</span></span>`;
    const focusBtn = document.createElement('button');
    focusBtn.className = 'btn';
    focusBtn.style.padding = '3px 8px';
    focusBtn.textContent = '↗ Map';
    focusBtn.onclick = () => {
      document.getElementById('multiWallModal').classList.remove('open');
      destroyWallPlayers();
      openCameraInspector(cam);
    };
    head.appendChild(focusBtn);
    tile.appendChild(head);

    const playerHost = document.createElement('div');
    tile.appendChild(playerHost);
    const ctrl = mountCameraPlayer(playerHost, cam, {
      lang: state.lang,
      compact: true,
      fillFrame: true,
      onStreamFailed: (failedCam) => {
        failedCam._dead = true;
        refreshCameraSource();
        if (retriesLeft <= 0) return;
        const pool = getAllMergedCameras().filter(
          (c) => !c._dead && c.id !== failedCam.id && (c.country === failedCam.country || c.isLiveVideo === failedCam.isLiveVideo)
        );
        if (pool.length > 0) {
          const nextCam = pool[Math.floor(Math.random() * Math.min(pool.length, 30))];
          const idx = state.wallPlayers.indexOf(ctrl);
          ctrl.destroy();
          const newCtrl = mountWallTile(tile, nextCam, retriesLeft - 1);
          if (idx !== -1) state.wallPlayers[idx] = newCtrl;
        }
      },
    });
    return ctrl;
  };

  for (const cam of chosen) {
    const tile = document.createElement('div');
    tile.className = 'wall-tile';
    const ctrl = mountWallTile(tile, cam);
    state.wallPlayers.push(ctrl);
    grid.appendChild(tile);
  }
  wallBody.appendChild(grid);
}

function setupSearch() {
  const input = document.getElementById('searchInput');
  const clearBtn = document.getElementById('searchClear');
  const dropdown = document.getElementById('searchDropdown');
  let debounce = null;

  async function runSearch(q) {
    const trimmed = q.trim();
    if (trimmed.length < 2) {
      dropdown.classList.remove('open');
      return;
    }

    const lower = trimmed.toLowerCase();
    const localMatches = getAllMergedCameras()
      .filter(
        (c) =>
          c.title.toLowerCase().includes(lower) ||
          (c.city || '').toLowerCase().includes(lower) ||
          (c.country || '').toLowerCase().includes(lower)
      )
      .slice(0, 6);

    let geoResults = [];
    try {
      const geo = await (await fetch(`/api/geocode?q=${encodeURIComponent(trimmed)}&lang=${state.lang}`)).json();
      geoResults = (geo.results || []).slice(0, 5);
    } catch {
      // ignore
    }

    dropdown.innerHTML = '';
    if (localMatches.length === 0 && geoResults.length === 0) {
      dropdown.innerHTML = `<div class="search-item" style="color:var(--text-muted)">${escapeHtml(t('searchNoResults'))}</div>`;
      dropdown.classList.add('open');
      return;
    }

    for (const cam of localMatches) {
      const row = document.createElement('div');
      row.className = 'search-item';
      row.innerHTML = `
        <div>
          <div>${cam.isLiveVideo ? '🔴' : '📸'} ${escapeHtml(cam.title)}</div>
          <div class="search-item-meta">${escapeHtml([cam.city, cam.country].filter(Boolean).join(', '))}</div>
        </div>
        <span class="search-badge">CAM</span>
      `;
      row.onclick = () => {
        dropdown.classList.remove('open');
        openCameraInspector(cam);
      };
      dropdown.appendChild(row);
    }

    for (const g of geoResults) {
      const row = document.createElement('div');
      row.className = 'search-item';
      row.innerHTML = `
        <div>
          <div>📍 ${escapeHtml(g.name)}</div>
          <div class="search-item-meta">${escapeHtml([g.admin1, g.country].filter(Boolean).join(', '))}</div>
        </div>
        <span class="search-badge">PLACE</span>
      `;
      row.onclick = () => {
        dropdown.classList.remove('open');
        map?.flyTo({ center: [g.longitude, g.latitude], zoom: 11, duration: 950 });
        openPlaceInspector(g.latitude, g.longitude);
      };
      dropdown.appendChild(row);
    }

    dropdown.classList.add('open');
  }

  input.addEventListener('input', () => {
    clearBtn.classList.toggle('visible', input.value.length > 0);
    clearTimeout(debounce);
    debounce = setTimeout(() => runSearch(input.value), 240);
  });

  clearBtn.addEventListener('click', () => {
    input.value = '';
    clearBtn.classList.remove('visible');
    dropdown.classList.remove('open');
  });

  document.addEventListener('click', (e) => {
    if (!e.target.closest('.search-wrap')) {
      dropdown.classList.remove('open');
    }
  });
}

function setupControls() {
  document.getElementById('langTh').onclick = () => {
    state.lang = 'th';
    localStorage.setItem('argos_lang', 'th');
    applyLanguage();
  };
  document.getElementById('langEn').onclick = () => {
    state.lang = 'en';
    localStorage.setItem('argos_lang', 'en');
    applyLanguage();
  };

  document.getElementById('drawerClose').onclick = closeDrawer;

  document.getElementById('rightPanelHead').onclick = () => {
    const panel = document.getElementById('rightPanel');
    panel.classList.toggle('collapsed');
    document.getElementById('rightPanelChevron').textContent = panel.classList.contains('collapsed') ? '▸' : '▾';
  };

  // Basemap switching
  document.querySelectorAll('#basemapChips .chip').forEach((btn) => {
    btn.onclick = () => {
      const mode = btn.dataset.basemap;
      if (mode === state.basemap) return;
      state.basemap = mode;
      document.querySelectorAll('#basemapChips .chip').forEach((b) => b.classList.toggle('active', b === btn));
      map.setStyle(buildBasemapStyle(mode));
      map.once('styledata', initDataLayersOnMap);
    };
  });

  // Feed filter
  document.querySelectorAll('#feedChips .chip').forEach((btn) => {
    btn.onclick = () => {
      state.feedFilter = btn.dataset.feed;
      document.querySelectorAll('#feedChips .chip').forEach((b) => b.classList.toggle('active', b === btn));
      refreshCameraSource();
    };
  });

  // Region filter & flyTo
  document.querySelectorAll('#regionChips .chip').forEach((btn) => {
    btn.onclick = () => {
      state.regionFilter = btn.dataset.region;
      document.querySelectorAll('#regionChips .chip').forEach((b) => b.classList.toggle('active', b === btn));
      refreshCameraSource();
      const view = REGION_VIEWS[state.regionFilter];
      if (view && map) {
        map.flyTo({ center: view.center, zoom: view.zoom, duration: 900 });
      }
    };
  });

  // Layer checkboxes
  document.getElementById('toggleCameras').onchange = (e) => {
    state.showCameras = e.target.checked;
    const vis = state.showCameras ? 'visible' : 'none';
    ['cam-clusters', 'cam-cluster-count', 'cam-points-glow', 'cam-points'].forEach((id) => {
      if (map?.getLayer(id)) map.setLayoutProperty(id, 'visibility', vis);
    });
  };
  document.getElementById('toggleRain').onchange = (e) => {
    state.showRain = e.target.checked;
    if (state.showRain) enableRainLayer();
    else disableRainLayer();
  };
  document.getElementById('toggleFlights').onchange = (e) => {
    state.showFlights = e.target.checked;
    if (state.showFlights) enableFlightsLayer();
    else disableFlightsLayer();
  };
  document.getElementById('toggleEvents').onchange = (e) => {
    state.showEvents = e.target.checked;
    if (state.showEvents) enableEventsLayer();
    else disableEventsLayer();
  };
  document.getElementById('toggleExploreClick').onchange = (e) => {
    state.exploreOnClick = e.target.checked;
  };

  // Random buttons
  document.getElementById('btnRandomCam').onclick = () => {
    const pool = state.filteredCameras.length ? state.filteredCameras : getAllMergedCameras();
    if (!pool.length) return;
    openCameraInspector(pool[Math.floor(Math.random() * pool.length)]);
  };

  document.getElementById('btnRandomVideo').onclick = () => {
    const pool = getAllMergedCameras().filter((c) => c.isLiveVideo);
    if (!pool.length) return;
    openCameraInspector(pool[Math.floor(Math.random() * pool.length)]);
  };

  // 3D Globe toggle
  document.getElementById('btnToggleGlobe').onclick = () => {
    state.isGlobe = !state.isGlobe;
    try {
      map.setProjection({ type: state.isGlobe ? 'globe' : 'mercator' });
    } catch {
      // ignore
    }
    if (state.isGlobe && map.getZoom() > 3.5) {
      map.flyTo({ zoom: 2.1, duration: 800 });
    }
    document.getElementById('btnToggleGlobe').classList.toggle('btn-active', state.isGlobe);
    applyLanguage();
  };

  // Multi-Cam Wall
  document.getElementById('btnMultiWall').onclick = () => {
    document.getElementById('multiWallModal').classList.add('open');
    renderMultiWall('highlights');
  };
  document.getElementById('closeMultiWall').onclick = () => {
    document.getElementById('multiWallModal').classList.remove('open');
    destroyWallPlayers();
  };
  document.querySelectorAll('#wallPresets .chip').forEach((c) => {
    c.onclick = () => renderMultiWall(c.dataset.preset);
  });

  // Add Personal Camera Modal
  document.getElementById('btnAddCam').onclick = () => {
    if (map) {
      const c = map.getCenter();
      document.getElementById('customLat').value = c.lat.toFixed(5);
      document.getElementById('customLon').value = c.lng.toFixed(5);
    }
    document.getElementById('addCamModal').classList.add('open');
  };
  const closeAdd = () => document.getElementById('addCamModal').classList.remove('open');
  document.getElementById('closeAddCam').onclick = closeAdd;
  document.getElementById('cancelAddCam').onclick = closeAdd;

  document.getElementById('btnPickCoord').onclick = () => {
    closeAdd();
    state.pickingCoords = true;
    document.getElementById('pickBanner').classList.add('active');
    map.getCanvas().style.cursor = 'crosshair';
  };
  document.getElementById('btnCancelPick').onclick = () => {
    state.pickingCoords = false;
    document.getElementById('pickBanner').classList.remove('active');
    map.getCanvas().style.cursor = '';
  };

  document.getElementById('addCamForm').onsubmit = (e) => {
    e.preventDefault();
    const title = document.getElementById('customTitle').value.trim();
    const country = document.getElementById('customCountry').value.trim() || 'Personal';
    const feedType = document.getElementById('customType').value;
    const rawUrl = document.getElementById('customUrl').value.trim();
    const lat = Number(document.getElementById('customLat').value);
    const lon = Number(document.getElementById('customLon').value);
    if (!title || !rawUrl || !Number.isFinite(lat) || !Number.isFinite(lon)) return;

    const cam = {
      id: `custom-${Date.now()}`,
      title,
      country,
      region: 'all',
      city: country,
      lat,
      lon,
      feedType,
      isLiveVideo: feedType !== 'snapshot',
      isCustom: true,
      streamUrl: rawUrl,
      sourceName: 'Personal Camera',
      sourceUrl: rawUrl,
      refreshSec: 20,
    };
    state.customCameras.unshift(cam);
    saveCustomCameras();
    refreshCameraSource();
    closeAdd();
    document.getElementById('addCamForm').reset();
    openCameraInspector(cam);
  };

  // Embed modal
  document.getElementById('closeEmbedModal').onclick = () => {
    document.getElementById('embedModal').classList.remove('open');
  };
  document.getElementById('btnCopyDirect').onclick = async () => {
    await navigator.clipboard.writeText(document.getElementById('embedDirectUrl').value);
    document.getElementById('btnCopyDirect').textContent = t('copied');
    setTimeout(() => (document.getElementById('btnCopyDirect').textContent = 'Copy Link'), 1500);
  };
  document.getElementById('btnCopyIframe').onclick = async () => {
    await navigator.clipboard.writeText(document.getElementById('embedIframeCode').value);
    document.getElementById('btnCopyIframe').textContent = t('copied');
    setTimeout(() => (document.getElementById('btnCopyIframe').textContent = 'Copy Iframe'), 1500);
  };

  // Live HUD Clock
  const updateHudClock = () => {
    const now = new Date();
    const utc = now.toISOString().slice(11, 19);
    const bkk = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Bangkok',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).format(now);
    document.getElementById('hudClock').textContent = `${bkk} ICT · ${utc} UTC`;
  };
  updateHudClock();
  setInterval(updateHudClock, 1000);

  // Sync dynamic topbar height so drawers never overlap wrapped HUD controls
  const topbar = document.querySelector('.topbar');
  if (topbar && window.ResizeObserver) {
    const updateTopbarHeight = () => {
      const rect = topbar.getBoundingClientRect();
      document.documentElement.style.setProperty('--topbar-h', `${Math.ceil(rect.bottom + 10)}px`);
    };
    updateTopbarHeight();
    new ResizeObserver(updateTopbarHeight).observe(topbar);
  }

  // Collapse right panel on narrow screens initially so map & left drawer stay clear
  if (window.innerWidth < 900) {
    document.getElementById('rightPanel').classList.add('collapsed');
    document.getElementById('rightPanelChevron').textContent = '▸';
  }

  // Escape key closes active modal or left drawer
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (document.getElementById('multiWallModal').classList.contains('open')) {
      document.getElementById('multiWallModal').classList.remove('open');
      destroyWallPlayers();
      return;
    }
    if (document.getElementById('addCamModal').classList.contains('open')) {
      document.getElementById('addCamModal').classList.remove('open');
      return;
    }
    if (document.getElementById('embedModal').classList.contains('open')) {
      document.getElementById('embedModal').classList.remove('open');
      return;
    }
    closeDrawer();
  });
}

function initMap() {
  map = new window.maplibregl.Map({
    container: 'map',
    style: buildBasemapStyle('dark'),
    center: [35, 22],
    zoom: 2.1,
    attributionControl: true,
  });

  map.addControl(new window.maplibregl.NavigationControl(), 'bottom-right');

  map.on('load', () => {
    initDataLayersOnMap();
  });

  map.on('mousemove', (e) => {
    document.getElementById('cursorCoords').textContent =
      `LAT ${e.lngLat.lat.toFixed(4)} · LON ${e.lngLat.lng.toFixed(4)}`;
  });

  map.on('move', () => {
    const c = map.getCenter();
    document.getElementById('cursorCoords').textContent =
      `LAT ${c.lat.toFixed(4)} · LON ${c.lng.toFixed(4)}`;
    document.getElementById('mapZoomLabel').textContent = `ZOOM ${map.getZoom().toFixed(1)}`;
  });

  map.on('mouseenter', 'cam-points', () => {
    if (!state.pickingCoords) map.getCanvas().style.cursor = 'pointer';
  });
  map.on('mouseleave', 'cam-points', () => {
    if (!state.pickingCoords) map.getCanvas().style.cursor = '';
  });
  map.on('mouseenter', 'cam-clusters', () => {
    if (!state.pickingCoords) map.getCanvas().style.cursor = 'pointer';
  });
  map.on('mouseleave', 'cam-clusters', () => {
    if (!state.pickingCoords) map.getCanvas().style.cursor = '';
  });

  map.on('click', (e) => {
    if (state.pickingCoords) {
      state.pickingCoords = false;
      document.getElementById('pickBanner').classList.remove('active');
      map.getCanvas().style.cursor = '';
      document.getElementById('customLat').value = e.lngLat.lat.toFixed(5);
      document.getElementById('customLon').value = e.lngLat.lng.toFixed(5);
      document.getElementById('addCamModal').classList.add('open');
      return;
    }

    const camFeatures = map.queryRenderedFeatures(e.point, {
      layers: ['cam-points', 'cam-clusters'].filter((id) => map.getLayer(id)),
    });

    if (camFeatures.length > 0) {
      const f = camFeatures[0];
      if (f.properties.cluster_id != null) {
        map.getSource('cameras').getClusterExpansionZoom(f.properties.cluster_id, (err, zoom) => {
          if (err) return;
          map.easeTo({ center: f.geometry.coordinates, zoom });
        });
        return;
      }
      const cam = getAllMergedCameras().find((c) => c.id === f.properties.id);
      if (cam) openCameraInspector(cam);
      return;
    }

    const flightHits = map.getLayer('flights-layer')
      ? map.queryRenderedFeatures(e.point, { layers: ['flights-layer'] })
      : [];
    if (flightHits.length > 0) {
      const p = flightHits[0].properties;
      new window.maplibregl.Popup()
        .setLngLat(flightHits[0].geometry.coordinates)
        .setHTML(
          `<strong>✈ ${escapeHtml(p.callsign)}</strong><br/>${escapeHtml(p.country)}<br/>${escapeHtml(t('flightPopupAlt'))}: ${p.altitudeM} m · ${escapeHtml(t('flightPopupSpeed'))}: ${p.velocityKmh} km/h`
        )
        .addTo(map);
      return;
    }

    const eventHits = map.getLayer('events-layer')
      ? map.queryRenderedFeatures(e.point, { layers: ['events-layer'] })
      : [];
    if (eventHits.length > 0) {
      const p = eventHits[0].properties;
      new window.maplibregl.Popup()
        .setLngLat(eventHits[0].geometry.coordinates)
        .setHTML(
          `<strong>⚠️ ${escapeHtml(p.title)}</strong>${p.mag ? `<br/>${escapeHtml(t('eqMagnitude'))}: ${p.mag}` : ''}${p.category ? `<br/>${escapeHtml(p.category)}` : ''}`
        )
        .addTo(map);
      return;
    }

    if (state.exploreOnClick) {
      openPlaceInspector(e.lngLat.lat, e.lngLat.lng);
    }
  });
}

async function loadCamerasAndRoute() {
  const params = new URLSearchParams(window.location.search);
  const isEmbed = params.get('embed') === '1';
  const requestedCamId = params.get('cam');

  if (isEmbed) {
    document.body.classList.add('embed-mode');
  }

  try {
    const bundle = await (await fetch('/api/cameras')).json();
    state.cameras = bundle.cameras || [];
    refreshCameraSource();
    document.getElementById('statusMessage').textContent =
      `${t('statusReady')} · ${bundle.total.toLocaleString()} ${t('camerasLabel')}`;

    const targetCam = requestedCamId
      ? getAllMergedCameras().find((c) => c.id === requestedCamId) || getAllMergedCameras()[0]
      : null;

    if (isEmbed && targetCam) {
      document.getElementById('embedTitleBar').textContent = `${targetCam.title} · ${targetCam.country}`;
      document.getElementById('embedOpenFull').href = `/?cam=${encodeURIComponent(targetCam.id)}#camara`;
      mountCameraPlayer(document.getElementById('embedPlayerHost'), targetCam, {
        lang: state.lang,
        fillFrame: params.get('fill') === '1',
      });
      return;
    }

    if (targetCam) {
      openCameraInspector(targetCam);
    }
  } catch (err) {
    document.getElementById('statusMessage').textContent = err.message;
  }
}

applyLanguage();
setupControls();
setupSearch();

const params = new URLSearchParams(window.location.search);
if (params.get('embed') !== '1') {
  initMap();
}
loadCamerasAndRoute();

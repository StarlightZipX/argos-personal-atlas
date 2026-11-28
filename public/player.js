import { I18N } from './i18n.js';

/**
 * Mounts a 100% native real-time CCTV/stream feed (hls | mp4 | mjpeg | snapshot) into `container`.
 * Zero YouTube dependencies. Supports automatic CORS proxy fallback for HLS streams.
 */
export function mountCameraPlayer(container, cam, options = {}) {
  const {
    lang = 'th',
    fillFrame = false,
    compact = false,
    autoplay = true,
  } = options;
  const t = I18N[lang] || I18N.th;

  let hlsInstance = null;
  let refreshTimer = null;
  let countdownTimer = null;
  let activePresetIdx = 0;
  let destroyed = false;

  container.innerHTML = '';

  const shell = document.createElement('div');
  shell.className = `player-shell${fillFrame ? ' fill-frame' : ''}`;
  container.appendChild(shell);

  const overlayTop = document.createElement('div');
  overlayTop.className = 'player-overlay-top';
  const badge = document.createElement('span');
  badge.className = `feed-badge ${cam.isLiveVideo ? 'live' : 'snapshot'}`;

  const protoLabel =
    cam.feedType === 'hls'
      ? t.hlsBadge || 'LIVE HLS'
      : cam.feedType === 'mp4'
        ? t.mp4Badge || 'LIVE MP4'
        : cam.feedType === 'mjpeg'
          ? t.mjpegBadge || 'LIVE MJPEG'
          : t.snapshotBadge;

  badge.textContent = cam.isCustom
    ? `${t.customBadge} · ${cam.feedType.toUpperCase()}`
    : cam.isLiveVideo
      ? `● ${protoLabel}`
      : `◎ ${protoLabel}`;
  overlayTop.appendChild(badge);

  const countdownEl = document.createElement('span');
  countdownEl.className = 'player-countdown';
  countdownEl.style.display = 'none';
  overlayTop.appendChild(countdownEl);
  shell.appendChild(overlayTop);

  // Argos Tactical CCTV HUD Stamp (bottom-left)
  const overlayBottom = document.createElement('div');
  overlayBottom.className = 'player-overlay-bottom';
  overlayBottom.innerHTML = `<span class="proto-stamp">${cam.feedType.toUpperCase()} · ${cam.sourceName || 'PUBLIC CCTV'}</span>`;
  shell.appendChild(overlayBottom);

  if (!compact && Array.isArray(cam.presets) && cam.presets.length > 1) {
    const presetStrip = document.createElement('div');
    presetStrip.className = 'preset-strip';
    cam.presets.forEach((p, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `preset-btn${idx === 0 ? ' active' : ''}`;
      btn.textContent = `${t.anglePreset} ${idx + 1}`;
      btn.addEventListener('click', () => {
        activePresetIdx = idx;
        presetStrip.querySelectorAll('.preset-btn').forEach((b, i) => {
          b.classList.toggle('active', i === idx);
        });
        refreshSnapshot();
      });
      presetStrip.appendChild(btn);
    });
    container.appendChild(presetStrip);
  }

  function showError(msg) {
    if (destroyed) return;
    const old = shell.querySelector('.player-error');
    if (old) old.remove();
    const err = document.createElement('div');
    err.className = 'player-error';
    const p = document.createElement('div');
    p.textContent = msg;
    err.appendChild(p);
    if (cam.sourceUrl) {
      const a = document.createElement('a');
      a.href = cam.sourceUrl;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.className = 'btn btn-primary';
      a.textContent = t.openSource;
      err.appendChild(a);
    }
    shell.appendChild(err);
  }

  let imgEl = null;
  let secondsLeft = cam.refreshSec || 25;

  async function refreshSnapshot() {
    if (destroyed || !imgEl) return;
    const baseUrl = cam.presets?.[activePresetIdx]?.imageUrl || cam.streamUrl || cam.imageUrl;
    if (!baseUrl) {
      showError(t.fallbackNote);
      return;
    }
    let nextUrl = baseUrl;
    if (cam.id?.startsWith('sg-')) {
      try {
        const sgId = cam.id.replace('sg-', '');
        const res = await fetch(`/api/cameras/sg-fresh?cameraId=${encodeURIComponent(sgId)}`);
        if (res.ok) {
          const data = await res.json();
          if (data.imageUrl) nextUrl = data.imageUrl;
        }
      } catch {
        // fallback to existing URL
      }
    }
    const sep = nextUrl.includes('?') ? '&' : '?';
    imgEl.src = `${nextUrl}${sep}_t=${Date.now()}`;
    secondsLeft = cam.refreshSec || 25;
  }

  function startHlsPlayback(video, srcUrl, allowProxyFallback = true) {
    if (destroyed) return;
    if (hlsInstance) {
      hlsInstance.destroy();
      hlsInstance = null;
    }

    if (window.Hls && window.Hls.isSupported()) {
      let triedProxy = srcUrl.startsWith('/api/proxy-hls');
      hlsInstance = new window.Hls({
        enableWorker: true,
        lowLatencyMode: true,
        manifestLoadingTimeOut: 10000,
      });
      hlsInstance.loadSource(srcUrl);
      hlsInstance.attachMedia(video);
      hlsInstance.on(window.Hls.Events.MANIFEST_PARSED, () => {
        if (autoplay) video.play().catch(() => {});
      });
      hlsInstance.on(window.Hls.Events.ERROR, (_, data) => {
        if (!data?.fatal) return;
        const rawUrl = cam.rawStreamUrl || cam.streamUrl;
        if (allowProxyFallback && !triedProxy && rawUrl && !rawUrl.startsWith('/api/proxy-hls')) {
          triedProxy = true;
          const proxied = `/api/proxy-hls?url=${encodeURIComponent(rawUrl)}`;
          startHlsPlayback(video, proxied, false);
          return;
        }
        showError(t.fallbackNote);
      });
    } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
      video.src = srcUrl;
    } else {
      showError(t.fallbackNote);
    }
  }

  if (cam.feedType === 'hls') {
    const video = document.createElement('video');
    video.autoplay = autoplay;
    video.muted = true;
    video.playsInline = true;
    video.controls = !compact;
    shell.appendChild(video);
    startHlsPlayback(video, cam.streamUrl, true);
  } else if (cam.feedType === 'mp4') {
    const video = document.createElement('video');
    const loadMp4 = () => {
      const sep = cam.streamUrl.includes('?') ? '&' : '?';
      video.src = `${cam.streamUrl}${sep}_t=${Date.now()}`;
    };
    loadMp4();
    video.autoplay = autoplay;
    video.muted = true;
    video.loop = true;
    video.playsInline = true;
    video.controls = !compact;
    if (cam.imageUrl) video.poster = cam.imageUrl;
    video.addEventListener('error', () => {
      if (cam.imageUrl) {
        video.remove();
        imgEl = document.createElement('img');
        imgEl.alt = cam.title;
        shell.appendChild(imgEl);
        refreshSnapshot();
      } else {
        showError(t.fallbackNote);
      }
    });
    shell.appendChild(video);
    // Re-pull fresh TfL/Autobahn MP4 clip every 60s so traffic stays live
    refreshTimer = setInterval(() => {
      if (!destroyed && document.visibilityState === 'visible') loadMp4();
    }, 60000);
  } else if (cam.feedType === 'mjpeg') {
    imgEl = document.createElement('img');
    imgEl.alt = cam.title;
    imgEl.src = cam.streamUrl;
    imgEl.addEventListener('error', () => {
      showError(t.fallbackNote);
    });
    shell.appendChild(imgEl);
  } else {
    imgEl = document.createElement('img');
    imgEl.alt = cam.title;
    imgEl.addEventListener('error', () => {
      showError(t.fallbackNote);
    });
    imgEl.addEventListener('load', () => {
      const old = shell.querySelector('.player-error');
      if (old) old.remove();
    });
    shell.appendChild(imgEl);

    const intervalSec = cam.refreshSec || 25;
    secondsLeft = intervalSec;
    countdownEl.style.display = 'inline-block';
    countdownEl.textContent = `${t.autoRefreshIn} ${secondsLeft}s`;

    refreshSnapshot();
    refreshTimer = setInterval(refreshSnapshot, intervalSec * 1000);
    countdownTimer = setInterval(() => {
      secondsLeft = Math.max(1, secondsLeft - 1);
      countdownEl.textContent = `${t.autoRefreshIn} ${secondsLeft}s`;
    }, 1000);
  }

  return {
    destroy() {
      destroyed = true;
      if (refreshTimer) clearInterval(refreshTimer);
      if (countdownTimer) clearInterval(countdownTimer);
      if (hlsInstance) {
        hlsInstance.destroy();
        hlsInstance = null;
      }
    },
    setFillFrame(enabled) {
      shell.classList.toggle('fill-frame', Boolean(enabled));
    },
    refreshNow() {
      if (cam.feedType === 'mjpeg' && imgEl) {
        const sep = cam.streamUrl.includes('?') ? '&' : '?';
        imgEl.src = `${cam.streamUrl}${sep}_t=${Date.now()}`;
      } else {
        refreshSnapshot();
      }
    },
  };
}

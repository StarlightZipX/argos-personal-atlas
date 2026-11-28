// Zero YouTube streams — helpers for selecting diverse native real-time highlights

export const CURATED_CAMERAS = [];

export function pickHighlightCameras(cameras, count = 4) {
  const buckets = [
    (c) => c.region === 'thailand' && c.feedType === 'hls',
    (c) => c.country === 'Norway' && c.feedType === 'hls',
    (c) => c.country === 'United Kingdom' && c.feedType === 'mp4',
    (c) => c.country === 'Taiwan' && c.feedType === 'mjpeg',
    (c) => c.country === 'United States' && c.feedType === 'hls',
    (c) => c.country === 'Indonesia' && c.feedType === 'hls',
    (c) => c.country === 'Germany' && c.feedType === 'mp4',
    (c) => c.country === 'Spain' && c.feedType === 'snapshot',
  ];

  const picked = [];
  const usedIds = new Set();

  for (const match of buckets) {
    if (picked.length >= count) break;
    const candidates = cameras.filter((c) => !usedIds.has(c.id) && match(c));
    if (candidates.length > 0) {
      const choice = candidates[Math.floor(Math.random() * Math.min(candidates.length, 25))];
      picked.push(choice);
      usedIds.add(choice.id);
    }
  }

  if (picked.length < count) {
    for (const c of cameras) {
      if (picked.length >= count) break;
      if (!usedIds.has(c.id) && c.isLiveVideo) {
        picked.push(c);
        usedIds.add(c.id);
      }
    }
  }

  return picked;
}

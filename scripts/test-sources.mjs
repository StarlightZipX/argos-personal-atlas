import { getAllCameras } from '../src/cameraSources.js';

const bundle = await getAllCameras();
console.log('Total cameras:', bundle.total);
console.log('Counts by source:', JSON.stringify(bundle.counts));

const youtubeCams = bundle.cameras.filter(
  (c) => c.feedType === 'youtube' || /youtube\.com|youtu\.be/i.test(c.streamUrl || '')
);
const invalid = bundle.cameras.filter(
  (c) => !c.id || !Number.isFinite(c.lat) || !Number.isFinite(c.lon) || !c.streamUrl || !c.timezone
);
const suspectUtc = bundle.cameras.filter(
  (c) => c.timezone === 'UTC' && Math.abs(c.lon) > 15
);

const byFeedType = {};
for (const c of bundle.cameras) {
  byFeedType[c.feedType] = (byFeedType[c.feedType] || 0) + 1;
}
console.log('By feedType:', JSON.stringify(byFeedType));
console.log('YouTube cameras count:', youtubeCams.length);
console.log('Invalid records:', invalid.length);
console.log('Suspect UTC timezones outside Atlantic:', suspectUtc.length);

if (bundle.total < 6000 || youtubeCams.length > 0 || invalid.length > 0 || suspectUtc.length > 0) {
  console.error('Check failed!', {
    total: bundle.total,
    youtubeCount: youtubeCams.length,
    invalidCount: invalid.length,
    suspectUtc: suspectUtc.length,
  });
  process.exit(1);
}

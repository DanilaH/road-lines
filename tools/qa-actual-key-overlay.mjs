import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import assert from 'node:assert/strict';
const spec=JSON.parse(readFileSync('tools/qa-actual-key-overlay.json','utf8'));
assert(!existsSync('android'), 'Fresh generated Android tree required');
assert.equal(spec.base,'ed6d4ddc7afed8e6bdba605f13a0b097e76915f4');
const allowed=['tools/android.mjs','native/android/RoadApplication.java','native/android/RoadAnalyticsPlugin.java','src/platform/ads.ts','native/android/MainActivity.java'];
assert.deepEqual(spec.overlays.map(x=>x.path).sort(),allowed.sort());
for(const item of spec.overlays){
 const data=readFileSync(item.path);
 const h=createHash('sha1').update('blob '+data.length+'\0').update(data).digest('hex');
 assert.equal(h,item.baseBlob,'Immutable base blob mismatch');
}
for(const item of spec.overlays)writeFileSync(item.path,item.content);
console.log('QA-only exact overlay applied to five verified base blobs');

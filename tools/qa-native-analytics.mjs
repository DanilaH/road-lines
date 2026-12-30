import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';

// Run only in a disposable offline emulator, after the workflow's strict APK guard.
// No production credential or SDK service can be used. Diagnostic events below go only
// to the existing local keyless bridge. Never record payload, device ID or raw SDK logs.
const pkg = 'com.danilah.roadlines.playtest';
const activity = pkg + '/com.danilah.roadlines.MainActivity';
const report = { baseline: null, candidate: null, checks: [], error: null };
const baseline = process.argv[2], candidate = process.argv[3];
assert(baseline && candidate, 'Two pinned keyless debug APK paths required');
const pause = ms => new Promise(r => setTimeout(r, ms));
function adb(...args) {
  const result = spawnSync('adb', args, { encoding: 'utf8', timeout: 60000, maxBuffer: 4 * 1024 * 1024 });
  if (result.error || result.status !== 0) throw Error('ADB_OPERATION_FAILED:' + args.slice(0, 2).join('_'));
  return result.stdout.trim();
}
async function until(fn, label, timeout = 25000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (await fn()) return;
    await pause(250);
  }
  throw Error('WAIT_TIMEOUT:' + label);
}
function checkOffline() {
  assert.equal(adb('shell', 'settings', 'get', 'global', 'airplane_mode_on'), '1');
}
function checkTarget() {
  assert(adb('shell', 'dumpsys', 'activity', 'activities').split('\n').some(
    line => /topResumedActivity|mResumedActivity/.test(line) && line.includes(pkg + '/')), 'Target Activity unconfirmed');
}
function wipeTestOnly() {
  checkOffline();
  if (adb('shell', 'pm', 'list', 'packages', pkg).split('\n').includes('package:' + pkg)) {
    adb('shell', 'am', 'force-stop', pkg);
    adb('uninstall', pkg);
  }
}
class CDP {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    ws.addEventListener('message', e => {
      const m = JSON.parse(String(e.data));
      const waiter = this.pending.get(m.id);
      if (!waiter) return;
      this.pending.delete(m.id);
      clearTimeout(waiter.timer);
      if (m.error) waiter.reject(Error('CDP_COMMAND_ERROR:' + waiter.method));
      else waiter.resolve(m.result);
    });
  }
  static async connect(url) {
    const ws = new WebSocket(url);
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(Error('CDP_OPEN_TIMEOUT')), 10000);
      ws.addEventListener('open', () => { clearTimeout(t); resolve(); }, { once: true });
      ws.addEventListener('error', () => { clearTimeout(t); reject(Error('CDP_OPEN_ERROR')); }, { once: true });
    });
    return new CDP(ws);
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(Error('CDP_TIMEOUT:' + method)); }, 10000);
      this.pending.set(id, { resolve, reject, timer, method });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async evaluate(expression) {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw Error('WEBVIEW_EVALUATION_FAILED');
    return r.result.value;
  }
  close() { this.ws.close(); }
}
async function start(apk) {
  checkOffline();
  wipeTestOnly();
  adb('install', apk);
  assert(adb('shell', 'pm', 'list', 'packages', pkg).split('\n').includes('package:' + pkg));
  adb('shell', 'am', 'start', '-W', '-n', activity);
  await until(() => {
    try { checkTarget(); return true; } catch { return false; }
  }, 'own Activity focus');
  let port, target;
  try { adb('forward', '--remove', 'tcp:9222'); } catch {}
  await until(async () => {
    const pid = adb('shell', 'pidof', pkg).split(/\s+/)[0];
    if (!/^\d+$/.test(pid)) return false;
    if (!adb('shell', 'cat', '/proc/net/unix').includes('webview_devtools_remote_' + pid)) return false;
    if (!port) {
      adb('forward', 'tcp:9222', 'localabstract:webview_devtools_remote_' + pid);
      port = true;
    }
    try {
      const pages = await (await fetch('http://127.0.0.1:9222/json/list', { signal: AbortSignal.timeout(3000) })).json();
      const ready = pages.filter(p => p.type === 'page' && /^https?:\/\/(?:localhost|127\.0\.0\.1)(?:[:/]|$)/.test(p.url));
      if (ready.length !== 1 || !ready[0].webSocketDebuggerUrl) return false;
      target = ready[0].webSocketDebuggerUrl;
      return true;
    } catch { return false; }
  }, 'debug WebView CDP', 40000);
  const cdp = await CDP.connect(target);
  await until(async () => cdp.evaluate(`Boolean(document.querySelector('#app[data-ready=true]') &&
    globalThis.Capacitor?.isNativePlatform?.() && typeof globalThis.Capacitor.nativePromise === 'function')`), 'real app ready');
  return cdp;
}
const inspect = cdp => cdp.evaluate("Capacitor.nativePromise('RoadAnalytics', 'status', {})");
const probe = (cdp, event, params) => cdp.evaluate(`(async()=>{
  try {
    const value=await Capacitor.nativePromise('RoadAnalytics','report',${JSON.stringify({event,params})});
    return {rejected:false,outcome:value?.outcome??null};
  } catch (_) { return {rejected:true,outcome:null}; }
})()`);
function checkCounts(s) {
  assert.equal(s.enabled, false);
  assert.equal(s.state, 'no_config');
  assert.equal(s.sdkCallReturned, 0);
  assert.equal(s.sdkErrors, 0);
  for (const k of ['completed','accepted','rejected','disabled']) assert(Number.isSafeInteger(s[k]) && s[k] >= 0);
  assert.equal(s.completed, s.accepted + s.rejected);
  assert.equal(s.accepted, s.disabled);
}
async function visible(cdp, selector) {
  return cdp.evaluate(`(() => {for(const e of document.querySelectorAll(${JSON.stringify(selector)})){
    const r=e.getBoundingClientRect(), x=r.left+r.width/2, y=r.top+r.height/2;
    const h=document.elementFromPoint(x,y);
    if(!e.disabled && r.width>0 && r.height>0 && x>=0 && y>=0 && x<innerWidth && y<innerHeight &&
       h && (h===e || e.contains(h))) return {x,y};
  } return null;})()`);
}
async function tap(cdp, selector) {
  let point;
  await until(async()=>Boolean(point=await visible(cdp,selector)), 'touch target ' + selector);
  await cdp.send('Input.dispatchTouchEvent',{ type:'touchStart', touchPoints:[point] });
  await cdp.send('Input.dispatchTouchEvent',{ type:'touchEnd', touchPoints:[] });
}
async function right(cdp) {
  await cdp.send('Input.dispatchKeyEvent', { type:'rawKeyDown', key:'ArrowRight', code:'ArrowRight', windowsVirtualKeyCode:39, nativeVirtualKeyCode:39 });
  await cdp.send('Input.dispatchKeyEvent', { type:'keyUp', key:'ArrowRight', code:'ArrowRight', windowsVirtualKeyCode:39, nativeVirtualKeyCode:39 });
}
async function observed(cdp) {return cdp.evaluate('globalThis.__roadQaEvents.slice()');}
async function requireEvent(cdp, event, count=1) {
  await until(async()=> (await observed(cdp)).filter(x=>x.event===event && x.outcome==='disabled').length===count,event);
}
let cdp;
try {
  // Pre-existing debug artifact from Nov12, independently keyless-verified from the actual APK.
  cdp = await start(baseline);
  const old = await inspect(cdp);
  assert.equal(old.enabled, false);
  const oldProbe = await probe(cdp,'app_ready',{schema:1,language:'ru'});
  assert.equal(oldProbe.rejected,false);
  assert.equal(oldProbe.outcome,null);
  report.baseline={apkSha256:createHash('sha256').update(readFileSync(baseline)).digest('hex'),enabled:old.enabled,validReportHasOutcome:false};
  report.checks.push('Historical keyless native report resolves without explaining disabled state');
  cdp.close(); cdp=undefined;

  cdp=await start(candidate);
  // Wait for actual startup report to finish. No fabricated event or save.
  await until(async()=> (await inspect(cdp)).completed>=1,'initial real startup report');
  const startup=await inspect(cdp); checkCounts(startup);
  // Observe actual Capacitor bridge calls without modifying arguments, return or errors.
  // The tap/keyboard actions below are original user-visible UI entry points.
  const wrapped=await cdp.evaluate(`(() => {
    const cap=globalThis.Capacitor, original=cap.nativePromise;
    globalThis.__roadQaEvents=[];
    const observed=(...args) => {
      const result=original.apply(cap,args);
      if(args[0]==='RoadAnalytics' && args[1]==='report'){
        const event=String(args[2]?.event || '');
        Promise.resolve(result).then(v=>__roadQaEvents.push({event,outcome:v?.outcome || 'missing'}),()=>__roadQaEvents.push({event,outcome:'rejected'}));
      }
      return result;
    };
    cap.nativePromise=observed;
    return cap.nativePromise===observed;
  })()`);
  assert.equal(wrapped,true);
  await tap(cdp,'[data-action=continue]');
  await requireEvent(cdp,'level_start');
  await tap(cdp,'[data-action=pause]');
  await requireEvent(cdp,'level_pause');
  await tap(cdp,'[data-action=resume]');
  await until(async()=>cdp.evaluate("document.querySelector('#app')?.dataset.blocked !== 'true'"),'resume input unblocked');
  assert.equal(await cdp.evaluate("document.querySelector('#board').focus();document.activeElement?.id"),'board');
  await right(cdp); await requireEvent(cdp,'first_move');
  await right(cdp); await requireEvent(cdp,'level_complete');
  await until(async()=>cdp.evaluate("document.querySelector('#app')?.dataset.blocked !== 'true'"),'result input unblocked');
  await tap(cdp,'.next[data-action=next]');
  await requireEvent(cdp,'result_continue');
  await requireEvent(cdp,'ad_next_level');
  await requireEvent(cdp,'level_start',2);
  const ui=await observed(cdp);
  assert(ui.every(e=>e.outcome==='disabled'), 'Unexpected native bridge return on actual UI route');
  assert.equal(ui.filter(e=>e.event==='level_complete').length,1);
  const fromUI=await inspect(cdp); checkCounts(fromUI);
  assert(fromUI.completed>=startup.completed+ui.length,'Native count must cover observed real UI emissions');
  checkOffline(); checkTarget();
  report.checks.push('Real app Home -> level -> pause/resume -> keyboard move/finish -> Next emits accepted disabled outcomes once');

  // Local-only synthetic validator probes of the six historically rejected names.
  // Do not call an ads bridge or modify a real game reward; no API key and no network.
  const oldNames=[
    ['ad_offer',{placement:'hint-coins'}],
    ['ad_event',{format:'rewarded',phase:'load_error'}],
    ['ad_reward_granted',{placement:'hint-coins',amount:150,recovered:false}],
    ['hint_purchase',{count:1,price:60,remaining:4}],
    ['result_continue',{level_id:'qa-local',first_clear:false}],
    ['ad_next_level',{level_id:'qa-local'}]
  ];
  // Quiesce UI with provider-safe own game pause; do not touch any ad.
  await tap(cdp,'[data-action=pause]');
  await until(async()=> (await observed(cdp)).filter(x=>x.event==='level_pause').length===2,'second game pause');
  const begin=await inspect(cdp); checkCounts(begin);
  for(const [name,params] of oldNames) assert.deepEqual(await probe(cdp,name,{schema:1,...params}),{rejected:false,outcome:'disabled'});
  assert.equal((await probe(cdp,'invalid_event_local',{schema:1})).rejected,true);
  assert.equal((await probe(cdp,'app_ready',{schema:1,invalid_key_local:true})).rejected,true);
  const final=await inspect(cdp);checkCounts(final);
  assert(final.accepted-begin.accepted>=6,'Six local validator calls must reach the native accepted counter');
  assert.equal(final.rejected-begin.rejected,2);
  const additionalAcceptedUiEvents=final.accepted-begin.accepted-6;
  assert.equal(final.completed-begin.completed,8+additionalAcceptedUiEvents);
  // An offline SDK may independently emit a legitimate failure event; keep it visible instead of blaming a validator call.
  report.checks.push('Six previously rejected names accepted and two invalid probes rejected; SDK call count zero');
  report.candidate={apkSha256:createHash('sha256').update(readFileSync(candidate)).digest('hex'),startup,fromUI,final,uiEvents:ui.map(x=>x.event),additionalAcceptedUiEvents,providerSdkActive:false,cloudDelivery:'NOT_EXERCISED'};
  console.log('PASS:',report.checks.join('; '));
} catch(e) {
  report.error=String(e?.message||'UNKNOWN').slice(0,180);
  console.error('FAIL:',report.error);
  process.exitCode=1;
} finally {
  cdp?.close();
  try { adb('forward','--remove','tcp:9222'); } catch {}
  try { wipeTestOnly(); } catch {}
  mkdirSync('.test-output/native-analytics',{recursive:true});
  writeFileSync('.test-output/native-analytics/result.json',JSON.stringify(report,null,2));
}

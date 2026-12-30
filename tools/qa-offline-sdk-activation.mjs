import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';

// Run only in a disposable offline emulator, after the workflow's strict APK guard.
// This QA variant has a synthetic UUID and SDK data sending disabled at activation.
// Never record payload, identifiers or raw SDK logs; emulator network stays offline.
const pkg = 'com.danilah.roadlines.playtest';
const activity = pkg + '/com.danilah.roadlines.MainActivity';
const report = { qaOnly: true, network: 'offline', sdkSending: 'disabled_at_activation', candidate: null, checks: [], error: null };
const candidate = process.argv[2];
assert(candidate, 'Synthetic offline SDK debug APK required');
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
  assert.equal(s.enabled, true);
  assert.equal(s.state, 'enabled');
  assert.equal(s.disabled, 0);
  assert.equal(s.sdkErrors, 0);
  for (const k of ['completed','accepted','rejected','disabled']) assert(Number.isSafeInteger(s[k]) && s[k] >= 0);
  assert.equal(s.completed, s.accepted + s.rejected);
  assert.equal(s.accepted, s.sdkCallReturned);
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
  await until(async()=> (await observed(cdp)).filter(x=>x.event===event && x.outcome==='sdk_call_returned').length===count,event);
}
let cdp;
try {
  cdp=await start(candidate);
  // Wait for actual startup report to finish. No fabricated event or save.
  await until(async()=> (await inspect(cdp)).completed>=1,'initial real startup report');
  const startup=await inspect(cdp); report.startup = startup; checkCounts(startup);
  const adsStartup=await cdp.evaluate("Capacitor.nativePromise('RoadAds','status',{})");
  assert.equal(adsStartup.mode,'demo');
  report.adsStartup={mode:adsStartup.mode,ready:adsStartup.ready,banner:adsStartup.banner,interstitial:adsStartup.interstitial,rewarded:adsStartup.rewarded};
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
  assert(ui.every(e=>e.outcome==='sdk_call_returned'), 'Unexpected native SDK return on actual UI route');
  assert.equal(ui.filter(e=>e.event==='level_complete').length,1);
  const fromUI=await inspect(cdp); checkCounts(fromUI);
  assert(fromUI.completed>=startup.completed+ui.length,'Native count must cover observed real UI emissions');
  checkOffline(); checkTarget();
  report.checks.push('Real app Home -> level -> pause/resume -> move/finish -> Next invoked the real AppMetrica SDK locally; all report calls returned');
  const adsEnd=await cdp.evaluate("Capacitor.nativePromise('RoadAds','status',{})");
  assert.equal(adsEnd.mode,'demo');
  report.adsEnd={mode:adsEnd.mode,ready:adsEnd.ready,banner:adsEnd.banner,interstitial:adsEnd.interstitial,rewarded:adsEnd.rewarded};
  assert.equal(fromUI.rejected,0);
  assert(fromUI.sdkCallReturned>=8);
  report.candidate={apkSha256:createHash('sha256').update(readFileSync(candidate)).digest('hex'),startup,fromUI,uiEvents:ui.map(x=>x.event),providerSdkActive:true,cloudDelivery:'NOT_EXERCISED',dataSending:'DISABLED_AT_ACTIVATION'};

  console.log('PASS:',report.checks.join('; '));
} catch(e) {
  report.error=String(e?.message||'UNKNOWN').slice(0,180);
  console.error('FAIL:',report.error);
  process.exitCode=1;
} finally {
  cdp?.close();
  try { adb('forward','--remove','tcp:9222'); } catch {}
  try { wipeTestOnly(); } catch {}
  mkdirSync('.test-output/offline-sdk',{recursive:true});
  writeFileSync('.test-output/offline-sdk/result.json',JSON.stringify(report,null,2));
}

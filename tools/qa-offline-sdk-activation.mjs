import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';

// Run only in a disposable offline emulator, after the workflow's strict APK guard.
// This QA variant has a synthetic UUID and SDK data sending disabled at activation.
// Never record payload, identifiers or raw SDK logs; emulator network stays offline.
const pkg = 'com.danilah.roadlines.playtest';
const activity = pkg + '/com.danilah.roadlines.MainActivity';
const report = { qaOnly: true, network: 'offline', sdkSending: 'disabled_at_activation', candidate: null,
  phase: 'initial', phases: [], transportAttempts: [], nativeMarkers: [], checks: [], error: null };
const startedAt = Date.now();
function mark(phase) {
  report.phase=phase;
  report.phases.push({ phase, elapsedMs: Date.now()-startedAt });
  console.log('PHASE:',phase);
}
const allowedMarkers=new Set([
  'application_enter','application_super_returned','configuration_error','no_config','config_loaded',
  'activate_begin','activate_returned','activation_error','auto_tracking_begin','auto_tracking_returned','activity_tracking_error',
  'activity_enter','activity_super_begin','activity_super_returned','activity_create_returned','activity_resumed','activity_focus_true',
  'native_status_begin','native_status_resolved','sdk_report_begin','sdk_report_returned','sdk_report_error'
]);
function collectNativeMarkers() {
  try {
    // Only our fixed-category QA log tag; never save raw device logs or PID/SDK data.
    const raw=adb('logcat','-d','-v','brief','-s','RoadQaInit:I','*:S');
    report.nativeMarkers=raw.split('\n').map(x=>x.match(/^I\/RoadQaInit\s*\(\s*\d+\):\s*([a-z_]+)\s*$/)?.[1])
      .filter(x=>allowedMarkers.has(x)).slice(0,128);
    console.log('NATIVE_FIXED_MARKERS:',report.nativeMarkers.join(','));
  } catch { report.nativeMarkerRead='UNAVAILABLE'; }
}
function safeError(e) {
  const message=String(e?.message||'');
  // Fail closed; arbitrary assertion text, SDK details and exception payload are not recorded.
  const known=message.match(/^(?:ADB_OPERATION_FAILED:[a-z_]+|WAIT_TIMEOUT:[A-Z_]+|CDP_OPEN_TIMEOUT|CDP_OPEN_ERROR|CDP_COMMAND_ERROR:[A-Za-z.]+|CDP_TIMEOUT:[A-Za-z.]+|WEBVIEW_EVALUATION_FAILED|TRANSPORT_PROBE_BAD|TRANSPORT_PRECONDITION_BLOCKED|NATIVE_STATUS_UNEXPECTED)$/);
  return known ? known[0] : 'ASSERTION_OR_RUNTIME_FAILED';
}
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
  assert.equal(adb('shell', 'settings', 'get', 'global', 'wifi_on'), '0');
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
    try { await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(Error('CDP_OPEN_TIMEOUT')), 10000);
      ws.addEventListener('open', () => { clearTimeout(t); resolve(); }, { once: true });
      ws.addEventListener('error', () => { clearTimeout(t); reject(Error('CDP_OPEN_ERROR')); }, { once: true });
    }); } catch (e) { try { ws.close(); } catch {} throw e; }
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
  async evaluate(expression, awaitPromise = true) {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise, returnByValue: true });
    if (r.exceptionDetails) throw Error('WEBVIEW_EVALUATION_FAILED');
    return r.result.value;
  }
  close() { try { this.ws.close(); } catch {} }
}
async function start(apk) {
  mark('EMULATOR_PREFLIGHT');
  checkOffline();
  await until(() => adb('shell','getprop','sys.boot_completed')==='1' &&
    adb('shell','pm','path','android').includes('package:'),'BOOT_FRAMEWORK',30000);
  adb('shell','input','keyevent','KEYCODE_WAKEUP');
  adb('shell','wm','dismiss-keyguard');
  mark('INSTALL');
  wipeTestOnly();
  adb('install', apk);
  assert(adb('shell', 'pm', 'list', 'packages', pkg).split('\n').includes('package:' + pkg));
  mark('ACTIVITY_LAUNCH');
  adb('shell', 'am', 'start', '-W', '-n', activity);
  mark('ACTIVITY_RESUME_WAIT');
  await until(() => {
    try {
      checkTarget();
      // Independently check own visible window as well as top-resumed Activity.
      return adb('shell','dumpsys','window').split('\n').some(line =>
        line.includes('mCurrentFocus=') && line.includes(pkg + '/'));
    } catch { return false; }
  }, 'OWN_FOCUS',35000);
  mark('ACTIVITY_OWN_FOCUS');
  collectNativeMarkers();
  let cdp;
  // At most three bounded transport connections BEFORE any test or native invocation.
  // No app restart/reinstall, network alteration, or UI/event retry.
  for(let attempt=1;attempt<=3;attempt++){
    const entry={attempt, phase:'WEBVIEW_DISCOVERY', error:null};
    report.transportAttempts.push(entry);
    mark('WEBVIEW_DISCOVERY');
    try {
      try { adb('forward','--remove','tcp:9222'); } catch {}
      let target,forwardPid;
      await until(async () => {
        const pid = adb('shell', 'pidof', pkg).split(/\s+/)[0];
        if (!/^\d+$/.test(pid)) return false;
        if (!adb('shell', 'cat', '/proc/net/unix').includes('webview_devtools_remote_' + pid)) return false;
        if (forwardPid!==pid) {
          if(forwardPid){try {adb('forward','--remove','tcp:9222')}catch{}}
          adb('forward', 'tcp:9222', 'localabstract:webview_devtools_remote_' + pid);
          forwardPid=pid;
        }
        try {
          const pages = await (await fetch('http://127.0.0.1:9222/json/list', { signal: AbortSignal.timeout(3000) })).json();
          const ready = pages.filter(p => p.type === 'page' && /^https?:\/\/(?:localhost|127\.0\.0\.1)(?:[:/]|$)/.test(p.url));
          if (ready.length !== 1 || !ready[0].webSocketDebuggerUrl) return false;
          target = ready[0].webSocketDebuggerUrl;
          return true;
        } catch { return false; }
      }, 'WEBVIEW_DISCOVERY',20000);
      entry.phase='WEBSOCKET_CONNECT';mark(entry.phase);
      cdp=await CDP.connect(target);
      entry.phase='RUNTIME_ENABLE';mark(entry.phase);
      await cdp.send('Runtime.enable');
      entry.phase='FIRST_PURE_EVALUATE';mark(entry.phase);
      if(await cdp.evaluate('1+1',false)!==2)throw Error('TRANSPORT_PROBE_BAD');
      entry.phase='TRANSPORT_READY';mark(entry.phase);
      break;
    } catch(e){
      entry.error=safeError(e);
      cdp?.close();cdp=null;
      collectNativeMarkers();
      if(entry.error.startsWith('ADB_OPERATION_FAILED:'))throw e;
      if(attempt===3)throw Error('TRANSPORT_PRECONDITION_BLOCKED');
      await pause(1000);
    }
  }
  assert(cdp);
  try{
    mark('WEBVIEW_APP_READY_WAIT');
    await until(async () => cdp.evaluate("Boolean(document.querySelector('#app[data-ready=true]') && globalThis.Capacitor?.isNativePlatform?.() && typeof globalThis.Capacitor.nativePromise === 'function')",false), 'WEBVIEW_APP_READY',35000);
    mark('WEBVIEW_APP_READY');
    return cdp;
  }catch(e){cdp.close();throw e;}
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
  report.apkSha256=createHash('sha256').update(readFileSync(candidate)).digest('hex');
  cdp=await start(candidate);
  // First actual native status call is isolated from the WebView-only probe.
  mark('FIRST_NATIVE_STATUS_BEGIN');
  const first=await inspect(cdp);
  if(!first || !['not_initialized','no_config','configuration_error','activation_error','activity_tracking_error','enabled'].includes(first.state))throw Error('NATIVE_STATUS_UNEXPECTED');
  report.firstStatus={state:first.state,enabled:first.enabled===true,completed:first.completed,accepted:first.accepted,rejected:first.rejected,disabled:first.disabled,sdkCallReturned:first.sdkCallReturned,sdkErrors:first.sdkErrors};
  mark('FIRST_NATIVE_STATUS_RETURNED');
  if(first.state!=='enabled'||first.enabled!==true)throw Error('NATIVE_STATUS_UNEXPECTED');
  // Wait for actual startup report to finish. No fabricated event or save.
  mark('STARTUP_REPORT_WAIT');
  await until(async()=> (await inspect(cdp)).completed>=1,'STARTUP_REPORT',30000);
  const startup=await inspect(cdp); report.startup = startup; checkCounts(startup);
  mark('STARTUP_REPORT_RETURNED');
  mark('ADS_LOCAL_STATUS_BEGIN');
  const adsStartup=await cdp.evaluate("Capacitor.nativePromise('RoadAds','status',{})");
  assert.equal(adsStartup.mode,'demo');
  report.adsStartup={mode:adsStartup.mode,ready:adsStartup.ready,banner:adsStartup.banner,interstitial:adsStartup.interstitial,rewarded:adsStartup.rewarded};
  mark('ADS_LOCAL_STATUS_RETURNED');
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
  mark('ACTUAL_UI_ENTRY');
  await tap(cdp,'[data-action=continue]');
  await requireEvent(cdp,'level_start');
  mark('ACTUAL_UI_LEVEL_START');
  await tap(cdp,'[data-action=pause]');
  await requireEvent(cdp,'level_pause');
  mark('ACTUAL_UI_PAUSE');
  await tap(cdp,'[data-action=resume]');
  await until(async()=>cdp.evaluate("document.querySelector('#app')?.dataset.blocked !== 'true'"),'resume input unblocked');
  assert.equal(await cdp.evaluate("document.querySelector('#board').focus();document.activeElement?.id"),'board');
  await right(cdp); await requireEvent(cdp,'first_move');
  await right(cdp); await requireEvent(cdp,'level_complete');
  mark('ACTUAL_UI_LEVEL_COMPLETE');
  await until(async()=>cdp.evaluate("document.querySelector('#app')?.dataset.blocked !== 'true'"),'result input unblocked');
  await tap(cdp,'.next[data-action=next]');
  await requireEvent(cdp,'result_continue');
  await requireEvent(cdp,'ad_next_level');
  await requireEvent(cdp,'level_start',2);
  const ui=await observed(cdp);
  assert(ui.every(e=>e.outcome==='sdk_call_returned'), 'Unexpected native SDK return on actual UI route');
  assert.equal(ui.filter(e=>e.event==='level_complete').length,1);
  mark('ACTUAL_UI_NEXT');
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

  mark('COMPLETE');
  console.log('PASS:',report.checks.join('; '));
} catch(e) {
  report.error=safeError(e);
  console.error('FAIL:',report.phase,report.error);
  process.exitCode=1;
} finally {
  collectNativeMarkers();
  cdp?.close();
  try { adb('forward','--remove','tcp:9222'); } catch {}
  try { wipeTestOnly(); } catch {}
  mkdirSync('.test-output/offline-sdk',{recursive:true});
  writeFileSync('.test-output/offline-sdk/result.json',JSON.stringify(report,null,2));
}

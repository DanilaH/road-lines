import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
const pkg='com.danilah.roadlines.playtest',component=pkg+'/com.danilah.roadlines.MainActivity';
const report={qaOnly:true,marker:'road-'+process.env.GITHUB_RUN_ID,adsSdkAbsent:true,launches:0,continueTaps:0,rightKeys:0,networkValidated:false,phase:'init',eventNames:[],flushReturned:false,startedUtc:null,endedUtc:null,error:null};
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
function adb(...a){const r=spawnSync('adb',a,{encoding:'utf8',timeout:20000,maxBuffer:4*1024*1024});if(r.status!==0||r.error)throw Error('ADB_FAILED');return r.stdout.trim();}
function phase(p){report.phase=p;console.log(p);}
async function wait(f,n,ms=30000){const end=Date.now()+ms;while(Date.now()<end){const result=f();if(result)return result;await sleep(500);}throw Error(n);}
function focus(){const lines=adb('shell','dumpsys','window').split('\n');return lines.some(l=>l.includes('mCurrentFocus=')&&l.includes(component));}
function validated(){return adb('shell','dumpsys','connectivity').split('\n').some(l=>l.includes('VALIDATED')&&(l.includes('INTERNET')||l.includes('Transports:'))&&!l.includes('NOT_VALIDATED'));}
function readMarkers(){
 const raw=adb('logcat','-d','-v','brief','-s','RoadQaControl:I','*:S');
 return raw.split('\n').map(l=>l.match(/^I\/RoadQaControl\s*\(\s*\d+\):\s*(sdk_active|sdk_error|flush_begin|flush_returned|flush_error|event_returned:[a-z_]+|continue_ready:\d+:\d+|board_ready)\s*$/)?.[1]).filter(Boolean);
}
function events(ms=readMarkers()){return ms.filter(x=>x.startsWith('event_returned:')).map(x=>x.split(':')[1]).filter(x=>/^(?:app_ready|startup_error|level_start|first_move|level_complete|level_exit|level_pause|level_reset|hint_request|hint_result|hint_spent|hint_repeat|theme_purchase|theme_selected|wheel_reward|save_error|save_conflict|language_change|ad_offer|ad_event|ad_reward_granted|hint_purchase|result_continue|ad_next_level)$/.test(x));}
function exact(ms,e){return events(ms).filter(x=>x===e).length===1;}
try{
 assert(/^road-[0-9]+$/.test(report.marker));
 phase('preflight');
 await wait(()=>adb('shell','getprop','sys.boot_completed')==='1','BOOT_TIMEOUT',60000);
 adb('shell','input','keyevent','KEYCODE_WAKEUP');adb('shell','wm','dismiss-keyguard');
 await wait(validated,'NETWORK_UNVALIDATED',30000);report.networkValidated=true;
 assert(!adb('shell','pm','list','packages',pkg).split('\n').includes('package:'+pkg));
 adb('logcat','-c');
 adb('install',process.argv[2]);
 assert(adb('shell','pm','list','packages',pkg).split('\n').includes('package:'+pkg));
 phase('one_launch');
 report.startedUtc=new Date().toISOString();report.launches=1;
 adb('shell','am','start','-W','-n',component);
 await wait(()=>focus()&&readMarkers().includes('sdk_active')&&exact(readMarkers(),'app_ready'),'OWN_FOCUS_OR_STARTUP_TIMEOUT',60000);
 phase('actual_home_continue');
 const lastPoint=()=>{if(!focus())return null;return readMarkers().filter(x=>x.startsWith('continue_ready:')).at(-1)||null;};
 const first=await wait(lastPoint,'CONTINUE_NOT_READY',25000);
 // Clear only own QA marker log buffer is not permitted: retain all evidence.
 // Wait for a newly appended identical geometry generated while own window has focus.
 const count=readMarkers().filter(x=>x.startsWith('continue_ready:')).length;
 await wait(()=>{const q=readMarkers().filter(x=>x.startsWith('continue_ready:'));return focus()&&q.length>count&&q.at(-1)===first;},'CONTINUE_FRESHNESS_TIMEOUT',5000);
 const boardCountBefore=readMarkers().filter(x=>x==='board_ready').length;
 assert(focus());
 const [,x,y]=first.split(':');report.continueTaps=1;adb('shell','input','tap',x,y);
 phase('actual_level_start');
 await wait(()=>focus()&&readMarkers().filter(x=>x==='board_ready').length>boardCountBefore&&exact(readMarkers(),'level_start'),'BOARD_OR_LEVEL_START_TIMEOUT',25000);
 // showGame already focuses the real board. A single ordinary directional input, no simulated report or game state.
 const boardCount=readMarkers().filter(x=>x==='board_ready').length;
 await wait(()=>focus()&&readMarkers().filter(x=>x==='board_ready').length>boardCount,'BOARD_FRESHNESS_TIMEOUT',5000);
 assert(focus());report.rightKeys=1;adb('shell','input','keyevent','KEYCODE_DPAD_RIGHT');
 phase('actual_first_move');
 await wait(()=>exact(readMarkers(),'first_move')&&readMarkers().includes('flush_returned'),'FIRST_MOVE_OR_FLUSH_TIMEOUT',25000);
 const ms=readMarkers();assert(!ms.includes('sdk_error')&&!ms.includes('flush_error'));
 assert.equal(ms.filter(x=>x==='flush_begin').length,1);
 assert.equal(ms.filter(x=>x==='flush_returned').length,1);
 report.flushReturned=true;
 phase('delivery_window');
 await sleep(45000);
 assert(focus());adb('shell','input','keyevent','KEYCODE_HOME');
 await sleep(90000);
 const final=readMarkers();report.eventNames=events(final);
 for(const e of ['app_ready','level_start','first_move']) assert(exact(final,e));
 assert(!report.eventNames.some(x=>x.startsWith('ad_')));
 assert(!final.includes('sdk_error')&&!final.includes('flush_error'));
 phase('local_sdk_success_cloud_pending');
} catch(e) {const allowed=/^(?:ADB_FAILED|[A-Z_]+_TIMEOUT|NETWORK_UNVALIDATED)$/;report.error=allowed.test(String(e?.message))?String(e.message):'ASSERTION_OR_RUNTIME_FAILED';process.exitCode=1;}
finally {
 report.endedUtc=new Date().toISOString();
 try{report.eventNames=events();const markers=readMarkers();report.flushReturned=markers.includes('flush_returned');report.sdkActive=markers.includes('sdk_active');report.flushCalls=markers.filter(x=>x==='flush_begin').length;}catch{}
 mkdirSync('.test-output/actual-key',{recursive:true});
 writeFileSync('.test-output/actual-key/result.json',JSON.stringify(report,null,2));
 console.log('QA_RESULT',JSON.stringify(report));
 // No relaunch, no app-data export. The disposable runner/emulator is destroyed.
}

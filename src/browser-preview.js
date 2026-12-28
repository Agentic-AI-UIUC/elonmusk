import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:net';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { execFile } from 'node:child_process';
import { CHECK_HOST, openPublicProxy, publicDestination, publicTarget } from './browser-local-network.js';
import { addressMayShow } from './browser-preview-share.js';
import { inPrivateArea, loadSignin, refreshSignin, savedSites, siteRoot } from './browser-signins.js';

const ELEMENT = 'element-6066-11e4-a52e-4f735466cecf';
const KEYS = { Backspace:'\uE003', Tab:'\uE004', Return:'\uE006', Enter:'\uE007', Shift:'\uE008', Control:'\uE009', Alt:'\uE00A', Escape:'\uE00C', Space:'\uE00D', PageUp:'\uE00E', PageDown:'\uE00F', End:'\uE010', Home:'\uE011', ArrowLeft:'\uE012', ArrowUp:'\uE013', ArrowRight:'\uE014', ArrowDown:'\uE015', Insert:'\uE016', Delete:'\uE017', Meta:'\uE03D' };
const k = (s) => KEYS[s] || (Array.from(s).length === 1 ? s : '');
const button = (b) => ({left:0,middle:1,right:2})[b] ?? 0;
const point = (n, max) => Math.round(Math.min(Math.max(0, Number(n) || 0), Math.max(0, max - 1)));
const clean = (s) => String(s || '').replace(/[\r\n\t ]+/g,' ').trim();

// Anyone in Discord can use it: every session proves its traffic goes through the public-only filter before the first
// page opens (see filterPreview). BROWSER_PREVIEW_ACCESS=owner limits it to the Mac's owner again.
export function previewRequesterAllowed(config, requester) {
  if (config.previewAccess !== 'owner') return /^\d{16,22}$/.test(requester || '');
  return /^\d{16,22}$/.test(config.localOwnerId || '') && config.localOwnerId === requester;
}

export const FROZEN='That page froze the browser with its own pop-up, most likely a sign-in box (HTTP login).';
export function imageSize(png) {
  if (png.length < 24 || png.readUInt32BE(0) !== 0x89504e47 || png.toString('ascii', 12, 16) !== 'IHDR') throw Error('Preview did not return a PNG frame.');
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

function native(binary, args, input, ms = 4000) {
  return new Promise((resolve,reject) => {
    const child=spawn(binary,args,{stdio:['pipe','pipe','ignore']});
    let chunks=[], bytes=0, done=false;
    const end=(e,value)=>{if(done)return;done=true;clearTimeout(timer);if(e){child.kill();reject(e);}else resolve(value);};
    const timer=setTimeout(()=>end(Error('Preview window helper timed out.')),ms);
    child.once('error',end);
    child.stdout.on('data',c=>{bytes+=c.length;if(bytes>16*1024*1024)end(Error('Preview frame is too large.'));else chunks.push(c);});
    child.stdin.on('error',()=>{});
    child.once('close',code=>code===0&&bytes?end(null,Buffer.concat(chunks)):end(Error('Preview window capture unavailable.')));
    child.stdin.end(input);
  });
}
// Preview lives in a headless macOS VM (deploy/mac/vm.sh): its own screen, mouse and keyboard, no window on the Mac
// people are using. Everything it needs goes over one key-only SSH connection to that VM.
const quote=(s)=>`'${String(s).replaceAll("'", "'\\''")}'`;
const sshArgs=(vm,extra=[])=>['-F',vm.ssh,...extra,vm.name];
const guest=(vm,args,ms)=>native('/usr/bin/ssh',[...sshArgs(vm),args.map(quote).join(' ')],undefined,ms);
const guestRun=(vm,args,timeout=12_000)=>new Promise((r)=>execFile('/usr/bin/ssh',[...sshArgs(vm),args.map(quote).join(' ')],{timeout},(e)=>r(!e)));
async function windowList(vm, marker) {
  try { return JSON.parse((await guest(vm,[vm.windowTool,...(marker?['find',marker]:['list'])])).toString()); } catch { return []; }
}

async function portForDriver() {
  const server=createServer();
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const port=server.address().port;
  await new Promise((r)=>server.close(r));
  return port;
}
async function goPublic(raw) { const {u,host}=publicTarget(raw); await publicDestination(host); return u.href; }

const DOMAIN = 'com.apple.SafariTechnologyPreview';
const run = (cmd, args, timeout) => new Promise((resolve) => execFile(cmd, args, { timeout }, (e) => resolve(!e)));
let filter = null;
// Safari's driver refuses a proxy capability, but the Preview app's WebKit reads its own proxy setting at launch.
// Inside the VM that points at an SSH-forwarded port ending at the public-only filter in this process, so when the bot
// is down Preview has no network at all instead of an unfiltered one.
async function filterPreview(port, vm) {
  filter ||= openPublicProxy({ port }).catch((e) => { filter = null; throw e; });
  await filter;
  const set = ['WebKit2HTTPProxy', 'WebKit2HTTPSProxy'].map((key) => `/usr/bin/defaults write ${DOMAIN} ${key} http://127.0.0.1:${port}`).join(' && ');
  if (!await guestRun(vm, ['/bin/sh', '-c', set], 20_000)) throw Error('The browser VM is not answering. It restarts by itself; try again in a minute.');
}
// BROWSER_PREVIEW_VM_IDLE_MIN=0 keeps the VM on around the clock (its own LaunchAgent runs it, see deploy/mac/README.md)
// with Safari already open. Any other number shuts it down after that many quiet minutes.
let vmOff = null;
export const alwaysOn = (config) => !!config.previewVmTool && !(config.previewVmIdleMin > 0);
async function startVm(config) {
  clearTimeout(vmOff);
  if (config.previewVmTool && !await run(config.previewVmTool, ['up'], 150_000)) throw Error('The browser VM did not start.');
}
function vmIdle(config) {
  clearTimeout(vmOff);
  if (!config.previewVmTool || alwaysOn(config)) return;
  vmOff = setTimeout(() => run(config.previewVmTool, ['down'], 90_000), Math.max(0.2, config.previewVmIdleMin) * 60_000);
}
export async function stopPreviewVm(config) {
  clearTimeout(vmOff);
  closing = true;
  clearInterval(watch);
  const s = await spare?.catch(() => null);
  spare = null;
  await s?.browser.close().catch(() => {});
  await dropEngine();
  if (config.previewVmTool && !alwaysOn(config)) await run(config.previewVmTool, ['down'], 20_000);
}

// Safari and its driver stay open between jobs: starting them took 9 to 12 s of every ask (measured Dec 26), a new
// session on a running Safari takes 1 to 2. Each session still has its own empty cookie jar.
let engine = null, engineStarting = null, engineWork = Promise.resolve();
const inTurn = (fn) => { const r = engineWork.then(fn); engineWork = r.catch(() => {}); return r; };
const vmOf = (config) => ({ ssh: config.previewVmSsh, name: config.previewVm, windowTool: config.previewVmWindowTool });
async function startEngine(config) {
  const vm = vmOf(config);
  await startVm(config);
  await filterPreview(config.previewProxyPort, vm);
  await stopPreview(vm); // one bot, one browser: anything left in there is from a crash
  const port = await portForDriver();
  const e = { vm, port, api: `http://127.0.0.1:${port}`, failed: false, said: '', sessions: 0, at: Date.now(), ended: new EventEmitter() };
  e.child = spawn('/usr/bin/ssh', [...sshArgs(vm, ['-o', 'ControlPath=none', '-o', 'ExitOnForwardFailure=yes', '-L', `127.0.0.1:${port}:127.0.0.1:${port}`, '-R', `127.0.0.1:${config.previewProxyPort}:127.0.0.1:${config.previewProxyPort}`]), `exec ${quote(config.previewDriver)} --port ${port}`], { stdio: ['ignore', 'ignore', 'pipe'] });
  e.child.stderr.on('data', (d) => { e.said = (e.said + d).slice(-600); });
  const over = (why) => { if (e.failed) return; e.failed = true; if (engine === e) { engine = null; console.warn(`[browser] VM tunnel ended (${why}) ${e.said.trim().replace(/\s+/g, ' ').slice(-300)}`); } e.ended.emit('end'); };
  e.child.once('error', () => over('error'));
  e.child.once('exit', (code, sig) => over(sig || code)); // the SSH connection carries the network too: no tunnel, no browser
  for (let i = 0; i < 38 && !e.failed; i++) {
    try { await fetch(`${e.api}/status`, { signal: AbortSignal.timeout(500) }); return e; } catch { await delay(150); }
  }
  e.failed = true; e.child.kill();
  throw Error('The Preview automation service did not start.');
}
async function getEngine(config) {
  if (engine && !engine.failed) return engine;
  engineStarting ||= inTurn(() => startEngine(config)).then((e) => { engine = e; return e; }).finally(() => { engineStarting = null; });
  return engineStarting;
}
async function dropEngine() {
  const e = engine;
  engine = null;
  if (!e) return;
  e.failed = true;
  e.ended.emit('end');
  await inTurn(async () => { await stopPreview(e.vm); e.child.kill(); });
}

// With the VM always on, one session waits open for the next ask, and a check runs once a minute: is the VM answering,
// is its clock right (it has no internet to set it by, and a wrong clock breaks HTTPS), is the waiting session alive.
let spare = null, spareAt = 0, inUse = 0, watch = null, closing = false, misses = 0;
export function warmPreview(config) {
  if (closing || !alwaysOn(config) || spare || inUse || !config.previewVmSsh) return;
  spareAt = Date.now();
  const mine = openFresh(config).catch((e) => { console.warn('[browser] warm-up failed:', e.message); if (spare === mine) spare = null; return null; });
  spare = mine;
}
export async function checkPreview(config) {
  if (closing || inUse || !alwaysOn(config)) return;
  const vm = vmOf(config);
  const said = await guest(vm, ['/bin/date', '+%s']).then((b) => Number(b.toString().trim()), () => 0);
  if (!said) {
    if (++misses < 3) return;
    misses = 0;
    console.warn('[browser] the VM stopped answering, restarting it');
    const s = spare; spare = null;
    (await s?.catch(() => null))?.browser.close().catch(() => {});
    await dropEngine();
    await run(config.previewVmTool, ['restart'], 150_000);
    warmPreview(config);
    return;
  }
  misses = 0;
  if (Math.abs(said - Date.now() / 1000) > 3) await guestRun(vm, ['/bin/sh', '-c', `sudo -n date -u -r ${Math.round(Date.now() / 1000)} >/dev/null; sudo -n date -u ${new Date().toISOString().replace(/^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d).*$/, '$2$3$4$5$1.$6')}`]);
  if (inUse || closing) return;
  const s = spare && Date.now() - spareAt > 30_000 ? await spare : null;
  // A Safari that has been up for half a day or has run many sessions starts over while nobody is waiting.
  const stale = s && (Date.now() - spareAt > 4 * 3600_000 || !s.browser.isConnected() || !await s.page.title().then(() => true, () => false));
  const old = engine && (Date.now() - engine.at > 12 * 3600_000 || engine.sessions > 60);
  if (inUse || closing || (!stale && !old && spare)) return;
  if (s) { spare = null; await s.browser.close().catch(() => {}); }
  if (old) await dropEngine();
  warmPreview(config);
}
export function keepPreviewWarm(config) {
  if (!alwaysOn(config) || watch) return;
  closing = false;
  warmPreview(config);
  watch = setInterval(() => { checkPreview(config).catch((e) => console.warn('[browser] VM check:', e.message)); }, 60_000);
  watch.unref?.();
}
export async function openPreviewBrowser(config) {
  if (!config.previewVmSsh) throw Error('The browser VM is not set up on this Mac (deploy/mac/vm.sh).');
  const waiting = spare;
  spare = null;
  inUse++;
  try {
    const s = await waiting;
    if (s) {
      if (s.browser.isConnected() && await s.page.title().then(() => true, () => false)) { s.context.lease.taken = true; return s; }
      await s.browser.close().catch(() => {});
    }
    const fresh = await openFresh(config);
    fresh.context.lease.taken = true;
    return fresh;
  } catch (e) { inUse--; throw e; }
}

export async function closePreviewFilter() { const f = filter; filter = null; (await f?.catch(() => null))?.close(); }
const stopPreview = (vm) => guestRun(vm, ['/bin/sh', '-c', "pkill -f '[S]afari Technology Preview.app/Contents/MacOS'; sleep 0.6; pkill -9 -f '[S]afari Technology Preview.app/Contents/MacOS'; true"]);

// Sites with long pages (LinkedIn) skip drawing what is off screen, and Safari then gives an empty innerText for it: fall
// back to the text itself.
const TEXT=`
const tx=(e)=>{const t=e.innerText;if(t&&t.trim())return t;const o=[],w=document.createTreeWalker(e,4);let n;while((n=w.nextNode())&&o.length<400)if(!/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(n.parentElement?.tagName||''))o.push(n.data);return o.join(' ');};
`;
// Each element is listed once: Safari refuses an answer that holds the same element twice ("cyclic structures"), which
// left the driver without a tree on LinkedIn's feed (Dec 26).
// This script is fixed application code. The model gets short text and element handles, never script execution.
// It walks open shadow roots too: Reddit and other component-built sites keep nearly everything inside them.
const TREE = `${TEXT}
const lines=[], elements=[], seen=new Map(), MAX=900, MAXREF=450;
const sq=(s,n)=>String(s||'').replace(/\\s+/g,' ').trim().slice(0,n);
const SKIP=new Set(['script','style','noscript','template','head','meta','link','svg','path']);
const ROLES=new Set(['button','checkbox','radio','tab','menuitem','menuitemcheckbox','menuitemradio','listbox','option','switch','combobox','textbox','searchbox','slider','spinbutton','link','gridcell','treeitem']);
const shown=(el)=>el.checkVisibility?el.checkVisibility({visibilityProperty:true,contentVisibilityAuto:false}):el.getClientRects().length>0;
// Tiles, grid cells and draggable things also get their center on the screenshot, so nothing has to be aimed by eye.
const spot=(el,name)=>{if(name.length>3&&!el.draggable&&el.getAttribute('role')!=='gridcell'||el.tagName==='A'||el.tagName==='IMG')return '';const r=el.getBoundingClientRect(),x=Math.round(r.x+r.width/2),y=Math.round(r.y+r.height/2);return x>0&&y>0&&x<innerWidth&&y<innerHeight?' @'+x+','+y:'';};
const add=(role,name,el,extra)=>{extra=(el?spot(el,name||''):'')+(extra||'');let k=el&&seen.get(el);if(el&&!k&&elements.length<MAXREF){k=elements.push(el);seen.set(el,k);}const ref=k?' [ref=e'+k+']':'';lines.push('- '+role+(name?' '+JSON.stringify(name):'')+ref+(extra||''));};
const inline=(el)=>{for(const c of el.children){const t=c.tagName.toLowerCase();if(SKIP.has(t))continue;if(c.shadowRoot||!['b','strong','em','i','span','small','code','time','sup','sub','mark','u','s','br','abbr','q','cite','kbd','wbr'].includes(t)||c.getAttribute('role')||c.onclick||!inline(c))return false;}return true;};
let done=null;
function visit(el,ptr){
  if(lines.length>=MAX||el===done)return;
  const tag=el.tagName.toLowerCase();
  if(SKIP.has(tag)||el.getAttribute('aria-hidden')==='true'&&tag!=='canvas'||el.inert)return;
  const box=el.getBoundingClientRect();
  if(!shown(el)&&getComputedStyle(el).display!=='contents')return;
  const type=(el.getAttribute('type')||'').toLowerCase();
  if(tag==='input'&&(type==='hidden'||type==='file'))return;
  if(tag==='iframe'){if(box.width>40&&box.height>30)lines.push('- frame '+JSON.stringify(sq(el.title||el.name||(el.src||'').split('?')[0],110))+' at x='+Math.round(box.x)+' y='+Math.round(box.y)+' '+Math.round(box.width)+'x'+Math.round(box.height)+' (use the computer tool inside it)');return;}
  if(tag==='canvas'){add('canvas',sq(el.getAttribute('aria-label'),120),el,' at x='+Math.round(box.x)+' y='+Math.round(box.y)+' '+Math.round(box.width)+'x'+Math.round(box.height));return;}
  const role=(el.getAttribute('role')||'').toLowerCase();
  const editable=tag==='textarea'||tag==='input'||el.isContentEditable&&!el.parentElement?.isContentEditable;
  const labelled=(el.getAttribute('aria-labelledby')||'').split(/\\s+/).filter(Boolean).map(x=>(el.getRootNode().getElementById?.(x)||document.getElementById(x))?.innerText||'').join(' ');
  const labels=(el.labels?Array.from(el.labels):[]).map(x=>x.innerText).join(' ');
  const label=el.getAttribute('aria-label')||labelled||labels;
  const state=(el.disabled||el.getAttribute('aria-disabled')==='true'?' [disabled]':'')+(el.checked||el.getAttribute('aria-checked')==='true'?' [checked]':'')+(el.getAttribute('aria-selected')==='true'?' [selected]':'')+(el.getAttribute('aria-expanded')==='true'?' [expanded]':'')+(document.activeElement===el?' [focused]':'');
  if(editable&&!['submit','button','checkbox','radio','image','reset'].includes(type)){
    if(['range','date','time','month','week','datetime-local','color'].includes(type)){add(type==='range'?'slider':type,sq(label||el.name||el.title,200),el,' value='+JSON.stringify(el.value)+(type==='range'?' min='+(el.min||0)+' max='+(el.max||100)+' step='+(el.step||1)+' (type a number to set it)':'')+state);return;}
    const v=type==='password'?(el.value?'(filled)':''):sq(el.value??el.innerText,160);
    add(role||'textbox',sq(label||el.placeholder||el.name||el.title,200),el,(v?' value='+JSON.stringify(v):'')+state);return;
  }
  if(tag==='select'){add('combobox',sq(label||el.name,200),el,' value='+JSON.stringify(sq(el.selectedOptions[0]?.label,80))+' options='+JSON.stringify(Array.from(el.options).slice(0,40).map(o=>sq(o.label,40)))+state);return;}
  if(tag==='label'&&el.control){if(el.contains(el.control))visit(el.control,ptr);return;}
  const pointer=getComputedStyle(el).cursor==='pointer';
  const act=el.getAttribute('draggable')==='true'&&tag!=='a'&&tag!=='img'||tag==='a'&&el.hasAttribute('href')||tag==='button'||tag==='summary'||tag==='input'||ROLES.has(role)||pointer&&!ptr&&box.width>4&&box.height>4&&(inline(el)||el.onclick||el.hasAttribute('tabindex'));
  if(act){
    const name=sq(label||el.value&&tag==='input'&&el.value||tx(el).trim()||el.querySelector('img[alt]')?.alt||el.title||el.textContent,320);
    let href='';if(tag==='a'){try{const u=new URL(el.href);href=' -> '+(u.origin===location.origin?u.pathname+u.search:u.href).slice(0,110);}catch{}}
    add(role||(tag==='a'?'link':tag==='input'?(type==='checkbox'||type==='radio'?type:'button'):tag==='button'||tag==='summary'?'button':el.getAttribute('draggable')==='true'?'draggable':'clickable'),name,el,href+state);
    if(tag==='a'||tag==='button'||tag==='input'||tag==='summary')return;
    for(const c of el.shadowRoot?.children||[])visit(c,true);
    if(!inline(el))for(const c of el.children)visit(c,true);
    return;
  }
  const h=tag.match(/^h([1-6])$/);
  if(h||role==='heading'){const t=sq(tx(el),320);if(t)lines.push('- heading '+JSON.stringify(t)+(h?' [level='+h[1]+']':''));if(el.querySelector('a[href],button'))for(const c of el.children)visit(c,ptr);return;}
  if(tag==='img'){const t=sq(el.alt,200);if(t&&box.width>24)lines.push('- image '+JSON.stringify(t));return;}
  if(tag==='tr'&&!el.querySelector('a[href],button,input,select,textarea')){const t=Array.from(el.cells).map(c=>sq(tx(c),160)).join(' | ');if(t.replace(/[ |]/g,''))lines.push('- row '+JSON.stringify(t));return;}
  if(!el.shadowRoot&&inline(el)){const t=sq(tx(el),700);if(t)lines.push('- text '+JSON.stringify(t));return;}
  const own=sq(Array.from(el.childNodes).filter(x=>x.nodeType===3).map(x=>x.data).join(' '),400);
  if(own)lines.push('- text '+JSON.stringify(own));
  for(const c of el.shadowRoot?.children||[])visit(c,ptr||pointer);
  for(const c of el.children)visit(c,ptr||pointer);
}
const modal=Array.from(document.querySelectorAll('dialog[open],[aria-modal=true]')).filter(shown).at(-1);
if(modal){lines.push('- dialog open on top:');visit(modal,false);done=modal;lines.push('- behind the dialog:');}
if(document.body)visit(document.body,false);
return {lines,elements,url:location.href,title:document.title,width:innerWidth,height:innerHeight,more:lines.length>=MAX};`;

const RING=`
const [x,y]=arguments, d=document.createElement('div'), s=d.style;
d.setAttribute('aria-hidden','true');
s.cssText='all:initial';
for(const [k,v] of Object.entries({position:'fixed',left:(x-17)+'px',top:(y-17)+'px',width:'28px',height:'28px',border:'3px solid #ff5a1f',borderRadius:'50%',background:'rgba(255,90,31,.22)',boxShadow:'0 0 0 1.5px rgba(255,255,255,.9)',pointerEvents:'none',zIndex:'2147483647',boxSizing:'content-box',margin:'0'}))s[k]=v;
document.documentElement.appendChild(d);
d.animate([{transform:'scale(.5)',opacity:1},{transform:'scale(1)',opacity:1,offset:.35},{transform:'scale(1.35)',opacity:0}],{duration:850,easing:'ease-out'});
setTimeout(()=>d.remove(),830);`;
// LinkedIn keeps the account's recent conversations in a corner of every page. The bot never needs them, and neither
// does anyone watching. A page that was still showing them counts as private until the next look.
export const HIDE_INBOX=`
let hid=false;
if(/(^|\\.)linkedin\\.com$/.test(location.hostname)&&document.adoptedStyleSheets){
  // The corner sits in the page on some pages and inside a component (#interop-outlet) on others.
  const roots=[document,document.querySelector('#interop-outlet')?.shadowRoot].filter(Boolean), box='#msg-overlay,.msg-overlay-container,aside[class*="msg-overlay"],[class*="msg-overlay-list-bubble"],[class*="msg-overlay-conversation-bubble"]';
  for(const r of roots)if(!r.__noInbox){
    const css=new CSSStyleSheet();css.replaceSync(box+'{display:none!important}');
    r.adoptedStyleSheets=[...r.adoptedStyleSheets,css];r.__noInbox=true;
    hid=hid||!!r.querySelector(box);
  }
  // "Confirm your email" names the account's address.
  for(const a of document.querySelectorAll('a'))if(/request a new confirmation|confirm your email/i.test(a.innerText||'')&&!a.__off){let e=a;while(e.parentElement&&e.parentElement.getBoundingClientRect().height<90)e=e.parentElement;e.style.setProperty('display','none','important');a.__off=true;hid=true;}
}
`;

// The page as reading text: headings, paragraphs, list items and link addresses in order, no menus or side columns.
export const READ=`${TEXT}
const out=[], MAX=60000;let size=0;
const sq=(s)=>String(s||'').replace(/\\u200b/g,'').replace(/[^\\S\\n]+/g,' ').replace(/ ?\\n[\\n ]*/g,'\\n').trim();
const SKIP=new Set(['script','style','noscript','template','svg','nav','aside','iframe','button','select','textarea','input','video','audio','canvas','dialog']);
const shown=(el)=>el.checkVisibility?el.checkVisibility({visibilityProperty:true,contentVisibilityAuto:false}):el.getClientRects().length>0;
const put=(t)=>{t=sq(t);if(!t||size>MAX||t===out.at(-1)||out.length&&out.at(-1).endsWith(t)&&t.length>12)return;out.push(t);size+=t.length;};
const flat=(el)=>{for(const c of el.children){if(c.shadowRoot)return false;const d=getComputedStyle(c).display;if(d!=='inline'&&d!=='inline-block'&&d!=='contents'&&d!=='none'||!flat(c))return false;}return true;};
function walk(el){
  const tag=el.tagName.toLowerCase();
  if(SKIP.has(tag)||el.getAttribute('aria-hidden')==='true'||['navigation','complementary','banner','contentinfo','dialog'].includes(el.getAttribute('role'))||(tag==='header'||tag==='footer')&&!el.closest('main,article,section'))return;
  if(!shown(el)&&getComputedStyle(el).display!=='contents')return;
  const h=tag.match(/^h([1-6])$/);
  if(h){put('#'.repeat(Number(h[1]))+' '+sq(tx(el)).replace(/\\n/g,' '));return;}
  if(tag==='img'){const a=sq(el.alt);if(a.length>25)put('[image: '+a.slice(0,300)+']');return;}
  if(tag==='tr'){put(Array.from(el.cells).map(c=>sq(tx(c))).join(' | '));return;}
  if(!el.shadowRoot&&flat(el)){const t=sq(tx(el));if(t){const a=tag==='a'?el:el.children.length===1&&el.firstElementChild.tagName==='A'?el.firstElementChild:null;let u='';if(a?.href&&t.length>3){try{const x=new URL(a.href);u=x.href===location.href||/^#/.test(a.getAttribute('href'))?'':' <'+(x.origin+x.pathname+(x.origin===location.origin?'':x.search)).slice(0,160)+'>';}catch{}}put((tag==='li'?'- ':'')+t+u);}return;}
  for(const n of el.childNodes){if(n.nodeType===3)put(n.data);else if(n.nodeType===1)walk(n);}
  if(el.shadowRoot)for(const c of el.shadowRoot.children)walk(c);
}
const root=document.querySelector('main,[role=main]')||document.body;
if(root)walk(root);
if(size<400&&root!==document.body){out.length=0;size=0;walk(document.body);}
return {text:out.join('\\n'),url:location.href,title:document.title};`;
export const SCROLL=`
const s=[document.scrollingElement,...document.querySelectorAll('main,[role=main],body>div,body>div>div,body>div>div>div')].filter(e=>e&&e.scrollHeight>e.clientHeight+120&&(e===document.scrollingElement||/auto|scroll/.test(getComputedStyle(e).overflowY))).sort((a,b)=>b.scrollHeight-a.scrollHeight)[0];
if(!s)return [0,0,0];
if(arguments[0]==='top')s.scrollTo({top:0});else s.scrollBy({top:Math.round((s.clientHeight||innerHeight)*0.8),behavior:'smooth'});
return [Math.round(s.scrollTop),s.scrollHeight,s.clientHeight];`;
const DROP=`
const [x1,y1,x2,y2]=arguments, src=document.elementFromPoint(x1,y1)?.closest('[draggable=true]'), dst=document.elementFromPoint(x2,y2);
if(!src||!dst||src===dst)return 'none';
// WebKit empties a scripted DataTransfer between events, so the page gets one that keeps what it stores.
const kept={}, key=(t)=>({text:'text/plain',url:'text/uri-list'})[String(t).toLowerCase()]||String(t).toLowerCase();
const carry={dropEffect:'move',effectAllowed:'all',files:[],items:[],get types(){return Object.keys(kept);},setData(t,v){kept[key(t)]=String(v);},getData(t){return kept[key(t)]||'';},clearData(t){if(t)delete kept[key(t)];else for(const k in kept)delete kept[k];},setDragImage(){}};
const fire=(el,type,x,y)=>{const ev=new DragEvent(type,{bubbles:true,cancelable:true,composed:true,clientX:x,clientY:y});Object.defineProperty(ev,'dataTransfer',{value:carry});el.dispatchEvent(ev);};
fire(src,'dragstart',x1,y1);fire(dst,'dragenter',x2,y2);fire(dst,'dragover',x2,y2);fire(dst,'drop',x2,y2);fire(src,'dragend',x2,y2);
return 'sent';`;

async function openFresh(config) {
  if (!config.previewVmSsh) throw Error('The browser VM is not set up on this Mac (deploy/mac/vm.sh).');
  const vm=vmOf(config);
  let eng=await getEngine(config);
  let id, connected=false, active, window, tail=Promise.resolve(), stuck=false, over=false;
  const lost=()=>{connected=false;};
  eng.ended.once('end',lost);
  async function req(path, method='GET', data, timeout=14000) {
    const r=await fetch(`${eng.api}${path}`,{method,headers:{'content-type':'application/json'},...(data===undefined?{}:{body:JSON.stringify(data)}),signal:AbortSignal.timeout(timeout)});
    const j=(await r.json()).value;
    if(!r.ok||j?.error){if(j?.error==='invalid session id')connected=false;throw Object.assign(Error(clean(j?.message||'Safari command failed.').slice(0,300)),{kind:j?.error});}
    return j;
  }
  async function session(path,method,data,timeout) {
    try { return await req(`/session/${id}${path}`,method,data,timeout); }
    catch(e) {
      if(e?.name!=='TimeoutError')throw e;
      // A native sheet (a site's HTTP sign-in box) freezes every command and automation can't press its buttons. Dec 12:
      // the eight-page job died on one. If even the title doesn't come back, drop this window so the run reopens.
      const frozen=await req(`/session/${id}/title`,'GET',undefined,5000).then(()=>false,(x)=>x?.name==='TimeoutError');
      if(!frozen)throw Object.assign(Error('Safari took too long on that step.'),{kind:'timeout'});
      console.warn(`[browser] no answer on ${method} ${path.replace(/element\/[^/]+/,'element/…')}, reopening`);
      connected=false;stuck=true;
      throw Error(FROZEN);
    }
  }
  function ordered(fn) { const run=tail.then(fn); tail=run.catch(()=>{}); return run; }
  const context=new EventEmitter();
  context.isPreview=true;
  context.signedIn=[];
  const lease=context.lease={taken:false};
  const feeds=new Set();
  const pages=new Map();
  async function activate(handle) {
    if (!handle||!pages.has(handle)) throw Error('That Preview tab is no longer open.');
    if (active!==handle) { await session('/window','POST',{handle}); active=handle; }
  }
  const createPage=(handle)=>{
    let info={url:'about:blank',title:'',width:config.width,height:config.height};
    let refs=[], pointer=[0,0], held=false, from=null;
    const modifiers=new Set();
    const command=(endpoint,method,data,timeout)=>ordered(async()=>{await activate(handle);return session(endpoint,method,data,timeout);});
    const js=(script,args=[])=>command('/execute/sync','POST',{script,args});
    const update=async()=>{const p=await js('return {url: location.href, title: document.title, width: innerWidth, height: innerHeight};');if(p)info=p;};
    const keys=(actions)=>command('/actions','POST',{actions:[{type:'key',id:'keyboard',actions}]});
    const sendChars=(str)=>keys(Array.from(String(str).slice(0,2000)).flatMap(value=>[{type:'keyDown',value},{type:'keyUp',value}]));
    const press=async(chord)=>{const values=String(chord).split('+').map(k);if(values.some(x=>!x)||!values.length)throw Error('Unsupported Preview key.');await keys([...values.map(value=>({type:'keyDown',value})),...values.reverse().map(value=>({type:'keyUp',value}))]);};
    const moves=(actions)=>command('/actions','POST',{actions:[{type:'pointer',id:'mouse',parameters:{pointerType:'mouse'},actions}]});
    const at=(x,y)=>({type:'pointerMove',duration:40,origin:'viewport',x:point(x,info.width),y:point(y,info.height)});
    // A ring where it clicks, so people watching can follow. Drawn over the page, never in its way, gone in under a second.
    const ring=(x,y)=>js(RING,[Math.round(x),Math.round(y)]).catch(()=>{});
    const mouse={
      move:async(x,y)=>{pointer=[x,y]; await moves([at(x,y)]);},
      click:async(x,y,o={})=>{pointer=[x,y];const b=button(o.button);await ring(x,y);const seq=[at(x,y)];for(let i=0;i<Math.min(o.clickCount||1,3);i++)seq.push({type:'pointerDown',button:b},{type:'pointerUp',button:b});await moves(seq);await update().catch(()=>{});},
      // A native drag starts under automation but never drops, and can hang the window. For draggable="true" items the press
      // is held back and the page gets the whole drag as events on release.
      down:async()=>{
        from=await js('return !!document.elementFromPoint(arguments[0],arguments[1])?.closest("[draggable=true]");',pointer).catch(()=>false)?[...pointer]:null;
        if(from)return;
        await moves([{type:'pointerDown',button:0}]);held=true;
      },
      up:async()=>{
        if(from){
          const a=from;from=null;
          if(Math.hypot(pointer[0]-a[0],pointer[1]-a[1])<6)return mouse.click(...a);
          await js(DROP,[...a,...pointer]);await delay(250);return;
        }
        if(held)await moves([{type:'pointerUp',button:0}]);
        held=false;
      },
      wheel:async(x,y)=>{const [px,py]=pointer;const a={type:'scroll',x:point(px,info.width),y:point(py,info.height),deltaX:Math.round(x),deltaY:Math.round(y),duration:100,origin:'viewport'};try{await command('/actions','POST',{actions:[{type:'wheel',id:'wheel',actions:[a]}]});}catch(e){if(!/unsupported|wheel/i.test(e.message))throw e;await js('window.scrollBy(arguments[0],arguments[1]);',[x,y]);}},
    };
    const keyboard={type:sendChars,insertText:sendChars,press,down:async(s)=>{const value=k(s);if(!value)throw Error('Unsupported Preview key.');await keys([{type:'keyDown',value}]);modifiers.add(s);},up:async(s)=>{const value=k(s);if(modifiers.delete(s)&&value)await keys([{type:'keyUp',value}]);}};
    const locator=(sel)=>{
      const n=Number(String(sel).match(/^aria-ref=e(\d+)$/)?.[1]);
      const el=refs[n-1];
      if(!el?.[ELEMENT]) throw Error('This element ref is not on the current Preview page.');
      const ref=`/element/${encodeURIComponent(el[ELEMENT])}`;
      const enter=(text)=>command(`${ref}/value`,'POST',{text:String(text)});
      const focus=()=>js('arguments[0].scrollIntoView({block:"center"});arguments[0].focus();',[el]);
      const click=()=>command(`${ref}/click`,'POST',{});
      return {
        click:async(opts)=>{if(opts?.button&&opts.button!=='left'){const a=await js('const r=arguments[0].getBoundingClientRect();return [r.x+r.width/2,r.y+r.height/2];',[el]);return mouse.click(...a,opts);}
          await js('const e=arguments[0],q=e.getBoundingClientRect();if(q.top<0||q.bottom>innerHeight)e.scrollIntoView({block:"center"});const r=e.getBoundingClientRect();return [r.x+r.width/2,r.y+r.height/2];',[el]).then((a)=>ring(...a),()=>{});
          try{await click();}catch(e){
            if(/stale|no such element/i.test(e.kind||e.message))throw Error('That element is gone: the page changed. Use a ref from the newest tree.');
            const a=await js('arguments[0].scrollIntoView({block:"center"});const r=arguments[0].getBoundingClientRect();return [r.x+r.width/2,r.y+r.height/2];',[el]);
            await mouse.click(...a);
          }
          await update().catch(()=>{});},
        dblclick:async()=>{await js('arguments[0].scrollIntoView({block:"center"});',[el]);const a=await js('const r=arguments[0].getBoundingClientRect();return [r.x+r.width/2,r.y+r.height/2];',[el]);await mouse.click(...a,{clickCount:2});},
        fill:async(value)=>{
          await focus();
          // Sliders, dates and colors take a value, not keystrokes.
          if(await js(`const e=arguments[0];if(e.tagName!=='INPUT'||!['range','date','time','month','week','datetime-local','color'].includes(e.type))return false;
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e,arguments[1]);
            e.dispatchEvent(new Event('input',{bubbles:true}));e.dispatchEvent(new Event('change',{bubbles:true}));return true;`,[el,String(value??'')]))return;
          try{await command(`${ref}/clear`,'POST',{});}catch{await click();await press('Meta+a');await press('Backspace');}
          if(value)await enter(value).catch(async()=>{await focus();await sendChars(value);});
        },
        press:async(key)=>{await focus();await press(key);},pressSequentially:enter,
        setChecked:async(value)=>{if(Boolean(await command(`${ref}/selected`))!==value)await click();},
        // The native setter plus both events: React-style menus ignore a change they didn't see happen.
        selectOption:(values)=>js(`
          const e=arguments[0], want=arguments[1].map(x=>x.trim().toLowerCase());
          const hit=Array.from(e.options).filter(o=>want.includes(o.value.toLowerCase())||want.includes(o.label.trim().toLowerCase()));
          if(!hit.length)throw new Error('No such option. Options: '+Array.from(e.options).slice(0,30).map(o=>o.label.trim()).join(', '));
          e.focus();
          if(e.multiple)for(const o of e.options)o.selected=hit.includes(o);
          else Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set.call(e,hit[0].value);
          e.dispatchEvent(new Event('input',{bubbles:true}));e.dispatchEvent(new Event('change',{bubbles:true}));
          return hit.slice(0,e.multiple?99:1).map(o=>o.label.trim());`,[el,values]),
        scrollIntoViewIfNeeded:()=>js('arguments[0].scrollIntoView({block:"center"});',[el]),
        center:()=>js('const q=arguments[0].getBoundingClientRect();if(q.top<0||q.bottom>innerHeight)arguments[0].scrollIntoView({block:"nearest"});const r=arguments[0].getBoundingClientRect();return [r.x+r.width/2,r.y+r.height/2];',[el]),
        hover:async()=>{const a=await js('arguments[0].scrollIntoView({block:"center"});const r=arguments[0].getBoundingClientRect();return [r.x+r.width/2,r.y+r.height/2];',[el]);await mouse.move(...a);},
        evaluate:(_fn,dbl)=>js('const e=arguments[0];if(!e.hidden&&!e.disabled&&e.getClientRects().length){e.scrollIntoView({block:"center"});e.focus();e.click();if(arguments[1]){e.click();e.dispatchEvent(new MouseEvent("dblclick",{bubbles:true}));}}',[el,!!dbl]),
      };
    };
    return {handle,mouse,keyboard,locator,isClosed:()=>!connected||!pages.has(handle),url:()=>info.url,viewportSize:()=>({width:info.width,height:info.height}),
      // Top to bottom like a person reading, which also makes the page load what it holds back, then all of its text.
      readAll:async({screens=14}={})=>{
        await js(HIDE_INBOX).catch(()=>{});
        let last=-1;
        for(let i=0;i<screens;i++){
          const [top,full,seen]=await js(SCROLL,['down']);
          if(!full)break;
          await delay(420);
          if(top+seen>=full-30&&top===last)break;
          last=top;
        }
        await delay(250);
        await js(HIDE_INBOX).catch(()=>{});
        const r=await js(READ);
        await js(SCROLL,['top']).catch(()=>{});
        await update();
        return r;
      },
      title:async()=>{await update();return info.title;},
      mayShare:async()=>{
        const data=await js(`${HIDE_INBOX}return {url:location.href,hid,sensitive:Array.from(document.querySelectorAll('input[type=password],input[autocomplete="one-time-code"],input[autocomplete^="cc-"]')).some(e=>e.getClientRects().length&&getComputedStyle(e).visibility==='visible')};`);
        if(!data?.url||data.sensitive||data.hid||inPrivateArea(data.url,context.signedIn))return false;
        try { const {host}=publicTarget(data.url); await publicDestination(host); return addressMayShow(data.url); } catch { return false; }
      },
      goto:async(raw)=>{
        const url=await goPublic(raw);
        try{await command('/url','POST',{url},25000);}catch(e){if(!/timeout/i.test(e.kind||''))throw e;} // slow ads: what loaded is usable
        await update();return null;
      },
      // A page that ended up somewhere private (127.0.0.1 skips the proxy) is never read or shown.
      leavePrivate:async()=>{
        await update();
        if(!/^(?:https?|file|ftp):/i.test(info.url))return false;
        try{publicTarget(info.url);return false;}catch{}
        await command('/url','POST',{url:'about:blank'},8000);await update();return true;
      },
      // What a click at this point would press, for the rule on acting as the bot's account.
      labelAt:(x,y)=>js('const e=document.elementFromPoint(arguments[0],arguments[1])?.closest("a,button,[role=button],[role=menuitem],input,summary");return e?(e.getAttribute("aria-label")||e.value||e.innerText||e.title||"").replace(/\\s+/g," ").trim().slice(0,160):"";',[Math.round(x),Math.round(y)]).catch(()=>''),
      // LinkedIn's keep-me-signed-in page signs the account back in after a few seconds, if nobody leaves it.
      signsBackIn:async(gone,ms=12000)=>{
        const says=await js('return document.body?document.body.innerText.slice(0,600):"";').catch(()=>'');
        if(!/signing you in|you.ll be signed in/i.test(says))return false;
        for(const end=Date.now()+ms;Date.now()<end;){await delay(600);await update().catch(()=>{});if(gone(info.url)){await delay(700);await update();return true;}}
        return false;
      },
      goBack:async()=>{await command('/back','POST',{},20000);await update();},
      waitForLoadState:()=>update(),waitForTimeout:(ms)=>delay(ms),
      bringToFront:()=>ordered(()=>activate(handle)),
      close:()=>ordered(async()=>{await activate(handle);await session('/window','DELETE');pages.delete(handle);active=null;}),
      ariaSnapshot:async()=>{
        // Preview hands the page back just before it renders: an empty read gets a few more tries.
        await js(HIDE_INBOX).catch(()=>{});
        let o=await js(TREE);
        for(let i=0;i<7&&!o.lines?.length&&/^https?:/.test(o.url||'');i++){await delay(350);o=await js(TREE);}
        refs=o.elements||[];info={...info,url:o.url,title:o.title,width:o.width,height:o.height};return (o.lines||[]).join('\n')+(o.more?'\n(long page: scroll or open a section to see more)':'');},
      screenshot:async({type='png',quality=72,cssCrop,scaled=false}={})=>{
        const png=Buffer.from(await command('/screenshot','GET',undefined,11000),'base64');
        if (type==='png') { imageSize(png);return png; }
        const d=imageSize(png);
        const crop=cssCrop?cssCrop.map((x,i)=>Math.round(x*(i%2===0?d.width/info.width:d.height/info.height))):[];
        const scale=Math.min(1,1280/info.width,800/info.height);
        const w=scaled&&!cssCrop?Math.max(8,Math.round(info.width*scale)):Math.min(1600,d.width);
        const h=scaled&&!cssCrop?Math.max(8,Math.round(info.height*scale)):Math.min(1400,d.height);
        return native(config.previewWindowTool,['jpeg',String(w),String(h),String(quality/100),...crop.map(String)],png);
      },
    };
  };
  context.pages=()=>[...pages.values()];
  context.syncPages=(focused)=>ordered(async()=>{
    const hs=await session('/window/handles');
    for(const h of pages.keys())if(!hs.includes(h))pages.delete(h);
    for(const h of hs)if(!pages.has(h)){const p=createPage(h);pages.set(h,p);if(h!==focused)context.emit('page',p);}
    if(!pages.has(active))active=null;
  });
  context.newPage=()=>ordered(async()=>{const r=await session('/window/new','POST',{type:'tab'});const p=createPage(r.handle);pages.set(r.handle,p);await activate(r.handle);context.emit('page',p);return p;});
  context.captureWindow=async({tries=2,ms}={})=>{
    if(!connected||pages.size<1)return null;
    // The window can be missed at launch or replaced later: look again before settling for the page alone. The VM runs one
    // job at a time, so its only Preview window is this one.
    let why='';
    for(let i=0;i<tries;i++){
      if(window)try{const frame=await guest(vm,[vm.windowTool,'capture',String(window.id),String(window.pid)],ms);imageSize(frame);return frame;}catch(e){why=e.message;}
      if(i)await delay(300);
      const found=await windowList(vm);
      window=found.length===1?found[0]:null;
      if(!window)why+=` ${found.length} windows`;
    }
    console.warn(`[browser] whole-window capture failed: ${why.trim().slice(0,200)}`);
    return null;
  };
  // The window as it changes, a JPEG at a time. Picks itself up again if the window or the channel goes.
  context.streamWindow=(onFrame,{fps=4,side=1280,quality=0.6}={})=>{
    let child=null, done=false, tries=0;
    const stop=()=>{done=true;feeds.delete(stop);child?.kill();};
    const go=async()=>{
      if(done||!connected)return stop();
      if(!window||tries){const found=await windowList(vm);window=found.length===1?found[0]:window;}
      if(done)return;
      if(!window){if(++tries>8)return stop();setTimeout(go,700);return;}
      child=spawn('/usr/bin/ssh',[...sshArgs(vm),[vm.windowTool,'stream',window.id,window.pid,fps,side,quality].map(quote).join(' ')],{stdio:['pipe','pipe','ignore']});
      let buf=Buffer.alloc(0);
      child.stdin.on('error',()=>{});child.once('error',()=>{});
      child.stdout.on('data',(d)=>{
        buf=buf.length?Buffer.concat([buf,d]):d;
        while(buf.length>=4){
          const n=buf.readUInt32BE(0);
          if(n<100||n>6e6){child.kill();return;}
          if(buf.length<4+n)break;
          const frame=Buffer.from(buf.subarray(4,4+n));buf=buf.subarray(4+n);
          tries=0;
          if(!done)onFrame(frame,Date.now());
        }
      });
      child.once('close',()=>{if(done)return;if(++tries>8)return stop();setTimeout(go,Math.min(4000,300*tries));});
    };
    feeds.add(stop);go().catch(()=>stop());
    return stop;
  };
  const browser={isConnected:()=>connected&&!eng.failed,close:async()=>{
    if(over)return;
    over=true;
    if(connected&&id&&!stuck)await keepSignin().catch(()=>{});
    connected=false;eng.ended.off('end',lost);
    for(const stop of [...feeds])stop();
    // A session that won't end cleanly takes the whole Safari with it, so the next one starts from a good state.
    const ended=!stuck&&(!id||eng.failed||await req(`/session/${id}`,'DELETE',undefined,4000).then(()=>true,()=>false));
    if((!ended||!alwaysOn(config))&&engine===eng)await dropEngine();
    vmIdle(config);
    if(lease.taken){lease.taken=false;inUse=Math.max(0,inUse-1);if(!closing)setTimeout(()=>warmPreview(config),50);}
  }};
  // Sign-ins the owner saved for the bot's own accounts go back in as the session opens, so a link that leads to one of
  // those sites is signed in too. Private storage per session: nothing a run does on a site reaches the next one.
  async function restoreSignins() {
    for(const site of await savedSites(config.previewSignins)){
      const saved=await loadSignin(config.previewSignins,site);
      if(!saved)continue;
      await session('/url','POST',{url:`https://${saved.host}/robots.txt`},20000).catch(()=>{});
      let n=0;
      // Opening the site just gave it a new, signed-out cookie of the same name: clear those first. A cookie for the exact
      // host goes in without a domain, or Safari keeps it next to the site's own and sends both.
      await session('/cookie','DELETE').catch(()=>{});
      for(const {domain,...rest} of saved.cookies)await session('/cookie','POST',{cookie:domain===saved.host?rest:{...rest,domain}}).then(()=>n++,()=>{});
      if(n)context.signedIn.push(saved.site);
    }
  }
  async function keepSignin() {
    const url=await session('/url','GET',undefined,3000);
    if(/^https:/.test(url)&&context.signedIn.includes(siteRoot(new URL(url).hostname)))await refreshSignin(config.previewSignins,url,await session('/cookie','GET',undefined,3000));
  }
  context.cookies=()=>ordered(()=>session('/cookie'));
  try {
    const start=()=>req('/session','POST',{capabilities:{alwaysMatch:{pageLoadStrategy:'eager',unhandledPromptBehavior:'dismiss',timeouts:{pageLoad:21000,script:8000,implicit:0}}}},60000);
    let s;
    // A copy left by a crash holds the only automation slot, and right after a cold boot Preview can miss its launch
    // window: start Safari over and try once more.
    try{s=await start();}catch(e){
      if(!/already paired|timed? ?out|aborted|could not create|fetch failed/i.test(e.message)&&e.name!=='TimeoutError')throw e;
      eng.ended.off('end',lost);
      if(engine===eng)await dropEngine();
      eng=await getEngine(config);
      eng.ended.once('end',lost);
      s=await start();
    }
    eng.sessions++;
    id=s.sessionId;
    if(!/technology preview/i.test(s.capabilities?.browserName||''))throw Error('The automation session did not open Safari Technology Preview.');
    connected=Boolean(id);
    if(!connected)throw Error('Preview did not create a session.');
    // The first page after a cold boot can take a few seconds, so ask more than once before giving up.
    let filtered=false;
    for(let i=0;i<5&&!filtered;i++){
      const nonce=randomUUID();
      await session('/url','POST',{url:`http://${CHECK_HOST}/${nonce}`},20000).catch(()=>{});
      for(let j=0;j<4&&!filtered;j++){filtered=await session('/title').catch(()=>'')===`filtered-${nonce}`;if(!filtered)await delay(400);}
    }
    if(!filtered)throw Error('Preview is not using the network filter, so I left it closed.');
    await restoreSignins();
    if(context.signedIn.length)await session('/url','POST',{url:'about:blank'},8000).catch(()=>{});
    active=await session('/window');
    const page=createPage(active);pages.set(active,page);
    await session('/window/rect','POST',{width:config.width,height:config.height},4500).catch(()=>{});
    const marker=`Elon Preview ${randomUUID()}`;
    await session('/execute/sync','POST',{script:'document.title=arguments[0];return document.title;',args:[marker]}).catch(()=>{});
    for(let i=0;i<7&&!window;i++){
      const a=(await windowList(vm,marker));
      if(a.length===1){window=a[0];break;}
      await delay(100);
    }
    if(!window){const candidates=(await windowList(vm));if(candidates.length===1&&pages.size===1)window=candidates[0];}
    await session('/execute/sync','POST',{script:'if(document.title===arguments[0])document.title="Elon browser";',args:[marker]}).catch(()=>{});
    return {browser,context,page};
  }catch(e){await browser.close();throw e;}
}

import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, readdir, stat } from 'node:fs/promises';
import { imageSize, openPreviewBrowser, previewRequesterAllowed } from '../src/browser-preview.js';
import { CHECK_HOST, openPublicProxy } from '../src/browser-local-network.js';
import { LOGIN_WALL, SETUP_PAGE, actsAsAccount, hasSignin, inPrivateArea, loadSignin, markSignedOut, refreshSignin, saveSignin, signinList, siteRoot } from '../src/browser-signins.js';
import { captionSvg, timeline } from '../src/browser-replay.js';
import { startLive } from '../src/browser-live.js';
import { _test as browserTest } from '../src/browser.js';
import { onTopic, parseDuck } from '../src/tools.js';
import { makeToken, readToken } from '../src/live-link.js';
import { isBrowserAsk } from '../src/router.js';
import { pointsToPixels } from '../src/browser-local-driver.js';
import { addressMayShow, publicAddress, startPreviewShare } from '../src/browser-preview-share.js';

const flush = () => new Promise((resolve) => setImmediate(resolve));
test('anyone with a Discord identity can use Preview, and owner mode still limits it', () => {
  const id='123456789012345678', other='234567890123456789';
  assert.equal(previewRequesterAllowed({localOwnerId:id},other),true);
  assert.equal(previewRequesterAllowed({localOwnerId:id},''),false);
  assert.equal(previewRequesterAllowed({previewAccess:'owner',localOwnerId:id},id),true);
  assert.equal(previewRequesterAllowed({previewAccess:'owner',localOwnerId:id},other),false);
  assert.equal(previewRequesterAllowed({previewAccess:'owner',localOwnerId:''},''),false);
});

test('the filter answers its own check page, refuses private targets, and never opens without the VM', async () => {
  const p=await openPublicProxy();
  const get=(url)=>new Promise((resolve,reject)=>{const u=new URL(p.url);http.get({host:u.hostname,port:u.port,path:url},(r)=>{let s='';r.on('data',(d)=>{s+=d;});r.on('end',()=>resolve([r.statusCode,s]));}).on('error',reject);});
  try {
    assert.match((await get(`http://${CHECK_HOST}/abc-123`))[1],/<title>filtered-abc-123</);
    assert.equal((await get('http://127.0.0.1/'))[0],403);
    assert.equal((await get('http://192.168.1.1/'))[0],403);
    assert.equal((await get('http://169.254.169.254/latest/meta-data/'))[0],403);
  } finally { p.close(); }
  await assert.rejects(openPreviewBrowser({previewVmSsh:''}),/VM is not set up/);
});

test('saved sign-ins stay on their own site, drop expired cookies and are private files', async () => {
  const dir=await mkdtemp(path.join(tmpdir(),'signins-'));
  const now=1_800_000_000_000;
  const site=await saveSignin(dir,'https://www.reddit.com/',[{name:'s',value:'1',domain:'.reddit.com',path:'/',secure:true},{name:'x',value:'2',domain:'.evil.com',path:'/'},{name:'old',value:'3',domain:'.reddit.com',path:'/',expiry:1}],now);
  assert.equal(site,'reddit.com');
  assert.equal((await stat(path.join(dir,'reddit.com.json'))).mode&0o777,0o600);
  assert.deepEqual((await loadSignin(dir,'old.reddit.com',now)).cookies.map((c)=>c.name),['s']);
  assert.equal(await loadSignin(dir,'notreddit.com',now),null);
  assert.equal(await loadSignin(dir,'../reddit.com',now),null);
  assert.equal(siteRoot('www.bbc.co.uk'),'bbc.co.uk');
  assert.equal(await saveSignin(dir,'http://reddit.com/',[{name:'s',value:'1'}],now),'');
});

test('social links and lookups go to the browser; chatter about them does not', () => {
  for (const q of ['can you play  https://www.reddit.com/r/UIUC/s/QpJ8XogCeM','check reddit for what people say about CS 124','look up openai on linkedin','play linkedin word games']) assert.equal(isBrowserAsk(q),true,q);
  for (const q of ['lol reddit moment','write a linkedin post about our hackathon','do you like reddit','who runs our instagram']) assert.equal(isBrowserAsk(q),false,q);
});

test('a backup model that points on a 0-1000 grid still clicks the right pixel', () => {
  const tool={display_width_px:1280,display_height_px:800};
  assert.deepEqual(pointsToPixels('qwen.qwen3-vl-235b-a22b-instruct',{action:'left_click',coordinate:[500,250]},tool).coordinate,[640,200]);
  assert.deepEqual(pointsToPixels('xai.grok-4.6',{action:'left_click',coordinate:[500,250]},tool).coordinate,[500,250]);
});

test('Preview returns real image dimensions and rejects invalid frames', () => {
  const head=Buffer.alloc(24); head.writeUInt32BE(0x89504e47,0);head.write('IHDR',12);head.writeUInt32BE(1600,16);head.writeUInt32BE(1042,20);
  assert.deepEqual(imageSize(head),{width:1600,height:1042});
  assert.throws(()=>imageSize(Buffer.from('not a frame')));
});

test('Preview live watcher updates one read-only message and removes frames for private steps', async () => {
  const edits=[];const run={state:{status:'running',stepCount:2},shareFrame:async()=>({whole:true,type:'png',buffer:Buffer.from('image')})};
  const watcher=startPreviewShare(run,{edit:async(m)=>{edits.push(m);}},{period:60_000});
  watcher.tick();await flush();
  assert.match(edits[0].content,/live window/);
  assert.equal(edits[0].files[0].name,'elon-preview-live.png');
  watcher.tick();await flush();assert.equal(edits.length,1);
  run.state.status='waiting';run.privateScreen=true;
  await watcher.pause();assert.deepEqual(edits[1].attachments,[]);assert.equal(edits[1].files,undefined);
  await watcher.finish(true,'10s');assert.match(edits.at(-1).content,/finished/);
  assert.equal(edits.filter(e=>e.files).length,1);
});

test('Reddit check leftovers are public, real tokens stay private', () => {
  const check='solution=ab&js_challenge=1&jsc_token=cd&jsc_orig_r=';
  assert.equal(publicAddress('https://www.reddit.com/r/UIUC/comments/1/x/?'+check+'&share_id=9'),'https://www.reddit.com/r/UIUC/comments/1/x/?share_id=9');
  assert.equal(addressMayShow('https://www.reddit.com/r/UIUC/?'+check),true);
  assert.equal(addressMayShow('https://www.reddit.com/r/UIUC/?'+check+'&reset_token=1'),false);
  assert.equal(addressMayShow('https://reddit.com.example.org/?'+check),false);
  assert.equal(addressMayShow('https://example.org/reset?token=1'),false);
  assert.equal(addressMayShow('https://example.org/#access_token=1'),false);
});

test('a signed-in session hands back rotated cookies, a signed-out one never replaces the saved sign-in', async () => {
  const dir=await mkdtemp(path.join(tmpdir(),'signins-')), now=1_800_000_000_000, url='https://www.linkedin.com/feed/';
  const c=(name,value)=>({name,value,domain:'.www.linkedin.com',path:'/',secure:true,httpOnly:true});
  assert.equal(hasSignin(url,[c('bcookie','x')]),false);
  assert.equal(hasSignin(url,[c('li_at','x')]),true);
  await saveSignin(dir,url,[c('li_at','one')],now);
  assert.equal(await refreshSignin(dir,url,[c('bcookie','x')],now),'');
  assert.equal((await loadSignin(dir,'www.linkedin.com',now)).cookies[0].value,'one');
  assert.equal(await refreshSignin(dir,url,[c('li_at','two')],now),'linkedin.com');
  assert.equal((await loadSignin(dir,'www.linkedin.com',now)).cookies[0].value,'two');
  assert.equal(await refreshSignin(dir,'https://www.reddit.com/',[c('x','y')],now),'');
  assert.deepEqual(signinList(dir),[{site:'linkedin.com',name:'LinkedIn',savedAt:now,ok:true}]);
  await markSignedOut(dir,'linkedin.com');
  assert.equal(signinList(dir)[0].ok,false);
  assert.ok(!JSON.stringify(signinList(dir)).includes('two'));
});

test("the bot's own inboxes and settings are off limits, public pages are not", () => {
  const on=['linkedin.com','x.com','reddit.com'];
  for (const u of ['https://www.linkedin.com/messaging/thread/2-abc/','https://www.linkedin.com/notifications/','https://www.linkedin.com/mypreferences/d/categories/account','https://www.linkedin.com/mynetwork/invitation-manager/','https://x.com/messages','https://x.com/i/chat/1','https://chat.reddit.com/','https://www.reddit.com/settings/']) assert.equal(inPrivateArea(u,on),true,u);
  for (const u of ['https://www.linkedin.com/in/someone/','https://www.linkedin.com/company/agentic-ai-uiuc/posts/','https://x.com/elonmusk','https://www.reddit.com/r/UIUC/']) assert.equal(inPrivateArea(u,on),false,u);
  assert.equal(inPrivateArea('https://www.linkedin.com/messaging/',[]),false);
  for (const u of ['https://www.linkedin.com/authwall?trk=gf','https://www.linkedin.com/login/','https://www.linkedin.com/uas/login?x=1']) assert.equal(LOGIN_WALL.test(u),true,u);
  assert.equal(LOGIN_WALL.test('https://www.linkedin.com/in/login-smith/'),false);
});

test('only operators can press things that act as the account', () => {
  for (const l of ['Connect','Invite Jane D. to connect','Follow Agentic AI','Message Jane','Post','Like','Easy Apply to Intern','Send','Sign out']) assert.equal(actsAsAccount(l),true,l);
  for (const l of ['Show all 8 experiences','Search','…see more','Posts','People','Next','Connections','Likes and comments','']) assert.equal(actsAsAccount(l),false,l);
});

test('the replay cuts waits, keeps the last screen and maps real time to video time', () => {
  const start=1_000_000, frames=[0,200,400,30_000,30_200,60_000].map((t,i)=>({at:start+t,file:`${i}.jpg`}));
  const t=timeline(frames,start,start+60_500);
  assert.ok(t.seconds<13&&t.seconds>3,String(t.seconds));
  assert.ok(t.speed>=5,String(t.speed));
  assert.equal(t.shots.at(-1).file,'5.jpg');
  assert.ok(t.marks.every((m,i)=>!i||m[0]>=t.marks[i-1][0]&&m[1]>=t.marks[i-1][1]));
  assert.equal(timeline([],start,start+1),null);
  const long=timeline(Array.from({length:6000},(_,i)=>({at:start+i*200,file:`${i}`})),start,start+1_200_000);
  assert.ok(long.seconds<48&&long.shots.length<1500&&long.marks.length<300);
  assert.ok(!captionSvg({text:'<b>&"x"',elapsed:1,speed:4,done:.5}).includes('<b>'));
});

test('a push link is not a watch link', () => {
  const p=makeToken('s',{sessionId:'12345678-aaaa',kind:'p',ttlSec:60});
  assert.equal(readToken('s',p).kind,'p');
  assert.equal(readToken('s',p.replace('.p.','.w.')),null);
});

test('no frame leaves the Mac unless the page passed the check before and after it', async () => {
  const dir=await mkdtemp(path.join(tmpdir(),'live-'));
  let give=null, allowed=true;
  const run={taskStartedAt:Date.now(),state:{status:'running',goal:'g',steps:[],url:'https://example.com/',title:''},privateScreen:false,
    context:{streamWindow:(f)=>{give=f;return ()=>{give=null;};}},page:{url:()=>'https://example.com/',mayShare:async()=>allowed}};
  const live=await startLive(run,{shareUrl:'http://127.0.0.1:9',shareSecret:'s',shareDir:dir,ffmpeg:''},{check:20});
  const until=async(f)=>{for(let i=0;i<200&&!f();i++)await new Promise((r)=>setTimeout(r,10));assert.ok(f());};
  await until(()=>give);
  give(Buffer.from('public'),Date.now());
  assert.equal(live.last,null);
  await until(()=>live.last);
  assert.equal(live.last.toString(),'public');
  allowed=false;
  give(Buffer.from('password page'),Date.now());
  await until(()=>live.last===null);
  allowed=true;
  await new Promise((r)=>setTimeout(r,120));
  assert.equal(live.last,null); // nothing from around the failed check, only what comes next
  give(Buffer.from('public again'),Date.now());
  await until(()=>live.last);
  assert.equal(live.last.toString(),'public again');
  const kept=(await readdir(path.join(dir,(await readdir(dir))[0]))).length;
  assert.equal(kept,2);
  const {replay}=await live.finish({success:true,summary:'ok'});
  assert.equal(await replay,null);
  assert.deepEqual(await readdir(dir),[]);
});

test('the chat message carries the link, then the replay video', async () => {
  const edits=[], run={state:{status:'running',stepCount:1},shareFrame:async()=>null};
  const w=startPreviewShare(run,{edit:async(m)=>{edits.push(m);}},{period:60_000,link:'https://live.example/w/a'});
  await w.finish(true,'23s');
  assert.equal(edits.at(-1).content,'Finished after 23s. Replay: <https://live.example/w/a>');
  await w.replay(true,'23s',{video:Buffer.from('mp4'),speed:4.6});
  assert.match(edits.at(-1).content,/Replay at 4\.6x: </);
  assert.equal(edits.at(-1).files[0].name,'elon-replay.mp4');
  await w.replay(true,'23s',null);
  assert.equal(edits.at(-1).files,undefined);
});

// A page that moves where the test says, for the rules around the bot's own accounts.
function fakePage(route) {
  let url='about:blank'; const visits=[];
  const page={visits,isClosed:()=>false,url:()=>url,goto:async(u)=>{visits.push(u);url=route(u,visits.length)??u;},goBack:async()=>{url='https://www.linkedin.com/feed/';},title:async()=>'T',waitForLoadState:async()=>{},waitForTimeout:async()=>{},
    leavePrivate:async()=>false,signsBackIn:async(gone)=>{url='https://www.linkedin.com/feed/';return gone(url);},readAll:async()=>({text:`text of ${url}`,url,title:'T'})};
  const run=Object.assign(new browserTest.Run('sid-12345','k'),{preview:true,local:true,canPost:false,page,browser:{isConnected:()=>true},context:{signedIn:['linkedin.com'],cookies:async()=>[]}});
  return {page,run};
}
test('one read call covers several pages and keeps their text as evidence', async () => {
  const {page,run}=fakePage(()=>undefined);
  const out=await browserTest.act(run,'read',{urls:['example.com/a','https://example.com/b']},{});
  assert.deepEqual(page.visits,['https://example.com/a','https://example.com/b']);
  assert.match(out,/=== T \(https:\/\/example.com\/a\)\ntext of https:\/\/example.com\/a/);
  assert.equal(run.evidence.length,2);
  await browserTest.act(run,'read',{urls:['https://example.com/b/']},{});
  assert.equal(page.visits.length,2); // already on it
  await assert.rejects(browserTest.act(run,'read',{urls:['http://192.168.1.1/']},{}));
});
test('LinkedIn signing itself back in goes on to the page that was asked for', async () => {
  const want='https://www.linkedin.com/in/someone/details/education/';
  const {page,run}=fakePage((u,n)=>(n===1?'https://www.linkedin.com/login/?session_redirect=x':undefined));
  const out=await browserTest.act(run,'read',{urls:[want]},{});
  assert.equal(page.url(),want);
  assert.match(out,/text of/);
  assert.deepEqual(run.context.signedIn,['linkedin.com']);
});
test("the account's own setup screens are skipped, never filled in", async () => {
  assert.equal(SETUP_PAGE.test('https://www.linkedin.com/onboarding/start/profile-edit/new/'),true);
  assert.equal(SETUP_PAGE.test('https://www.linkedin.com/in/someone/'),false);
  const setup='https://www.linkedin.com/onboarding/start/profile-location/new/';
  const {page,run}=fakePage((u,n)=>(n===1?setup:undefined));
  await browserTest.act(run,'goto',{url:'https://www.linkedin.com/in/someone/'},{});
  assert.equal(page.url(),setup);
  assert.match(await browserTest.act(run,'click',{ref:'e2'},{}),/owner's to fill in/);
  await browserTest.ownAccount(run,page);
  assert.equal(page.url(),'https://www.linkedin.com/in/someone/');
});
test('search results: ads are skipped, links are unwrapped, and a list about something else is thrown out', () => {
  const html='<div class="result results_links results_links_deep result--ad "><a rel="nofollow" class="result__a" href="https://ad.example/">Ad</a></div><div class="result results_links results_links_deep web-result "><h2><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fq%2Dnext.org%2F&amp;rut=1">Q-<b>NEXT</b></a></h2><a class="result__snippet" href="x">A quantum center led by <b>Argonne</b></a></div>';
  assert.deepEqual(parseDuck(html,5),[{title:'Q- NEXT',url:'https://q-next.org/',snippet:'A quantum center led by Argonne'}]);
  const row=(title,url,snippet='')=>({title,url,snippet});
  assert.equal(onTopic('Q-NEXT Argonne National Laboratory quantum',[row('Q - Wikipedia','https://en.wikipedia.org/wiki/Q','the seventeenth letter'),row('Shop Q','https://shopq.com')]),false);
  assert.equal(onTopic('Q-NEXT Argonne National Laboratory quantum',[row('Q-NEXT','https://q-next.org','Argonne quantum center'),row('Q - Wikipedia','https://en.wikipedia.org/wiki/Q')]),true);
  assert.equal(onTopic('stripe',[row('Stripe','https://stripe.com')]),true);
});

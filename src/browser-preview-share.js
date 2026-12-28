import { createHash } from 'node:crypto';

const noMentions = { parse: [] };
function text(label, n, link, name) { return `${link ? `Watch live: <${link}>\n` : ''}${name}: ${label}${n > 0 ? ` · step ${n}` : ''}.`; }

// Reddit's "are you a browser" check leaves its one-time answer in the address. It signs nobody in, so it is dropped
// from reported links and doesn't count as a private address; any other token still does.
const REDDIT_CHECK = ['solution', 'js_challenge', 'jsc_token', 'jsc_orig_r'];
export function publicAddress(url) {
  try {
    const u = new URL(url);
    if (/(^|\.)reddit\.com$/i.test(u.hostname) && u.searchParams.has('js_challenge')) { for (const k of REDDIT_CHECK) u.searchParams.delete(k); return u.href; }
  } catch { /* not an address: nothing to clean */ }
  return url;
}
export function addressMayShow(url) {
  const u = new URL(publicAddress(url));
  return ![...u.searchParams.keys()].some((key) => /(?:password|credential|secret|token|^code$|otp|session)/i.test(key)) && !/(?:token|password|credential|secret|otp)=/i.test(u.hash);
}

// The message in the chat: the link to the live page when there is one (browser-live.js), and a picture of the window
// that updates while it works. At the end, the replay. No public Mac listener or control URL.
const MAX_ATTACH = 9.5 * 1024 * 1024; // Discord's limit for a bot's file is 10 MB
export function startPreviewShare(run, message, { period = 4500, link = '', name = 'Safari Technology Preview' } = {}) {
  if (!message?.edit) return null;
  let last, work=Promise.resolve(), stopped=false, ticking=false;
  const edit=(opts)=>message.edit({allowedMentions:noMentions,...opts}).catch(()=>{});
  const clear=async(label='preview paused for a private step')=>{last=null;await edit({content:text(label,0,link,name),attachments:[]});};
  const produce=async()=>{
    if(stopped||run.closed||run.state.status!=='running')return;
    const frame=run.privateScreen?null:await run.shareFrame?.().catch(()=>null);
    if(stopped||run.closed||run.state.status!=='running')return;
    if(!frame||run.privateScreen){if(last)await clear('preview hidden on this page');return;}
    const hash=createHash('sha256').update(frame.buffer).digest('hex');
    if(hash===last)return;
    last=hash;
    await edit({content:text(frame.whole?'live window':'live page',run.state.stepCount,link,name),attachments:[],files:[{attachment:frame.buffer,name:`elon-preview-live.${frame.type==='jpeg'?'jpg':'png'}`}]});
  };
  const next=()=>{if(stopped||ticking)return;ticking=true;work=produce().finally(()=>{ticking=false;});};
  const timer=setInterval(next,period);timer.unref?.();
  return {
    tick:next,
    async pause(){await work.catch(()=>{});await clear();},
    async finish(success,how){stopped=true;clearInterval(timer);await work.catch(()=>{});await edit({content:link?`${success?'Finished':'Stopped'} after ${how}. Replay: <${link}>`:`${name}: ${success?'finished':'stopped'} after ${how}.`,attachments:[]});},
    async replay(success,how,r){
      if(!link)return;
      const head=`${success?'Finished':'Stopped'} after ${how}.`;
      if(!r){await edit({content:`${head} Steps and last screen: <${link}>`,attachments:[]});return;}
      const content=`${head} Replay at ${r.speed}x: <${link}>`;
      await edit(r.video.length<=MAX_ATTACH?{content,attachments:[],files:[{attachment:r.video,name:'elon-replay.mp4'}]}:{content,attachments:[]});
    },
  };
}

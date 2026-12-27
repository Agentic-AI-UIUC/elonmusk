import { cfg } from './config.js';

// Router: the first layer. It reads each ask and picks the path, so banter stays fast and hard asks get the heavy
// path. Pure rules, no model call (a classifier call would cost a second or two on every message, banter
// included). Every answer logs its route, so misroutes show up in usage_log and the eval.
//
//   kind       what it is                                      path
//   banter     reactions, jokes, jabs, "are you real"           slim prompt, no memory read, no fact-check
//   lookup     short who/what/when about people, roles, events  full prompt, memory on demand only
//   recall     what was said, decided, built or planned          search first, memory layer on demand
//   research   catch-ups and cross-channel digging              memory layer on demand + more rounds
//   admin      server changes by an operator                    command model, admin tools, claim checks
//   task       reminders, posts, Notion edits, multi-step asks  command model, tools, claim checks
//   web        current events, prices, "latest", links          web tools, sources required
//   code       code, math, explanations of general concepts     high effort, slim prompt
//   image      a picture is attached                            vision model, plus memory if it's about the server
//   general    everything else                                  the standard path
// In MTS and exec places every knowledge answer also gets the fact-check; commands check only what they claim.
//
// tier picks the model for the main loop: 'main' (Claude Opus 4.6) or 'bulk' (Claude Sonnet 4.6). Every kind runs on
// Opus by default; ROUTE_TIERS in the environment overrides that ("banter:bulk").

const KINDS = ['banter', 'lookup', 'recall', 'research', 'admin', 'task', 'web', 'code', 'image', 'general'];

// recall: 'pre' starts the full-history read the moment the ask arrives (it runs while the main model thinks),
// 'tool' leaves it to the main model (deep_recall starts a read when called), false means banter-only.
// effort: low = Opus answers straight away (no extended thinking: banter must feel instant); medium and high turn on
// adaptive thinking, where Opus decides how long to think.
const BASE = {
  banter: { effort: 'low', recall: false, verify: false, slim: true, rounds: 3 },
  lookup: { effort: 'low', recall: 'tool', verify: false, slim: false, rounds: 5 },
  recall: { effort: 'medium', recall: 'tool', verify: false, slim: false, rounds: 6 },
  research: { effort: 'high', recall: 'tool', verify: false, slim: false, rounds: 9 },
  // Commands skip the internal archive (live state comes from tools) and check only what they claim to have done.
  admin: { effort: 'medium', recall: 'tool', verify: false, slim: false, archive: false, rounds: 8 },
  // Multi-step commands (find the row, check it, change it, check again, tell the thread) need room.
  task: { effort: 'medium', recall: 'tool', verify: false, slim: false, archive: false, rounds: 10 },
  web: { effort: 'medium', recall: 'tool', verify: false, slim: true, rounds: 7 },
  code: { effort: 'high', recall: 'tool', verify: false, slim: true, rounds: 4 },
  image: { effort: 'low', recall: 'tool', verify: false, slim: true, rounds: 4 },
  general: { effort: 'medium', recall: 'tool', verify: false, slim: false, rounds: 6 },
};

// Dec 17: Grok is gone. Claude Opus 4.6 (main) writes every answer and runs every command; Claude Sonnet 4.6 (bulk)
// reads the whole history for the memory layer and runs the fact-check. ROUTE_TIERS can still move a kind of ask to
// Sonnet ("banter:bulk") if Opus's rate limit gets tight.
export const DEFAULT_TIERS = { banter: 'main', lookup: 'main', recall: 'main', research: 'main', admin: 'main', task: 'main', web: 'main', code: 'main', image: 'main', general: 'main' };

export function tierFor(kind, env = process.env.ROUTE_TIERS) {
  const over = Object.fromEntries(String(env || '').split(',').map((p) => p.split(':').map((s) => s.trim())).filter(([k, v]) => KINDS.includes(k) && (v === 'main' || v === 'bulk')));
  return over[kind] || DEFAULT_TIERS[kind] || 'main';
}

// Words that point at this server, its people or its past.
const SERVERISH = /\b(?:we|we're|our|ours|us|club|server|discord|channel|thread|chat|here|board|exec|mts|fdes?|vps?|president|officers?|members?|team|teammates?|project|build night|hackathon|meeting|standup|demo day|info night|sponsor|client|decid\w*|decision|agreed?|plan(?:ned)?|announc\w*|posted|said|says|mention\w*|told|asked|remember|recap|earlier|yesterday|last (?:week|night|time|meeting|semester)|this week|tonight|status|update|shipped|built|working on|owns?|in charge|who(?:'s| is| was) (?:the|our|in)|who (?:built|made|said|posted|won|runs|leads)|anyone|someone|everyone|people|guy|girl|dude)\b/i;
// Vague references that need the conversation and the history to resolve ("the guy", "that thing from yesterday").
const VAGUE = /\b(?:the guy|that guy|this guy|the girl|that girl|that thing|this thing|the thing|that one|this one|the one (?:who|that|from)|what (?:he|she|they) said|from (?:yesterday|earlier|last (?:week|night))|you said|you mentioned|like (?:last time|before))\b/i;
// What was said, decided or done in chat: these start the full-history read at once. Simple lookups ("who is the
// president", "when is the next event") are in the prompt's knowledge blocks, so they only read on demand.
const HISTORY = /\b(?:(?:shared|posted|linked|dropped) (?:in|here|on)\b|what did (?:we|they|he|she|you|people|the board|everyone)|where did|did (?:we|they|anyone|someone|he|she)|who (?:built|made|said|posted|won|asked|proposed|suggested|decided|ran|organized)|land(?:ed)? on|decid\w*|agree\w*|last (?:week|time|night|meeting|semester|month)|remember (?:when|what|who)|history|recap|summar\w*|catch me up|what happened|what'?s (?:new|going on|the status|the plan|the update)|status of|update on|still (?:on|happening|planned|a thing)|follow(?:ed)? up|so far|earlier today|yesterday|this week)\b/i;
const QUESTION = /\?\s*$|^\s*(?:who|whom|whose|which|what|when|where|how|why|is|are|was|were|does|do|did|can|could|should|would|will|has|have|tell|give|show|list|find|explain|summari[sz]e|compare)\b/i;

// Notion and task-board edits: "update the notion", "mark UIUC-2 done", "it still shows under in review, should be in
// done" (the Dec 11 TikTok thread got routed as a history question and then as banter, and nothing changed).
const BOARD = /\b(?:notion|notoin|notin|noiton|dashboard|task board|kanban|tracker|uiuc-\d+)\b/i;
const EDIT_VERB = /\b(?:update|edit|change|set|mark|move|drag|put|flip|close|assign|unassign|claim|add|create|log|comment|rename|tick|check off|fill in|sync)\b/i;
const CARDISH = /\b(?:card|task|ticket|row|it|this|that|status)\b/i;
const STATE = /["“”']?\b(?:done|complete[d]?|finished|in review|in progress|to-?do|backlog|cancell?ed|drafting)\b["“”']?/i;
export function isNotionAsk(text) {
  const t = String(text || '');
  // "how do I set up notion" is a question about Notion, not an edit (a "can you..." still is).
  if (/^\s*(?:@\S+\s+)?(?:how|why|what|when|where|who|which|is|are|does|do|did)\b/i.test(t) && !/\b(?:can|could|would|will) (?:you|u)\b|\bplease\b|\bpls\b/i.test(t)) return false;
  if (BOARD.test(t) && EDIT_VERB.test(t)) return true;
  if (CARDISH.test(t) && /\b(?:mark|move|drag|set|flip|put|change|switch)\b/i.test(t) && STATE.test(t)) return true;
  if (/\b(?:should|needs? to|has to|must|supposed to) be (?:in|under|marked(?: as)?|moved to|set to|as)?\s*["“”']?(?:done|complete[d]?|in review|in progress|to-?do|backlog|cancell?ed)\b/i.test(t)) return true;
  return /\b(?:still )?(?:shows?|showing|listed|sitting|stuck)(?: up)? (?:as|under|in)\s*["“”']?(?:in review|in progress|to-?do|backlog|drafting)\b/i.test(t);
}

// Work in a browser: "go to lu.ma and rsvp me", "sign us up for X", "fill out this form", "use your computer to...",
// "solve today's wordle", "screenshot of our site". These are commands for browser_task, not web lookups.
const CHAT_ABOUT_GAMES = /\b(?:do|did|have) (?:you|u) (?:ever |even |still |actually )?(?:play|like|enjoy|love|hate)\b|\bwhat (?:\w+ )?(?:games?|puzzles?) (?:do|did|have) (?:you|u)\b|\bfavou?rite (?:\w+ )?(?:games?|puzzles?)\b/i;
const SITEISH = /https?:\/\/|\b[\w-]+\.(?:com|org|net|io|ai|co|dev|app|ma|edu|gov|so|me|gg|xyz)\b|\b(?:websites?|site|web ?page|page|portal|form|browser|online)\b/i;
// Social sites turn plain page fetches away and need a real browser (Dec 24: a Reddit link came back "Reddit blocks the
// fetch" and nobody opened it). A link with words around it, or the site's name with something to look at there.
const SOCIAL_LINK = /https?:\/\/(?:[\w-]+\.)*(?:reddit\.com|redd\.it|linkedin\.com|instagram\.com|x\.com|twitter\.com|tiktok\.com|threads\.net|threads\.com|facebook\.com)\/\S*/i;
const SOCIAL_NAME = /\b(?:reddit|subreddit|linkedin|instagram|insta|twitter|tiktok|threads\.net|facebook)\b|(?:^|\s)r\/\w{2,}/i;
const LOOK_VERB = /\b(?:check|look (?:up|at|on|for|through)|search|find|browse|scroll|go (?:on|to|through)|open|visit|read|see|pull up|summari[sz]e|what (?:do|are|is) (?:people|everyone|they|folks|students)|top posts?|hot posts?|comments? (?:on|in|under))\b/i;
export function isSocialAsk(text) {
  const t = String(text || '');
  if (SOCIAL_LINK.test(t)) return /[a-z]{2,}/i.test(t.replace(/https?:\/\/\S+/g, ' ').replace(/<@[^>]*>/g, ' '));
  if (/\b(?:post|tweet|dm|message|write|draft)\b[^.\n]{0,40}\b(?:about|for|to)\b/i.test(t) && !/\b(?:find|search|check|read|see|look)\b/i.test(t)) return false;
  return SOCIAL_NAME.test(t) && LOOK_VERB.test(t);
}

export function isBrowserAsk(text) {
  const t = String(text || '');
  if (isSocialAsk(t)) return true;
  if (/\b(?:use|open|fire up|on|with|in) (?:your|ur|the|a) (?:own )?(?:browser|computer|pc|laptop|chrome)\b|\bbrowser ?(?:task|agent|use)\b|\bcomputer use\b/i.test(t)) return true;
  if (/\b(?:sign (?:me|us|him|her|them|everyone) up|register (?:me|us|him|her|them)|rsvp|fill (?:out|in) (?:the|this|that|my|our|a|an)\b|submit (?:the|this|that|my|our) (?:form|application|registration)|check ?out (?:the|my) cart|add (?:it |this |that )?to (?:the |my )?cart|book (?:a|the|me|us) (?:room|table|slot|ticket|flight|spot)|log ?in(?:to)? (?:to )?(?:the |my |our )?\S+ and)\b/i.test(t)) return true;
  // "do you play chess", "what games do you like": chat about games, not a run. "can you play..." stays a request.
  const gameChat = CHAT_ABOUT_GAMES.test(t) && !/\b(?:can|could|would|will) (?:you|u) (?:please |pls )?(?:play|solve|beat|finish|do|try)\b/i.test(t);
  // A word or two may sit between the article and the noun: "play the spangram game on nytimes" (Dec 17) took the
  // banter path, and the reply came from the record of an earlier failed run instead of a new run. Plurals count
  // too (feedback #9: "games" missed the singular-only noun and a site's games went to banter and a web search).
  if (!gameChat && /\b(?:play|solve|beat|finish|do|try) (?:today'?s |todays |the |a |an |this |another |one more |more |some |a few |all )?(?:[\w'-]+ ){0,2}?(?:daily |new )?(?:krillion|wordle|sudoku|connections|crossword|puzzle|game|captcha|level|chess (?:puzzle|game)|dive|strands|spangram|spelling bee|letter ?boxed|mini|pips|tiles|minesweeper|2048|geoguessr|crossclimb)s?\b/i.test(t)) return true;
  // NYT and other daily games by name, with a play-ish verb anywhere: "strands again", "do today's connections".
  if (!gameChat && /\b(?:strands|spangram|wordle|connections|spelling bee|letter ?boxed|crossclimb|nyt games?|nytimes games?)\b/i.test(t) && /\b(?:play|solve|beat|finish|try|again|another|do|start|go)\b/i.test(t) && !/\b(?:what|how|why) (?:is|does|did|was)\b/i.test(t)) return true;
  // LinkedIn's daily games have everyday names (queens, tango, zip, pinpoint), so they count only next to "linkedin".
  if (!gameChat && /\blinkedin\b/i.test(t) && /\b(?:play|solve|beat|finish|do|try|start|again)\b/i.test(t) && /\b(?:games?|puzzles?|queens|tango|zip|pinpoint|crossclimb|mini sudoku)\b/i.test(t) && !/\b(?:what|how|why) (?:is|are|does|did|was)\b/i.test(t)) return true;
  // "play krillion", "krillion again", "another dive": Krillion asks are always browser work.
  if (/\bkrillion\b/i.test(t) && /\b(?:play|again|dive|go|run|try|start|score|today|daily|pack|lexicon)\b/i.test(t) && !/\b(?:what|how) (?:is|does|did)\b/i.test(t)) return true;
  if (/\b(?:screenshot|screen ?shot|screen ?cap)\b/i.test(t) && SITEISH.test(t)) return true;
  // "go to X and click Y": a site plus an interaction verb.
  return SITEISH.test(t) && /\b(?:go to|navigate to|head to|open|visit)\b[^.\n]{0,80}\b(?:and|then)\b[^.\n]{0,80}\b(?:click|press|type|enter|fill|select|choose|pick|submit|sign|log ?in|register|rsvp|book|order|buy|play|solve|download|upload|apply|vote|search for)\b|\b(?:click|press) (?:on )?(?:the|that|this)\b/i.test(t);
}

const RESEARCH = /\b(?:catch (?:me )?up|recap|summari[sz]e|summary|digest|tl;?dr|what(?:'s| is| has) (?:been )?(?:going on|happening|new)|what happened|what did i miss|across (?:all|every|the) (?:channels?|threads?)|every (?:channel|thread)|all (?:the )?(?:channels?|threads?)|everything (?:about|on|we)|timeline of|history of|deep dive|full picture|status of (?:every|all|each)|who (?:all|has been) (?:work|contribut))/i;

const TASK = /\b(?:remind(?:er)?s?|schedul\w*|nag|every (?:day|morning|night|week|monday|tuesday|wednesday|thursday|friday|saturday|sunday|\d+ ?(?:h|hours?|min|minutes?))|daily|weekly|recurring|cancel (?:the |that |my )?(?:reminder|nag)|(?<!\b(?:did|they|he|she|who|we|i|you|u|people|someone)\s)(?:post|send) (?:this|that|it|a message|in|to)|ping (?:@?\w+ )?(?:in|at|every|tomorrow|tonight)|(?:remember|note) that (?:i|my)|save (?:a )?note|(?:put|drop|leave) (?:a |an |the )?(?:\w+ )?(?:message|msg|post|note|ping) (?:in|into|on|to)|ping me\b(?! (?:if|when|whenever)))\b/i;

const WEB = /https?:\/\/(?!(?:ptb\.|canary\.)?discord(?:app)?\.com)|\b(?:latest|news|today'?s|this morning|right now|currently|current (?:price|version|ceo|state)|stock|share price|price of|market cap|score|standings|weather|released?|launch(?:ed|es)?|announced?|just dropped|new model|benchmark|leaderboard|trending|search (?:the )?(?:web|internet)|google it|look (?:it )?up|on (?:x|twitter|hacker news|arxiv|reddit)|paper on|papers on|arxiv)\b/i;
const NEWSY = /\b(?:this (?:week|month|year|morning)|today|tonight|yesterday|recently|lately|so far|yet|fl(?:y|ew|own|ying|ights?)|launch\w*|ship(?:ped|s)?|drop(?:ped|s)?|release\w*|announce\w*|unveil\w*|went public|ipo|earnings|price|stock)\b/i;
const NEWS_WORDS = /\b(?:this week|tonight|yesterday|last (?:week|night|month)|announc\w*|update|status|shipped|built|plan(?:ned)?)\b/gi;
const OURS = /\b(?:we|we're|our|ours|us|club|server|channel|thread|chat|here|mts|fdes?|board|exec)\b/i;
const EXTERNAL = /\b(?:openai|anthropic|claude|gpt|chatgpt|gemini|grok|xai|x\.ai|meta|llama|deepseek|mistral|nvidia|tesla|spacex|starship|neuralink|apple|google|microsoft|amazon|aws|bedrock|elevenlabs|replit|lovable|cursor|uiuc|illinois|nasa|bitcoin|crypto|ai|model|llm)\b/i;

// "class" alone is usually school here ("about to fail this class" took the code path on Dec 16), so only its code senses count.
const CODE = /```|\b(?:write|implement|code|debug|fix|refactor|optimi[sz]e|translate|convert|regex|sql|python|javascript|typescript|java|c\+\+|rust|golang|react|node|function|(?:sub|super|base|abstract|parent|child) ?class(?:es)?|class(?:es)? (?:method|instance|inheritance|definition|component|variable|attribute|hierarchy|diagram)s?|(?:define|declare|create|make) (?:a |the )?class|algorithm|leetcode|big[- ]?o|complexity|compile|stack ?trace|traceback|exception|segfault|error:|derive|integral|derivative|proof|prove|solve|equation|matrix|probability|calculate|compute|evalu?l?ate|simplify|sigma|summation|binomial|choose|inclusion[- ]exclusion|combinatorics?|series|limit of|explain (?:how|what|why)|how does (?:a |an |the )?\w+ work|what is (?:a |an )?(?!our|the club|this)\w+)\b|\(-?1\)\s*\^|\b\d+\s*[+*/^]\s*\d+/i;

// Banter: reactions, jokes, jabs, vibes. Short, no real question, or a question at the persona itself.
const REACTION = /^\s*(?:lol|lmao|lmfao|rofl|haha\w*|ok(?:ay)?|k|kk|nice|cool|wow|bruh|bro|damn|dang|based|cringe|real|true|facts|fr|w|l|gg|ggs|let'?s go+|we(?:'?re| are) so back|it(?:'?s| is) (?:so )?over|ratio|bet|yes|no|nah|yep|yup|thanks|thank you|ty|gm|gn|hi|hey|hello|yo|sup|🤣+|😂+|💯|🔥+|🫡|👍|🙏|❤️?|!+|\?+)\W*$/i;
// Asks for money, jobs, rides and favors: a one-line deflection in character, never a real promise.
const FAVOR = /\b(?:give|send|gimme|lend|pay|fund|invest|hire|get)\b[^?\n]{0,40}\b(?:me|us|my)\b[^?\n]{0,40}\b(?:money|dollars?|cash|\$\s?\d|internships?|jobs?|offer|referral|checks?|angel|funding|investment|tesla|cybertruck|rocket|ride|tickets?|shares?|stock|starlink|seed)\b|\b(?:u|you) (?:give|do|write|send) (?:angel )?checks?\b|\bangel checks?\b/i;
const LOOKUP = /^\s*(?:who(?:'s| is| are| was|'re)|what(?:'s| is| are)|when(?:'s| is| are)|where(?:'s| is| are)|how many|is there|are there|do we have|does the club)\b/i;
const PERSONA = /\b(?:(?:are|r) (?:you|u) (?:a |an )?(?:bot|ai|real|human|robot|grok|chatgpt|claude|gpt|llm|sentient|alive|conscious|elon)|who (?:are|r) (?:you|u)|what (?:are|r) (?:you|u)|(?:what|which) (?:\w+ )?(?:model|llm|ai)\b[^?\n]{0,20}\b(?:are|r|do) (?:you|u)|what (?:do|does) (?:you|u) run on|which model|(?:you'?re|ur|you are|u r) (?:so |such |a |an )*(?:bot|ai|fake|npc|real|un ?human|inhuman|robot(?:ic)?)|who (?:made|built|created) (?:you|u)|your (?:creator|maker|model|prompt))\b/i;
const JAB = /\b(?:roast|rate (?:me|my|this)|thoughts on|hot take|would you rather|(?:tell|say) (?:me |us )?(?:a |another )?joke|joke|pun|motivat\w*|pep talk|favou?rite|wyd|what'?s up|how are you|how'?s it going|how you doing|you good|ur|you'?re (?:slow|dumb|stupid|cringe|funny|goated|the goat|washed)|cope|skill issue|mars|rocket|starship|tesla|doge|meme)\b/i;
const COMMAND = /^\s*(?:(?:hey|yo|ok|okay|pls|please)[, ]+)?(?:elon[, ]+)?(?:(?:pls|please|can (?:you|u)|could (?:you|u)|would (?:you|u)|u should|you should)\s+)?(?:provide|give (?:me|us)|show(?: (?:me|us))?|list|find|get (?:me|us)|tell (?:me|us)|explain|check|look (?:up|at|into)|search|compare|send (?:me|us)|draft|write|make|create|build|run|open|summari[sz]e|translate|plan|pull up|break down|walk (?:me|us) through|dump|print|output)\b/i;
const JOKEY = /\b(?:joke|pun|roast|pep talk|motivat\w*|meme|rate (?:me|my|this)|hot take|would you rather)\b/i;
const SMALLTALK = /^\s*(?:(?:yo |hey |hi )?(?:elon[, ]*)?(?:how(?:'?s| is) it going|how are you|how(?:'?re| are) you doing|what'?s up|wyd|what are you (?:up to|doing)|you (?:up|awake|alive|there)|gm|gn|good (?:morning|night))[\s?!.]*)$/i;

export function routeAsk(question, { images = 0, operator = false, adminAsk = false, pendingAdmin = false, place = null, recent = '' } = {}) {
  const t = String(question || '').trim();
  const internal = !!place && !place.public;
  const why = [];
  let kind;
  const yesNo = /^\s*(?:y|ye|yes|yep|yeah|yup|sure|ok(?:ay)?|do it|go ahead|go for it|send it|confirm(?:ed)?|approved?|no|nope|nah|cancel|stop|don'?t)\b[\s.!]*$/i.test(t);
  // An empty ping right after a screenshot (theirs, or the one they replied to) is "look at this".
  if ((!t || /^\(They pinged you with no message/.test(t)) && images > 0) { kind = 'image'; why.push(`empty ping, ${images} image(s)`); }
  else if (!t || /^\(They pinged you with no message/.test(t)) { kind = 'banter'; why.push('empty ping'); }
  else if (operator && (adminAsk || (pendingAdmin && yesNo))) { kind = 'admin'; why.push(adminAsk ? 'admin ask' : 'yes/no to a parked action'); }
  else if (images > 0) { kind = 'image'; why.push(`${images} image(s)`); }
  else if (isNotionAsk(t)) { kind = 'task'; why.push('notion edit'); }
  else if (isBrowserAsk(t)) { kind = 'task'; why.push('browser work'); }
  else if (TASK.test(t)) { kind = 'task'; why.push('action words'); }
  else if (RESEARCH.test(t)) { kind = 'research'; why.push('catch-up or cross-channel'); }
  else if (PERSONA.test(t)) { kind = 'banter'; why.push('about me'); }
  else if (FAVOR.test(t)) { kind = 'banter'; why.push('asks for a favor'); }
  else if (REACTION.test(t) || SMALLTALK.test(t)) { kind = 'banter'; why.push('reaction or small talk'); }
  else if (WEB.test(t) && (EXTERNAL.test(t) || /https?:\/\//.test(t) || !SERVERISH.test(t))) { kind = 'web'; why.push('current or outside facts'); }
  // "did starship fly this week": an outside company plus a recent time is news, even though "this week" also
  // reads as server history (live test, Dec 10: it took the history path, 33 s and $0.64, instead of the web).
  else if (EXTERNAL.test(t) && NEWSY.test(t) && !OURS.test(t)) { kind = 'web'; why.push('news about an outside company'); }
  // A short command is a request, not a vibe (feedback #8, Dec 17): "provide me with ur model parameters" went to
  // banter because "ur" reads as a jab, and anything short without a question mark did too.
  else if (COMMAND.test(t) && !JOKEY.test(t) && !CODE.test(t)) { kind = 'general'; why.push('a command'); }
  else if (JAB.test(t) && t.length <= 120 && !HISTORY.test(t) && !VAGUE.test(t)) { kind = 'banter'; why.push('jab or vibe'); }
  else if (/^\s*who(?:'s| is| was)\s+(?!(?:that|this|he|she|they|him|her|it|the|a|an|our|your|ur|u|you|we|us|them|those|these|there|here)\b)@?[\w.-]+(?:\s+[\w.-]+)?\s*\??\s*$/i.test(t)) { kind = 'lookup'; why.push('who is someone'); }
  else if (!VAGUE.test(t) && !HISTORY.test(t) && LOOKUP.test(t) && t.length <= 100 && SERVERISH.test(t)) { kind = 'lookup'; why.push('simple lookup'); }
  else if (VAGUE.test(t) || SERVERISH.test(t)) { kind = 'recall'; why.push(VAGUE.test(t) ? 'vague reference' : 'about the server'); }
  else if (CODE.test(t)) { kind = 'code'; why.push('code, math or a concept'); }
  else if (!QUESTION.test(t) && t.length <= 80) { kind = 'banter'; why.push('short, no question'); }
  else { kind = 'general'; why.push('default'); }

  const r = { kind, ...BASE[kind], tier: tierFor(kind), why: why.join(', ') };
  // A short follow-up that only points ("who is that?", "what did he say", "when is it") needs the chat and the
  // history to resolve, like one that echoes a vague reference from the recent chat.
  const pointer = t.length <= 60 && /\b(?:that|this|he|she|they|him|her|them|it|those|these)\b/i.test(t) && String(recent || '').trim().length > 0;
  const echoes = t.length <= 60 && /\b(?:who|what|which|when|where)\b/i.test(t) && VAGUE.test(String(recent || '').slice(-400));
  if ((kind === 'banter' || kind === 'general') && QUESTION.test(t) && !PERSONA.test(t) && !FAVOR.test(t) && (pointer || echoes)) {
    Object.assign(r, BASE.recall, { kind: 'recall', tier: tierFor('recall') });
    r.why += ', follow-up on a vague reference';
  }
  // The full-history read takes 20-40 s even from cache (decoding over ~500K tokens; the Dec 10 eval put recall at
  // a 30 s median when every history question waited on it), so it runs on demand: history questions answer from
  // the knowledge blocks, the archive and search first, and call deep_recall when those don't settle it. Tagged
  // here so the log shows which asks were about the past.
  if (r.kind !== 'research' && (HISTORY.test(t) || VAGUE.test(t))) r.why += ', history';
  // In MTS and exec, accuracy beats speed: every knowledge answer gets the fact-check.
  if (internal && ['lookup', 'recall', 'research', 'general'].includes(r.kind)) { r.verify = true; r.why += ', internal'; }
  // Internal channels: people ask about the team in shorthand, so server words keep the full prompt.
  // Time and news words ("this week", "announced") alone don't make news about an outside company a server
  // question: "any xai news this week" in exec loaded the full archive and took 40 s and $0.77 (live test, Dec 10).
  const newsOnly = r.kind === 'web' && EXTERNAL.test(t) && !OURS.test(t) && !SERVERISH.test(t.replace(NEWS_WORDS, ' '));
  if (internal && r.slim && r.kind !== 'banter' && r.kind !== 'code' && SERVERISH.test(t) && !newsOnly) { r.slim = false; r.verify = true; r.why += ', internal + server words'; }
  // An image that's about the server (a screenshot of a thread, "who is this") gets the full prompt and the check.
  if (r.kind === 'image' && (VAGUE.test(t) || SERVERISH.test(t))) { r.slim = false; r.verify = true; }
  if (!cfg.recall?.enabled) r.recall = false;
  if (!cfg.verify?.enabled) r.verify = false;
  return r;
}

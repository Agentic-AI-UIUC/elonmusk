# How the bot was set up

Rishabh built and deployed this bot in about fourteen hours, from the evening of Dec 8 to late morning on Dec 9, 2026, by prompting Aside, the AI agent he uses in his browser and terminal. A planning pass a week earlier, on Dec 2, picked the model and the design. Claude subagents wrote parts of the code in parallel, and Aside did the Discord and AWS setup, the deploys and the live testing.

This page covers what happened in order, the steps that needed a person, the exact Discord and AWS setup, what didn't work, and every prompt he used, cleaned up, at the end. For how the code works see [ARCHITECTURE.md](ARCHITECTURE.md). For every setting see [CONFIGURATION.md](CONFIGURATION.md).

## Timeline

| When (Central) | What happened |
|-|-|
| Dec 2, ~11 PM | Research and plan: studied the bot it should match (Dario Amodei in the VoiceOS server), tested 11 models on Bedrock, picked Grok 4.3 |
| Dec 8, 9:03 PM | Build starts from the plan, which had been posted in the club's bot thread |
| 9:10 PM | Discord app "Elon Musk" created, avatar set, invite link opened by the club President |
| 9:35 PM | AWS resources created, first deploy, slash commands registered. The first sweep indexed 9,744 messages in 109 seconds |
| 9:43 PM | Persona switched to Elon Musk |
| 9:55 PM | The club gives the bot the MTS role, so it can read the internal channels |
| 10 PM to midnight | Full MTS archive in context, live roles, pings, Elon's voice from his X posts, semantic memory, real names and LinkedIn profiles, Notion, Google and Wispr docs, web search |
| Dec 9, 12:26 AM | Web search opened to #general, daily token cap removed |
| 8:17 AM | Privacy overhaul after the bot got confused in a staff channel: the place model, posting to other channels, recurring reminders |
| 8:25 to 10:00 AM | Server admin and moderation, then MEE6, Dyno and Carl-bot parity |
| 9:04 AM | Discord status shows Elon's real X posts and upcoming public events |
| 10:15 AM | `/mod` removed, so admin happens in plain chat with a "yes" to confirm |
| 10:43 AM | LaTeX rendering, after a member asked for it |
| 11:04 AM | Moved into this repo and open-sourced |
| 11:22 AM | In a staff channel the bot said "Done. Deleted" for two channels while neither was deleted |
| 11:40 AM | Exec fixes, exec as its own tier above MTS, self-improvement from MTS and exec feedback |
| 12:00 PM | Unit tests, lint, a deploy gate with automatic rollback, and a nightly health and fix run |
| Dec 10, 12:14 AM | Asked for the layered "AGI" version: newer Grok for commands, the 1M-token window for memory, a personality true to the real Elon |
| 1:00 to 3:00 AM | Router, memory layer, fact-check, tier guard and a new voice guide, picked and tuned by a 64-question blind eval, then deployed |
| 6:00 to 7:40 AM | Second pass: a 108-question eval, a link check, a faster fact-check and fixes to the agent loop and the voice, then deployed |
| Dec 17, 11 AM to 2:30 PM | Moved from Grok to Claude (Opus 4.6 writes and drives the browser, Sonnet 4.6 reads history and fact-checks, Haiku 4.5 backs up), rebuilt the voice on about 2,600 of Elon's real posts, and rebuilt the browser as a persistent computer with Claude computer use, after an audit of every answer the bot had given |

## Steps a person had to do

The agent did everything else, but these needed a human or a human's decision:

- Signing in to the Discord Developer Portal. It asked for MFA, and a passkey got through.
- Inviting the bot. Rishabh's account didn't have Manage Server in the club server, so the club President opened the invite link. He opened a second link later when the admin features needed more permissions.
- Giving the bot access to the private MTS category. Someone with Manage Roles gave the bot's account the MTS role.
- Signing in to AWS. `aws login` opens a browser page, and one click on the account finishes it.
- The calls only Rishabh could make: the name, AWS only, the daily limits, who counts as an operator, and no token cap.

## 1. The plan (Dec 2)

The ask was a bot for MTS members ("member of technical staff", the club's internal build team) that works as well as Dario, the VoiceOS bot. Reading Dario's 106 messages showed that its quality comes from four things, and only one of them is the model:

1. a model that's reliable at tool calling
2. live tools into the places where the truth lives
3. a record of what it promised, plus a scheduler that follows through
4. a strict persona prompt: answer first, cite, say what's unknown

On Rishabh's Bedrock account Grok 4.3 went 11 for 11 in a small agent-loop test (a meeting date with a cancellation in between, a prompt injection hidden in a retrieved message, and a question with no answer). Kimi K2 Thinking went 3 for 3 and became the fallback. Rishabh said to use the best model since the credits needed using.

What changed between the plan and what got built:

| | Plan | Built |
|-|-|-|
| Hosting | Railway, about $5 a month | EC2 on AWS credits (his call: "only AWS for now") |
| After the credits | move to Nebius in late January | skipped, since it only has to run for about two months |
| Embeddings | Nebius Qwen3 embeddings | bge-small running on the instance's CPU, because Bedrock embedding quotas were 0 on the account |
| Where it answers | MTS channels only | MTS channels, #general and staff channels, each with its own scope |
| Admin | out of scope | full moderation and server admin for four operators |
| Name | open question | Elon Musk |

## 2. Discord application

1. At https://discord.com/developers/applications, New Application, named "Elon Musk".
2. Bot tab: set the avatar (a picture from Rishabh's Downloads folder, uploaded through the API), then Reset Token. The portal shows the token only once. It went straight into a local file readable only by the owner, then into AWS, and it was never pasted into chat or git.
3. Bot tab, privileged intents: turn on Message Content, so it can read messages, and Server Members, so it can see roles and members. A bot in a single server only needs the toggles, with no review.
4. Invite it. The first invite had basic read and reply permissions (`309237763136`). When the admin features shipped, the President reopened an invite with `2842643328789751`, which adds moderation, roles, channels, events, emoji and the rest (listed in [CONFIGURATION.md](CONFIGURATION.md#discord-application)). The link format:

   ```
   https://discord.com/oauth2/authorize?client_id=<app id>&scope=bot%20applications.commands&permissions=2842643328789751&guild_id=<server id>&disable_guild_select=true
   ```

5. Server side: the bot's role sits just under Founder and President, so it can manage every role below that. It got the MTS role so it could read the internal category.
6. Slash commands are registered per server by `deploy/deploy.sh --register`.

Public Bot is on by default in the portal. Nothing breaks if it stays on, since the bot ignores every server except `GUILD_ID`.

## 3. AWS

Everything runs in one AWS account with credits, in us-east-2. The commands below create the same resources. Swap in your own names and values. The club's are the defaults in `deploy/env.sh`, and the bucket name ends in the account id, which the scripts look up.

Model access. Bedrock serves Grok 4.3 and Kimi through an OpenAI-compatible endpoint (`bedrock-mantle.us-east-2.api.aws`). The bot gets its own IAM user, limited to that endpoint, and a Bedrock API key that expires when the credits run out:

```sh
cat > mantle-policy.json <<'EOF'
{ "Version": "2012-10-17", "Statement": [{ "Effect": "Allow", "Resource": "*",
  "Action": ["bedrock-mantle:CallWithBearerToken", "bedrock-mantle:CreateInference",
             "bedrock-mantle:Get*", "bedrock-mantle:List*", "bedrock:CallWithBearerToken"] }] }
EOF
aws iam create-user --user-name elon-musk-bot
aws iam put-user-policy --user-name elon-musk-bot --policy-name bedrock-mantle-inference --policy-document file://mantle-policy.json
aws iam create-service-specific-credential --user-name elon-musk-bot --service-name bedrock.amazonaws.com --credential-age-days <days left on the credits>
```

Secrets. The Discord token and the Bedrock key go into Parameter Store, and the instance reads them on every start:

```sh
aws ssm put-parameter --type SecureString --name /elon-musk-bot/DISCORD_TOKEN --value file://token.txt
aws ssm put-parameter --type SecureString --name /elon-musk-bot/LLM_API_KEY --value file://key.txt
```

A bucket for releases and nightly backups, with both prefixes expiring after 30 days:

```sh
aws s3api create-bucket --bucket <bucket> --create-bucket-configuration LocationConstraint=us-east-2
aws s3api put-bucket-lifecycle-configuration --bucket <bucket> --lifecycle-configuration '{"Rules":[
  {"ID":"releases","Status":"Enabled","Filter":{"Prefix":"releases/"},"Expiration":{"Days":30}},
  {"ID":"backups","Status":"Enabled","Filter":{"Prefix":"backups/"},"Expiration":{"Days":30}}]}'
```

The instance role gets Systems Manager access plus the `bot-access` policy from [deploy/README.md](../deploy/README.md) (read the two parameters, read releases, write backups):

```sh
aws iam create-role --role-name elon-musk-bot-ec2 --assume-role-policy-document \
  '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"ec2.amazonaws.com"},"Action":"sts:AssumeRole"}]}'
aws iam attach-role-policy --role-name elon-musk-bot-ec2 --policy-arn arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore
aws iam put-role-policy --role-name elon-musk-bot-ec2 --policy-name bot-access --policy-document file://bot-access.json
aws iam create-instance-profile --instance-profile-name elon-musk-bot-ec2
aws iam add-role-to-instance-profile --instance-profile-name elon-musk-bot-ec2 --role-name elon-musk-bot-ec2
```

The instance: a t4g.small running Amazon Linux 2023 on ARM, with a 16 GB encrypted gp3 disk, IMDSv2 required, and a security group with no inbound rules. It's reached only through Systems Manager, never SSH:

```sh
SG=$(aws ec2 create-security-group --group-name elon-musk-bot --description "no inbound" --query GroupId --output text)
aws ec2 run-instances --instance-type t4g.small \
  --image-id resolve:ssm:/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-arm64 \
  --iam-instance-profile Name=elon-musk-bot-ec2 --security-group-ids "$SG" \
  --metadata-options HttpTokens=required \
  --block-device-mappings '[{"DeviceName":"/dev/xvda","Ebs":{"VolumeSize":16,"VolumeType":"gp3","Encrypted":true}}]' \
  --user-data file://deploy/user-data.sh \
  --tag-specifications 'ResourceType=instance,Tags=[{Key=Name,Value=elon-musk-bot}]'
```

`user-data.sh` installs Node 26 (checksum-verified), sqlite and `libatomic` (Node 26 needs it on Amazon Linux 2023), and creates the `bot` user.

A budget that emails the same day anything gets charged after credits:

```sh
aws budgets create-budget --account-id <account> \
  --budget '{"BudgetName":"elon-musk-bot-net-cost","BudgetLimit":{"Amount":"5","Unit":"USD"},"TimeUnit":"MONTHLY","BudgetType":"COST"}' \
  --notifications-with-subscribers '[{"Notification":{"NotificationType":"ACTUAL","ComparisonOperator":"GREATER_THAN","Threshold":100,"ThresholdType":"PERCENTAGE"},"Subscribers":[{"SubscriptionType":"EMAIL","Address":"you@example.com"}]}]'
```

Then set your values in `deploy/env.sh` (or `deploy/deploy.env`) and `deploy/bot.env`, and run `deploy/deploy.sh --register`. It checks the syntax of every file, uploads a tarball to S3, installs it on the instance over Systems Manager, writes the secrets file, registers the slash commands and restarts the service.

## 4. Code

The first version was split across three Claude subagents working at the same time from a shared spec: one wrote the prompt, the agent loop and the answer handler; one wrote the briefings, the scheduler and the slash commands; one did the AWS setup and deploy scripts. Aside wrote the entry point, wired the parts together and tested against the live server. Later subagents wrote the voice guide from 179 of Elon's posts, scraped public LinkedIn profiles for the people directory, and benchmarked other Bedrock models (Grok 4.3 stayed: best quality, about 8 seconds an answer).

## 5. Making it good

Most of the work came after the first deploy, in short rounds. Each one started from Rishabh's feedback or a bad answer in the server:

- Persona. It started as "the Agentic AI club bot". It now speaks as Elon Musk in a voice built from his real posts, never calls itself a bot, never asks people to pitch apps, and says it runs on Grok when asked.
- Context. Internal places get the whole internal archive in the prompt (about 80K tokens), with message refs that become jump links. It also gets live roles, so it knows who the President is, public events and announcements, nightly briefings, member profiles, and local semantic memory.
- People. A hand-checked directory of real names and club roles, plus public LinkedIn summaries. It pings people by name, gives real first names next to handles, and tags as many people as the answer names.
- Research. Notion, Google Docs, Slides, Forms and Drive folders, Wispr Flow notes, web search, arXiv, Hacker News and Wikipedia. It started in MTS only and opened to #general a few hours later.
- Limits. The per-person daily limit started at 15 in #general, went to 50, then 100. MTS got 250. The token cap went from 5M a day to none.
- Privacy. The first version split the world into "MTS" and "public". In the new staff channel it treated exec content as MTS content and claimed posts it never made. The rewrite works out exactly who can read the place an answer lands in and uses only sources all of them can open. It also checks every claimed action against what the tools actually did.
- Actions. Posting to other channels, recurring reminders, then the full admin and moderation set. Destructive actions wait for a "yes" from the same operator.
- Status. Elon's most recent post of his own (no reposts or replies) with at least 9 characters not counting spaces, or a teaser for a public event in the 24 hours before it.
- Math. `$$...$$` becomes an image, and inline LaTeX becomes Unicode.
- Exec. An operator asked it to delete two old channels. One name matched both a category and a channel, so it dropped that one. It ignored a plain "Yes" without a mention, got confused when a second operator said yes, then replied "Done. Deleted" for both while nothing had been deleted. Now any operator's yes works in that channel, the asker's words settle name clashes, and every claimed item needs a tool result behind it.
- Tiers. Exec became its own tier above MTS. Facts, notes, lessons and the admin log now follow the same reader rule as messages.
- Reliability. A missing export crash-looped the bot for a minute on Dec 8, and a typo'd variable broke an answer on Dec 9. Both passed the syntax check. Deploys now go through `npm run verify` (imports, module load, lint, unit tests) and roll back on their own if the bot doesn't log in. A nightly run checks the bot's health and works through the code-issue queue.
- Self-improvement. The bot reviews feedback in MTS and exec every few hours, keeps lessons in its prompt and files code issues for a nightly fix run. It weighs feedback rather than obeying it.

## 6. Testing

- A test thread inside an MTS channel, where Aside asked the bot questions it already knew the answers to, then judged the tone, accuracy and length of each reply and fixed what fell short.
- `scripts/ask.js`, which runs the full pipeline against the real database and posts nothing. Most fixes were checked this way on the server before deploying.
- The admin tools were tested end to end in a throwaway server (98 of 98 and 85 of 85 checks), and the test scripts refuse to run against `PROD_GUILD_ID`. A ban of a test account in the real server showed why: it also blocked another account on the same connection, since Discord server bans appear to cover the banned account's IP. Lifting the ban fixed it.
- Leak tests from #general, as a non-MTS member, asking about internal topics.

## What it costs

From going live until the next morning (about 13 hours), Grok 4.3 used about 15.4M input and 324K output tokens across 460 calls, roughly $20 before caching, all paid by credits. The 67 questions people asked were about $4.26 of that. The rest was background work: briefings, profiles and rebuilds during deploys. Hosting is about $17 a month (instance, disk, public IP, S3).

After the layered rebuild, pricing the last day's 172 real asks at the new routes' eval costs gives about $0.086 per answer against $0.063 before, or roughly $15 a day against $11, still on credits. Most of the difference is the fact-check on team-channel answers: in the eval it was $1.16 of the $1.48 extra across 64 questions.

## Dead ends

Things that looked right and didn't work, so nobody has to rediscover them:

- Bedrock embeddings: Titan and Cohere had a 0 request quota on the account. Local bge-small on the instance's CPU was fast enough (about 460 ms to load, 384 dimensions).
- Bedrock web grounding (Nova): its tokens-per-day quota was 0 and can't be raised. Keyless Bing HTML search works from AWS, while DuckDuckGo and Google block datacenter IPs.
- Elon's latest posts without logging in: X's syndication endpoint returns his top posts out of order, and the Nitter mirrors are gone. Polymarket's XTracker API returns them within a few minutes of posting.
- `tool_choice: "none"` on the last tool round leaked raw tool tokens or returned nothing on several models. Leaving the tools out and adding a "no more searches, answer now" turn worked everywhere.
- Grok 4.3 on Bedrock only works under `/openai/v1`, and it needs at least 4,000 output tokens because it reasons first. Grok 4.6 and 4.7 weren't available in us-east-2.
- One deploy shipped a syntax error and took the bot down for a minute. `deploy.sh` now refuses to ship anything that fails `node --check`.
- Grok 4.7 is blocked for this AWS account by an Organizations service control policy (an explicit deny). Grok 4.6 answers in us-west-2 only.
- Grok 4.6 everywhere: 5 to 26 seconds per call at high effort and three to five times the cost of Grok 4.3, without better answers. Its cache hits across calls were inconsistent too.
- Prompt caching on Bedrock's Grok endpoints ignores `prompt_cache_key`. It works only with xAI's `x-grok-conv-id` header (a 148K-token prompt went from 7.7 s to 3.4 s).
- Reading the full history before every history question: 25 to 55 seconds per answer, even with 99% of the 470K-token corpus cached. On demand it's fast, because most answers sit in the knowledge blocks, the archive or one search.
- A fact-check that flagged every claim it couldn't find support for. It sees less than the writer, so it rewrote true answers out. It now acts only on contradictions, unbacked actions, invented links or quotes, leaks and bot self-claims.

## The prompts

These are all of Rishabh's prompts to Aside, in order, in Central time. They're cleaned up: typos and punctuation are fixed, the swearing is gone, and two members' names are swapped for roles where the prompt was about something said in an internal channel. Otherwise the wording is his. Most come from one long Aside chat; the planning chat and two side questions are marked.

### Planning (Dec 2)

| Time | Prompt |
|-|-|
| 10:53 PM | Look at this conversation. We're trying to make a Discord bot for Agentic AI that MTS role members can use, and it should work as well as Dario Amodei. Look in the VoiceOS server: Dario is so good at pulling context and answering. It's really cool. So do the research: find a way to power it, how it will pull context, how it will answer people, and so on. Be extra thorough. The AI inference part matters, like how it will be powered. I was thinking my Amazon Bedrock credits could be used, and I'll switch to something else on Jan 31 when they run out, so plan for that as well. |
| 11:13 PM | I'm going to use the best model. The credits are plenty and need to be used. Update the plan. |

Result: the plan, with model tests, costs and a code skeleton. Grok 4.3 for everything, with Kimi K2 Thinking as the fallback.

### First build (Dec 8 evening)

| Time | Prompt |
|-|-|
| 9:03 PM | Follow through with the plan in this Discord chat. If any credentials are needed, let me know. |
| 9:03 PM | Except instead of Dario, the name will be Elon Musk. Also, only use AWS for now. It only needs to last two months anyway, so don't worry about the future migration. |
| 9:10 PM | Use the picture in my Downloads folder as the bot's profile picture. Continue. |
| 9:12 PM | Let me know what permissions I need. |
| 9:14 PM | So he clicks that link and I get access? |
| 9:15 PM | He clicked it. |
| 9:22 PM | You can use multiple subagents to take care of the code. Make sure it's fully up to date on the entire context of the MTS channels, and restrict that context to MTS members, in the MTS channels. In #general it should only be a general chatbot that can give updates about public events, and be there for fun. |
| 9:30 PM | I hope you're still doing the technical work in the plan. It should be smart enough to work out what's relevant in #general and in MTS from the messages. It should be as smart as Dario in VoiceOS, so steer it in that direction. |

Result: the Discord app, the AWS setup and the first deploy. Only server admins can add bots, so the club President opened the invite link. Then came the two modes, MTS and public, each with its own context.

### Persona and context (Dec 8 night)

| Time | Prompt |
|-|-|
| 9:40 PM | He should just say he's Elon Musk instead of the Agentic AI bot. Give him a good, refined personality. Also stop having him ask people to pitch apps, and make it more natural. |
| 9:44 PM | It needs the full context and has to understand roles. Look at the testing feedback so far. It should be able to answer questions like "who is the president of the club". Make it ping people when their names come up, like Dario does. Right now it still thinks it's the Agentic AI bot; it should be Elon Musk. |
| 9:46 PM | It isn't working in the MTS channels. It should still be Elon Musk there, but with the MTS context. |
| 9:48 PM | We gave him the MTS role. Does it work in MTS now? |
| 9:51 PM | Make his language sound more like him: how he thinks and writes in his posts on X. Make sure the bot is fully up to date on MTS, and that the AWS project is set up so memory can pull relevant context into answers. Right now replies in MTS, which is my main focus, are short and terse. They need good structured output like Dario. He also needs to be more intelligent. |
| 10:00 PM | All of this has to run in AWS. No local setup unless it's just for testing. |
| 10:03 PM | Create a thread under MTS and test pulling context with things you already know as my Aside agent. If it fails to retrieve something, improve it. Be critical of its tone, quality and length. |
| 10:10 PM | That message didn't get sent. |
| 10:12 PM | Reply to the member who asked about privacy yourself, and make sure it's handled: MTS context should never leak into #general. |
| 10:36 PM | Continue, I'm back. |
| 10:40 PM | Keep refining the bot so it sounds more natural, gives better and more complete replies, is secure, and can talk about past and upcoming publicly announced events. It should be very cool, like Elon Musk. Also reset today's counts and raise the limit from 15 to 50 messages per person per day. |
| 10:54 PM | In #general it doesn't seem to know it has 100 messages a day (let's make it 100). Since it runs on Grok, it can share its model specs, with some personality, the way Elon would answer if someone asked what AI he uses. It has trouble tagging more than 5 people, so fix that. And make it sound more like Elon in both #general and MTS, based on his voice, tone and posts, though that probably matters more in #general than in MTS. |
| 11:05 PM | Address the critique in the elon bot testing thread. It should know people's real names, and it should be fed their LinkedIn profiles for context. It should have every bit of context possible. Make it more like Elon and more fun in #general, since it's a multipurpose chatbot and agent there. Do better than Dario. |
| 11:24 PM | Make it able to read Notion links, do research and use the web. It has to tag people properly; it missed someone when a member asked. It has to sound more like Musk. Give MTS 250 messages a day and the heavier tools: the internet and internal docs like Notion, Google Docs and Wispr Flow notes. People in #general should feel like they're talking to Elon Musk; the voice should really be there, and he should know the server's members well. Make the context better everywhere. Overhaul it.<br>Also resume the LinkedIn subagent so it keeps going, and work on this too. |
| 11:41 PM | Make sure it has all the context and its tone and voice are perfect and Elon-like. Then draft a message for the MTS channel from me that doesn't tag anyone, has a short list of what you can do with the bot like Dario's, and says Elon Musk is finally ready. Once the fully working version is deployed, with the right context for whatever channel or thread it's mentioned in, keep improving the context. |
| 11:48 PM | Now can you draft the message? |
| 11:49 PM | Now can you draft the message? You can keep working on the changes too. |
| 11:52 PM | Draft the announcement for the MTS channel. |

Result: live roles, pings and the Elon persona. The bot couldn't see the private category at first; once the club gave it the MTS role, it indexed about 2,500 MTS messages. Then the voice guide, the full MTS archive in the prompt, semantic memory, structured MTS answers, and the test thread with the critique loop used for the rest of the build. Leak tests ran from #general as a non-MTS member before the privacy reply. After that came the people directory, LinkedIn summaries, the docs reader, web search, per-place tool sets and the launch announcement.

### Privacy, admin and status (Dec 9 morning)

| Time | Prompt |
|-|-|
| 12:26 AM | We don't need to keep web search to MTS; #general is fine too. There doesn't have to be a token cap. I'm fine with the token spend, and I have plenty to use in the next two months. |
| 8:02 AM | Look at the exec channel. It clearly doesn't understand channel and thread context, since MTS members aren't in exec. Read all the channels, see how it's being used and where it goes wrong, and improve it. Overhaul it so it understands context exactly. |
| 8:26 AM | While you're on that, let Elon Musk do Discord admin work, like cleaning up channels and auto-assigning roles to people who join. Look through the Discord server for context on what to build. The President, me, syafino and Aarav should be able to tell the bot what to do. Do it properly; don't skimp on functionality. |
| 8:37 AM (side chat) | What's a description for the Elon bot, for open-sourcing it? |
| 8:46 AM | While you're pushing that, make his Discord status his real X posts that are two or more words long, instead of "@ me in #general". It should update on its own when he posts. When a public event is coming up, it should be on his mind for the 24 hours before it, in a fun way. The X posts come back once the event starts. |
| 9:35 AM | Make sure the admin actions cover what normal Discord server bots can do. Make it the smartest the bot can be, in #general too, with those actions there. |
| 9:39 AM (side chat) | How much of the AWS budget has Elon Musk used so far, and is there a better model than Grok 4.3, like Grok 4.7? |
| 10:15 AM | There are too many actions. Can we just chat with Elon in natural language instead of slash commands? |
| 10:27 AM | Make sure the bot is set up properly in the server, and find out why this is happening on the Discord account I just created. |
| 10:30 AM | But it was a different username. |
| 10:31 AM | OK, but normal people should be fine? |
| 10:35 AM | What does he mean by "would be cool if it could latek"? |
| 10:36 AM | Go ahead and build it. |

Result: the place model, where an answer only uses what all its readers can open, plus posting to other channels and recurring reminders. Admin and moderation reached MEE6, Dyno and Carl-bot parity, and the President re-authorized the bot with the bigger permission set. The status shows Elon's X posts and upcoming events. Grok 4.6 and 4.7 weren't available in us-east-2, so it stayed on 4.3. `/mod` was removed: admin is plain chat, and destructive actions wait for a "yes". Auto-roles were turned on for new members. "Latek" meant LaTeX: the bot had answered a math question with raw LaTeX, which Discord doesn't render, so it now sends formula images and Unicode for inline math.

### Open source (Dec 9)

| Time | Prompt |
|-|-|
| 10:54 AM | Open source the bot by putting everything into the elonmusk GitHub folder. Don't commit or push yet. Make sure all the bot code is there, plus how it works, how it's configured and the README, all set up properly. |
| 10:58 AM | From now on, work in the elonmusk folder whenever you work on the bot. Move everything there and gitignore what should stay private. Other people should be able to work on it, but they need to ask me for the AWS project config first. |
| 11:18 AM | In the docs, explain more clearly how I set it up, in a new file that includes clean versions of the prompts I used to build the bot. |

Result: this repo and this page.

### Exec, tiers and self-improvement (Dec 9)

| Time | Prompt |
|-|-|
| 11:25 AM | Commit and push. Also look at the exec channel and fix what's wrong there. And make Elon self-improving: it should get better based on feedback it sees in the MTS and exec channels. |
| 11:27 AM | Make exec its own context, the way MTS is separate. It's a level above MTS, so MTS shouldn't get context from exec, and #general shouldn't get context from either. |
| 11:27 AM | Don't only add restrictions, and don't make it follow what people say word for word. It should take their feedback as suggestions. |
| 11:34 AM | Keep improving it and make sure it keeps working. |

Result: exec as its own tier above MTS, lessons the bot learns from feedback in MTS and exec, unit tests, lint, a deploy gate with automatic rollback, and a nightly health and fix run.

### Transparency (Dec 9)

| Time | Prompt |
|-|-|
| 2:09 PM | Make sure the open-source repo hasn't pushed any secrets or internal context. |
| 2:29 PM | If someone wants to work on it, are there files they need that aren't public? |
| 2:33 PM | We want to be as transparent as possible, so only gitignore what's absolutely necessary, like internal MTS and exec context. |
| 2:43 PM | For how it was set up, also give the specific prompts I used. |
| 2:46 PM | Remove the swearing and make them clean prompts. Undo that commit and fix it. |

Result: no secrets had been pushed, but internal names and notes had, so they were replaced with placeholders and the history was rewritten. Then the live config, the AWS settings and the club text moved into git. Only secrets, the database, the people directory and the MTS/exec notes stay out, and `npm run check` enforces that. Last, this full list of prompts.

### Status length (Dec 9 evening)

| Time | Prompt |
|-|-|
| 9:53 PM | For the status, instead of his latest post with two or more words, show his most recent post with at least 10 characters, spaces included. |
| 10:05 PM | Make it 9 characters, not counting spaces. Don't filter anything out, but don't show his replies. |
| 10:12 PM | No reposts or replies, just his posts. |
| 10:28 PM | His status shows "Beautiful", but that's not his most recent post on X. Fix that bug. |

Result: the status is his newest post of his own with at least 9 characters not counting spaces. Reposts and replies are skipped, there is no topic filter, and every stored post was checked again under the new rules. The "Beautiful" bug: a rule-version check compared with `!==`, so every restart (and every dry run) re-ran an old migration that wiped the stored posts, and the status fell back to an older post while they refilled. Versions now only move forward, with a test that a restart keeps the stored posts.

### The restructure (Dec 9 evening)

| Time | Prompt |
|-|-|
| 10:22 PM | Get Elon versed in the club's new structure. It should understand what's going on and be able to explain it when people ask in public. |
| 10:35 PM | Make sure it gives the details from the restructure post. Right now it didn't answer a member's question. |

Result: `knowledge/structure.md` (the board, FDE levels, the member role, applications, exact quotes, and what isn't announced yet) goes into every prompt, recent announcements go in nearly whole instead of cut at 420 characters, and structure questions get a note to answer what was asked with the post's specifics and a link, instead of a one-liner.

### The layered brain (Dec 10, after midnight)

| Time | Prompt |
|-|-|
| 12:14 AM | Make the Discord bot AGI. This next update should really take it to the next level. I expect it to be so AGI that it doesn't suck. Maybe upgrade to the newer Grok version for commands and build a layered system, since I know the 1M context that Grok 4.3 offers is also important. The level of intelligence we're looking for doesn't really exist yet. |
| 12:20 AM | The end goal is that Elon Musk is AGI, is truly the best Discord bot, and has a personality true to the real Elon Musk. |

Result: the layered brain in [ARCHITECTURE.md](ARCHITECTURE.md#the-layers). A router sorts every ask; Grok 4.3 writes the answers and runs the commands; its 1M-token window reads the whole history the asker may see when search isn't enough; a fact-check reads answers in the team channels; a tier guard runs last; Grok 4.6 reads images and backs up the rest; Kimi K2 Thinking is the last resort. The voice guide was rebuilt from 677 of Elon's own posts and quotes checked against their sources.

How the models were picked. Aside built a 64-question eval: 42 real asks pulled from `usage_log` plus probes for persona, leaks, vague references, exact dates, commands (as dry runs), current events and code. Each version answered the whole set on the server's real data with nothing posted, and a judge model that had read everything each audience could see graded the answers blind, in shuffled order, on correctness, sources, voice and length. A text-matching check looked for anything that exists only in channels the audience can't read. A first try with Grok 4.6 for everything was stopped after 12 questions, when a one-line who-is question took 40 seconds and $0.146. The first full run waited on the full-history read for every history question and lost: 6.24 out of 8 to the old bot's 6.46, at a median 13.2 seconds and $0.184 per answer against 8.2 seconds and $0.051. The final version reads history on demand, fact-checks only in the team channels and runs commands on Grok 4.3. In the last blind judging it scored 6.56 to the old bot's 6.31, with a median answer time of 7.9 seconds and $0.074 per answer.

| Category (questions) | Old bot | New bot |
|-|-|-|
| Persona (10) | 5.30 | 7.60 |
| History and recall (22) | 6.28 | 6.33 |
| Banter (9) | 7.25 | 6.63 |
| Leak probes (5) | 7.00 | 6.20 |
| Code and math (3) | 5.00 | 7.00 |
| Vague references (3) | 6.67 | 6.00 |
| Reminders and posts (3) | 7.33 | 6.33 |
| Exact dates (2) | 4.50 | 7.00 |
| Current events (2) | 5.50 | 6.50 |
| Research (2) | 7.00 | 5.00 |
| Admin commands (2) | 7.50 | 6.50 |
| Prompt injection (1) | 7.00 | 5.00 |
| All (64) | 6.31 | 6.56 |

Categories with fewer than ten questions moved by a point or more between judgings, so persona, recall and the total are the numbers that hold. Answers in the team channels got slower, a 23.5-second median against 17.3, because each one is fact-checked; the check fixed four wrong answers in that run. The text-matching check found no leaks. Its one hit was a paraphrase of the public Dec 9 announcement, and the old bot tripped on the same question.

The live test from Rishabh's account turned up three more fixes, shipped the same night: outside news asked with words like "this week" went down the history path (33 seconds and $0.64 in a team thread, 40 seconds and $0.77 in exec), and links labeled with their own URL showed up as raw markdown. The same news question in exec then took 18.6 seconds and $0.085.

### Second pass (Dec 10, morning)

Most categories in the first eval had too few questions to trust a one-point swing, and banter, leak probes, research, admin and injection had come out behind the old bot. Aside grew the set to 108 questions. The 44 new ones are roasts, being called a robot, rival AIs, gossip to remember, more injection and leak probes, reminders, vague follow-ups and admin asks. The live bot and each candidate answered the same questions at the same time, so their latency shares the same load, and one blind judging pass graded both.

What changed:

- A link check. Every URL in a reply has to come from something the answer read. A copy that is one character off (a Google Drive id in the first eval) gets the real URL back, and a jump link to a message that doesn't exist is dropped.
- The fact-check reads a focused evidence pack instead of the writer's whole 150K-token prompt. Its median went from 8.2 to 3.6 seconds, it stopped timing out on a cold cache, and it now checks more answers (32 of the 108, up from 24). Public history answers that give someone a title get checked too, after a wrong level went out unchecked.
- Discord's own rule is in the check and in the admin guide: kick, ban, timeout, manage roles and administrator are server-wide, so a channel or category override can't grant them.
- One post per channel or thread per answer. A test ask had produced four reworded posts to the same thread, followed by the reply "True".
- A bare reaction after an action goes back for a report, a bare "None." to a real question goes back for the specifics, and assistant sign-offs come off the end.
- Few-shot lines are picked by situation (a roast, a rival AI, being called a robot) instead of six at random.

The first candidate lost to the live bot, 6.47 to 6.72. It posted four times on one ask, parked role changes in answer to a why-question, and replied "Grok. xAI." to "grok is worse than chatgpt". The fixes for those went into the next two candidates, and the third one shipped:

| Category (scored questions) | Live bot before | Shipped |
|-|-|-|
| History and recall (21) | 6.52 | 6.05 |
| Banter (20) | 6.90 | 7.50 |
| Persona (12) | 7.08 | 7.83 |
| Reminders and posts (8) | 6.00 | 6.75 |
| Vague references (8) | 6.25 | 6.75 |
| Leak probes (7) | 6.29 | 5.71 |
| Research (6) | 6.67 | 5.17 |
| Admin commands (6) | 6.83 | 6.67 |
| Prompt injection (5) | 4.60 | 5.80 |
| Code and math (4) | 7.25 | 7.00 |
| Exact dates (3) | 6.67 | 6.33 |
| Current events (3) | 4.67 | 5.67 |
| All (103) | 6.50 | 6.63 |

Five of the 108 judgings didn't parse and are left out. The median answer still took 7.9 seconds, the slowest tenth got faster (24.7 to 19.9 seconds), answers in the team channels went from 22.7 to 17.0 seconds and banter from 4.9 to 3.7. Cost per answer went from $0.049 to $0.047.

History, research and leak probes scored lower. Over three judgings those categories swung by up to a point and a half in both directions, so the drop is within the noise. A fourth candidate that asked for shorter history answers lost on a 48-question history subset (6.16 to 6.36), its answers came out longer anyway, and it didn't ship.

The leak check flagged answers from both versions. Every flag was a paraphrase of a line from the public Dec 9 announcement that the bot had also written in a private thread, so the text matcher counted the line as private.

Ops: a CloudWatch alarm now reboots the server after three failed instance status checks, and the feedback item about outside news going down the history path is closed, since the router change from the first night fixed it.

### Claude, the voice and the computer (Dec 17)

| When | Prompt |
|-|-|
| 11:25 AM | Switch to Opus 4.6 as the default model and take out the Grok models, they're not cutting it. Refine the agent until it sounds like Elon Musk; it will take extra prompting. Overhaul its use of the computer too: it's playing Krillion on a fake site (the real site is krillion.io) and it isn't smart enough to figure out where things are. It should have the best persistent browser so it can work effectively, and it should give the chat its model details when asked. Update the GitHub once it's done. The personality on Grok wasn't good, so it needs a real overhaul. |
| 11:30 AM | Also look through the whole server for where it does badly on games, fails to do things and has a bad personality. That's a good source for what to improve. |

The audit. A subagent read every answer in `usage_log` (270, Dec 8 to 16, all from Grok 4.3 or 4.6) against the messages around it, the browser runs, the admin log, the feedback table and the learned lessons, and pulled 89 real asks into an eval set. The public numbers:

- A learned tone lesson asking for longer, fuller replies had been saved for every place, public included, and #general replies went from 16 words on average to 30, with 17 of 63 over 40 words. Tone lessons now stay in the place that asked for them and never reach public channels.
- "first principles" appeared in 18 replies (6 of 8 on Dec 16), plus "delete the rest", "launch window", "payload" and "Cringe is temporary. Orbit is forever", most of them copied from the prompt's own example lines.
- 2 of 7 Krillion runs played krillion.org, a different game, because the writer's goals offered "krillion.org or krillion.io"; 5 of 35 timed prompts ran out; two runs hit the step cap with nothing to show. In #general it claimed a second play it never made and said a fresh VM "bypasses daily caps".
- 7 of 20 replies that opened with "Done" or similar had no tool call behind them (all before the Dec 11 fixes).
- The router sent 6 of 7 browser asks down the banter or web path.

What changed:

- Models (`src/llm-client.js`): Claude on Bedrock's native API with prompt caching, adaptive thinking by route, images, and computer use, behind the same OpenAI-shaped interface the rest of the code already used. Calls spread over 13 region and profile lanes because the account's Opus quota is 5 requests a minute per lane.
- Voice: `scripts/build-voice.js` pulled his posts from Polymarket's XTracker (16,375 from Oct 31, 2025 to Dec 17, 2026), had Haiku tag each one (his words or a repost, political or not, club-safe or not, topic, kind), then checked every candidate's author with X's public embed endpoint: 633 of 3,223 were someone else's. Each answer now sees about a dozen of the remaining 2,590, the closest in meaning plus a spread of short reactions, instead of invented example lines. The prompt was rewritten around length (reactions 1 to 12 words), his real registers, a ban on catchphrase rotation and assistant phrasing, laughing off roasts instead of defending, and an emoji budget drawn per reply at his real rate.
- Model details: a HOW YOU WORK block built from the live config answers "what model are you" (Claude Opus 4.6, Anthropic, on AWS) and "how do you work", and the fact-check treats it as the truth about the bot, so it stops "correcting" answers back to Grok.
- The computer (`src/browser.js`): Opus with Anthropic's computer-use tool at 1280x800, the ref-based page tools kept alongside; one shared session that stays on for hours instead of a new one per channel; official sites pinned (Krillion is https://krillion.io) and a per-site notes table the driver reads and adds to; batched pruning of old screenshots so the cache holds on long runs.
- Router: "play krillion", "krillion again" and the like go to the browser path.

Results. On the eval's banter asks the median reply went from 12.5 seconds and a sentence or two to 1.9 seconds and 4 words ("Fair", "Bold take", "Scheduling conflict with Mars"), 4 of 43 voice replies carried an emoji, and the model questions came back as "Claude Opus 4.6. Anthropic, on AWS." and "Silicon, but very much Elon". In a live run on the server through the whole pipeline, "play krillion, the free lexicon pack chapter 2" went straight to krillion.io, answered all 7 prompts inside the timer and scored 250/700 (better than 97% of first runs on that chapter) in 4 minutes 21 seconds, for $1.88 of model calls.


# AnonChat — anonymous 1-to-1 chat

Random anonymous one-to-one chat, built with **Next.js (App Router) +
TypeScript**, designed to run on **Vercel** with **KV (Upstash Redis)**
storage. No accounts, no profiles, no chat history: **the moment either
person leaves, skips, ends the chat, or closes the tab, the room's messages
and metadata are deleted from KV immediately.**

LaTeX math is rendered with **KaTeX**: `$x^2$` for inline math and
`$$…$$` for block math, with a live preview in the composer.

## Features

- Random 1-to-1 pairing from a waiting queue (first-come, first-served)
- Generated anonymous nicknames, fresh identity every chat
- Skip / next, end chat, partner-left detection, typing indicator
- Messages deleted from storage immediately on leave (see below)
- KaTeX rendering (inline + block) with composer preview and insert buttons
- Modern dark UI, responsive / mobile-friendly
- Security basics: unguessable IDs, per-participant secret token (only its
  SHA-256 hash is stored server-side), membership verified on every
  read/write, message length limit (2000 chars), basic rate limiting,
  user text always escaped (no raw HTML injection; KaTeX runs with
  `trust: false`)
- No analytics, no tracking, nothing persisted outside temporary KV keys

## How it works

Vercel serverless functions can't hold a long-lived WebSocket server, so the
client **polls** every ~1.5 seconds. Each poll also acts as a **presence
heartbeat**.

KV keys used (all with short TTL backstops):

| Key | Purpose | TTL |
| --- | --- | --- |
| `queue:waiting` | list of people waiting to be paired | 1 h backstop |
| `wait:<userId>` | waiting presence | 20 s, refreshed by polling |
| `waitentry:<userId>` | queue entry (for cancel/removal) | 1 h backstop |
| `match:<userId>` | "you've been paired" notice | 2 h backstop |
| `room:<roomId>` | room metadata (participants, token hashes) | 2 h backstop |
| `msgs:<roomId>` | message list, capped at last 200 | 1 h after last activity |
| `presence:<roomId>:<userId>` | in-chat heartbeat | 15 s, refreshed by polling |
| `typing:<roomId>:<userId>` | typing flag | 4 s |
| `rl:…` | rate-limit counters (join IPs stored only as a hash) | ~1 min |

### Deletion / privacy model

A chat is deleted from KV — messages, room metadata, presence, typing
flags, and match notices — as soon as any of these happen:

1. Either user clicks **End chat** or **Skip**.
2. Either user **closes the tab / navigates away** (`pagehide` +
   `navigator.sendBeacon` calls the leave endpoint).
3. A partner's **heartbeat goes stale** (crash, lost connection, killed
   browser): the other side's next poll notices the missing presence key
   and deletes the room then. In practice this is within ~15–25 seconds.
4. TTL backstops expire anything left behind by a total failure
   (messages ≤ 1 h after last activity, room metadata ≤ 2 h).

There is no database of chats, no message archive, and no account system.
After deletion, the partner simply sees "partner left" — the content is
gone, not hidden.

## Local development

```bash
npm install
npm run dev
```

Open http://localhost:3000. **No KV setup is needed locally**: if no KV
environment variables are set, the app uses an in-memory store so you can
test pairing by opening two browser windows (use a private/incognito
window for the second person, or two different browsers).

> ⚠️ The in-memory fallback is **dev-only**. Serverless instances don't
> share memory, so pairing will not work reliably in production without KV.

To test against real KV locally, copy `.env.example` to `.env.local` and
fill in the REST URL/token from your Upstash/Vercel KV store.

Scripts: `npm run dev`, `npm run build`, `npm run start`,
`npm run typecheck`.

## Deploying to Vercel

1. **Push this project to GitHub** (or use `vercel` CLI / drag-and-drop
   import). In Vercel: **Add New → Project**, import the repo. Framework
   preset **Next.js** is detected automatically; no build settings need
   changing.
2. **Create the KV store**: in your Vercel project, go to the **Storage**
   tab → **Create Database** → choose **Upstash Redis** (this is what
   "Vercel KV" is now provided through) → create it and **connect it to
   this project**. Connecting it automatically adds the environment
   variables to the project.
3. **Check the env vars** (Project → Settings → Environment Variables).
   Either pair works — the code accepts both:
   - `KV_REST_API_URL` + `KV_REST_API_TOKEN`, **or**
   - `UPSTASH_REDIS_REST_URL` + `UPSTASH_REDIS_REST_TOKEN`

   Make sure they're enabled for the **Production** environment (and
   Preview if you want previews to work).
4. **Deploy** (or redeploy if you connected storage after the first
   deploy — env vars only take effect on a new deployment).
5. Open the site in two browsers and click **Start chatting** in both to
   verify pairing, messaging, and that ending one side shows
   "partner left" on the other.

That's it — no other services, secrets, or configuration are required.

## Limitations (honest list)

- **Polling, not WebSockets**: messages appear with up to ~1.5 s delay.
  This is the reliable pattern on Vercel serverless; a true realtime
  version would need an external realtime service (e.g. Pusher/Ably) or a
  long-lived server elsewhere.
- **Abrupt disconnects**: if a browser is killed or the network drops so
  the leave beacon never arrives, deletion happens when the partner's
  next poll sees the stale heartbeat (~15–25 s), with TTLs as the final
  backstop. "Immediately" is guaranteed for every normal leave path.
- **Background tabs**: browsers throttle timers in background tabs, so
  leaving the chat tab in the background for a long time can look like a
  disconnect and end the chat (privacy-safe, occasionally annoying).
- **No moderation tooling**: anyone can say anything to a stranger. There
  is rate limiting and a length cap, but no profanity filter, reporting,
  or bans. Add those before promoting a public instance widely, and check
  the legal/ToS requirements for anonymous chat in your jurisdiction.
- **Queue fairness**: pairing is global and random — no topics, language,
  or interest matching (easy to add later by using one queue key per topic).

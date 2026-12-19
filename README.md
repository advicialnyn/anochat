# AnonChat — anonymous 1-to-1 chat

Random anonymous one-to-one chat, built with **Next.js (App Router) +
TypeScript**, designed to run on **Vercel** with **KV (Upstash Redis)**
storage. No accounts, no profiles, no chat history: **when one person
leaves, skips, ends the chat, or closes the tab, the chat is deleted from
their side immediately, while the other person keeps a read-only copy of
the history. The moment both people have left, the room's messages and
metadata are deleted from KV.**

LaTeX math is rendered with **KaTeX**: `$x^2$` for inline math and
`$$…$$` for block math, with a live preview in the composer.

## Features

- Random 1-to-1 pairing from a waiting queue (first-come, first-served)
- Generated anonymous nicknames, fresh identity every chat
- Skip / next, end chat, partner-left detection, typing indicator
- Deleted from the leaver's side immediately; partner keeps read-only
  history until they leave too, then it is wiped from storage (see below)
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
| `match:<userId>` | "you've been paired" notice | 1 h backstop |
| `room:<roomId>` | room metadata (participants, token hashes) | 1 h, refreshed while someone is viewing |
| `msgs:<roomId>` | message list, capped at last 200 | 1 h, refreshed while someone is viewing |
| `left:<roomId>:<userId>` | "this participant has left" marker | 1 h, refreshed while partner views |
| `presence:<roomId>:<userId>` | in-chat heartbeat | 15 s, refreshed by polling |
| `typing:<roomId>:<userId>` | typing flag | 4 s |
| `rl:…` | rate-limit counters (join IPs stored only as a hash) | ~1 min |

### Deletion / privacy model

Leaving is per-person, and deletion from the server happens when **both**
people have left:

1. One user clicks **End chat** / **Skip**, or **closes the tab**
   (`pagehide` + `navigator.sendBeacon` calls the leave endpoint): they are
   marked as left and immediately lose all access — their token can no
   longer read or write the chat. The chat is deleted from their side.
   A skipper goes straight into a new pairing; the old room is independent.
2. The person who remains keeps the **full history in a read-only state**
   ("partner left"). They cannot send new messages, but they can read the
   chat for as long as they stay on the page.
3. When that remaining person also leaves — **Find someone new**, **Leave
   & delete**, or closing the tab — the room is deleted from KV
   immediately: messages, room metadata, presence, typing flags, left
   markers, and match notices.
4. A partner's **heartbeat going stale** (crash, lost connection, killed
   browser) counts as that partner leaving: the other side's next poll
   marks them left within ~15–25 seconds and switches to the read-only
   history. If both sides vanish, the second stale detection (or the TTL
   backstop) removes the room.
5. TTL backstops expire anything abandoned: while at least one participant
   keeps viewing, the history TTL is refreshed by polling; once nobody is
   viewing any more, messages and metadata expire within **1 hour** of the
   last activity/poll. That is the maximum retention.

There is no database of chats, no message archive, and no account system.
Once both people have left, the content is gone from KV, not hidden.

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
   verify pairing and messaging. End the chat on one side: that side loses
   the chat, the other side keeps a read-only history. Leave on the second
   side too and the conversation is deleted from KV.

That's it — no other services, secrets, or configuration are required.

## Limitations (honest list)

- **Polling, not WebSockets**: messages appear with up to ~1.5 s delay.
  This is the reliable pattern on Vercel serverless; a true realtime
  version would need an external realtime service (e.g. Pusher/Ably) or a
  long-lived server elsewhere.
- **Abrupt disconnects**: if a browser is killed or the network drops so
  the leave beacon never arrives, that person is marked as left when the
  partner's next poll sees the stale heartbeat (~15–25 s). If nobody is
  left viewing, TTLs remove the room within 1 hour. Deletion from the
  server is immediate once both sides have left by any normal path.
- **Background tabs**: browsers throttle timers in background tabs, so
  leaving the chat tab in the background for a long time can look like a
  disconnect: that person is marked as left and loses access, while the
  partner keeps the read-only history until they leave.
- **No moderation tooling**: anyone can say anything to a stranger. There
  is rate limiting and a length cap, but no profanity filter, reporting,
  or bans. Add those before promoting a public instance widely, and check
  the legal/ToS requirements for anonymous chat in your jurisdiction.
- **Queue fairness**: pairing is global and random — no topics, language,
  or interest matching (easy to add later by using one queue key per topic).

import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { getStore } from "./store";

/* --------------------------------- Tuning --------------------------------- */

export const MAX_MESSAGE_LENGTH = 2000;
export const MAX_STORED_MESSAGES = 200;
const QUEUE_KEY = "queue:waiting";
const QUEUE_TTL = 3600; // backstop only; entries are validated by presence
const WAIT_PRESENCE_TTL = 20; // seconds; refreshed by wait polling
// A room is deleted the moment BOTH participants have left. Until then the
// remaining participant keeps a read-only history, refreshed by their
// polling; if nobody polls any more, everything expires within this TTL.
const HISTORY_TTL = 3600; // 1 h after last activity/poll (backstop)
const ROOM_TTL = HISTORY_TTL;
const MESSAGES_TTL = HISTORY_TTL;
const PRESENCE_TTL = 15; // seconds; refreshed by chat polling heartbeat
const MATCH_GRACE_MS = 25_000; // time for a matched partner to arrive
const TYPING_TTL = 4;

/* ---------------------------------- Types --------------------------------- */

export interface Participant {
  userId: string;
  nickname: string;
  tokenHash: string;
}

interface Room {
  id: string;
  createdAt: number;
  participants: [Participant, Participant];
}

interface QueueEntry extends Participant {
  queuedAt: number;
}

interface MatchNotice {
  roomId: string;
  yourNickname: string;
  partnerNickname: string;
  tokenHash: string;
}

export interface ChatMessage {
  id: string;
  senderId: string;
  nickname: string;
  text: string;
  ts: number;
}

export interface Identity {
  userId: string;
  token: string;
  nickname: string;
}

export type JoinResult =
  | ({ status: "waiting" } & Identity)
  | ({ status: "matched"; roomId: string; partnerNickname: string } & Identity);

/* --------------------------------- Helpers -------------------------------- */

const ADJECTIVES = [
  "Quiet", "Cosmic", "Velvet", "Amber", "Lunar", "Silent", "Golden",
  "Misty", "Crimson", "Gentle", "Electric", "Hidden", "Wandering",
  "Paper", "Neon", "Calm", "Brave", "Curious", "Midnight", "Solar",
];
const ANIMALS = [
  "Fox", "Owl", "Panda", "Koala", "Wolf", "Lynx", "Otter", "Raven",
  "Tiger", "Falcon", "Badger", "Moose", "Heron", "Viper", "Bison",
  "Crane", "Lemur", "Orca", "Finch", "Yak",
];

function makeNickname(): string {
  const pick = (arr: string[]) => arr[Math.floor(Math.random() * arr.length)];
  const num = Math.floor(100 + Math.random() * 900);
  return `${pick(ADJECTIVES)} ${pick(ANIMALS)} ${num}`;
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function tokenMatches(token: string, expectedHash: string): boolean {
  const actual = Buffer.from(hashToken(token));
  const expected = Buffer.from(expectedHash);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

const roomKey = (roomId: string) => `room:${roomId}`;
const messagesKey = (roomId: string) => `msgs:${roomId}`;
const presenceKey = (roomId: string, userId: string) =>
  `presence:${roomId}:${userId}`;
const typingKey = (roomId: string, userId: string) =>
  `typing:${roomId}:${userId}`;
// Per-participant "has left" marker. Separate keys (rather than a flag in
// the room JSON) make simultaneous leaves race-safe: each side sets its own
// marker, then checks the partner's — whoever checks second sees both.
const leftKey = (roomId: string, userId: string) =>
  `left:${roomId}:${userId}`;
const matchKey = (userId: string) => `match:${userId}`;
const waitKey = (userId: string) => `wait:${userId}`;
const waitEntryKey = (userId: string) => `waitentry:${userId}`;

async function loadRoom(roomId: string): Promise<Room | null> {
  if (!/^[a-zA-Z0-9-]{8,64}$/.test(roomId)) return null;
  const raw = await getStore().get(roomKey(roomId));
  if (!raw) return null;
  try {
    return JSON.parse(raw) as Room;
  } catch {
    return null;
  }
}

function authenticate(
  room: Room,
  userId: string,
  token: string,
): { me: Participant; partner: Participant } | null {
  const me = room.participants.find((p) => p.userId === userId);
  if (!me || !tokenMatches(token, me.tokenHash)) return null;
  const partner = room.participants.find((p) => p.userId !== userId)!;
  return { me, partner };
}

/**
 * Delete EVERYTHING about a room from KV: messages, metadata, presence,
 * typing flags, left markers and match notices. Called only once BOTH
 * participants have left (or been detected as gone).
 */
export async function deleteRoom(room: Room): Promise<void> {
  const store = getStore();
  const keys = [roomKey(room.id), messagesKey(room.id)];
  for (const p of room.participants) {
    keys.push(
      presenceKey(room.id, p.userId),
      typingKey(room.id, p.userId),
      leftKey(room.id, p.userId),
      matchKey(p.userId),
    );
  }
  await store.del(...keys);
}

const hasLeft = (roomId: string, userId: string) =>
  getStore().exists(leftKey(roomId, userId));

/**
 * Mark one participant as left: they lose all access to the chat, but the
 * partner keeps a read-only history. If the partner has already left too,
 * the whole room is deleted from KV immediately.
 */
async function markLeft(room: Room, userId: string): Promise<void> {
  const store = getStore();
  const partner = room.participants.find((p) => p.userId !== userId)!;
  await store.set(leftKey(room.id, userId), "1", HISTORY_TTL);
  // The leaver's presence/typing/match notice go now; their token no longer
  // grants any read or write (checked via the left marker everywhere).
  await store.del(
    presenceKey(room.id, userId),
    typingKey(room.id, userId),
    matchKey(userId),
  );
  if (await hasLeft(room.id, partner.userId)) {
    await deleteRoom(room);
    return;
  }
  // Partner remains: keep the history alive for them (TTL backstop only).
  await store.expire(roomKey(room.id), ROOM_TTL);
  await store.expire(messagesKey(room.id), MESSAGES_TTL);
}

/**
 * Authenticate AND require that this participant has not left. A user who
 * left/skipped gets nothing back — the chat is deleted from their side.
 */
async function authenticateActive(
  room: Room,
  userId: string,
  token: string,
): Promise<{ me: Participant; partner: Participant } | null> {
  const auth = authenticate(room, userId, token);
  if (!auth) return null;
  if (await hasLeft(room.id, userId)) return null;
  return auth;
}

/* -------------------------------- Rate limit ------------------------------- */

export async function rateLimit(
  bucket: string,
  limit: number,
): Promise<boolean> {
  const window = Math.floor(Date.now() / 60_000);
  const count = await getStore().incr(`rl:${bucket}:${window}`, 70);
  return count <= limit;
}

export function hashIp(ip: string): string {
  return createHash("sha256").update(ip).digest("hex").slice(0, 24);
}

/* ---------------------------------- Joining -------------------------------- */

export async function joinQueue(): Promise<JoinResult> {
  const store = getStore();
  const userId = randomUUID();
  const token = randomBytes(32).toString("base64url");
  const me: Participant = {
    userId,
    nickname: makeNickname(),
    tokenHash: hashToken(token),
  };

  // Try to claim a waiting partner. LPOP is atomic, so two simultaneous
  // joiners can never claim the same person. Stale entries (tab closed
  // while waiting) are discarded via their missing presence key.
  for (let attempt = 0; attempt < 8; attempt++) {
    const raw = await store.lpop(QUEUE_KEY);
    if (!raw) break;
    let candidate: QueueEntry;
    try {
      candidate = JSON.parse(raw) as QueueEntry;
    } catch {
      continue;
    }
    if (candidate.userId === userId) continue;
    const stillWaiting = await store.exists(waitKey(candidate.userId));
    if (!stillWaiting) {
      await store.del(waitEntryKey(candidate.userId));
      continue;
    }

    const room: Room = {
      id: randomUUID(),
      createdAt: Date.now(),
      participants: [
        {
          userId: candidate.userId,
          nickname: candidate.nickname,
          tokenHash: candidate.tokenHash,
        },
        me,
      ],
    };
    await store.set(roomKey(room.id), JSON.stringify(room), ROOM_TTL);
    // Presence for both, so the waiting partner has a grace window to
    // notice the match and start heartbeating.
    await store.set(
      presenceKey(room.id, candidate.userId),
      "1",
      Math.ceil(MATCH_GRACE_MS / 1000),
    );
    await store.set(
      presenceKey(room.id, userId),
      "1",
      Math.ceil(MATCH_GRACE_MS / 1000),
    );
    const notice: MatchNotice = {
      roomId: room.id,
      yourNickname: candidate.nickname,
      partnerNickname: me.nickname,
      tokenHash: candidate.tokenHash,
    };
    await store.set(matchKey(candidate.userId), JSON.stringify(notice), ROOM_TTL);
    await store.del(waitKey(candidate.userId), waitEntryKey(candidate.userId));

    return {
      status: "matched",
      roomId: room.id,
      partnerNickname: candidate.nickname,
      userId,
      token,
      nickname: me.nickname,
    };
  }

  // Nobody waiting — enqueue ourselves.
  const entry: QueueEntry = { ...me, queuedAt: Date.now() };
  const entryJson = JSON.stringify(entry);
  await store.rpush(QUEUE_KEY, entryJson);
  await store.expire(QUEUE_KEY, QUEUE_TTL);
  await store.set(waitKey(userId), "1", WAIT_PRESENCE_TTL);
  await store.set(waitEntryKey(userId), entryJson, QUEUE_TTL);

  return { status: "waiting", userId, token, nickname: me.nickname };
}

export type WaitResult =
  | { status: "waiting" }
  | { status: "matched"; roomId: string; partnerNickname: string }
  | { status: "expired" }
  | { status: "unauthorized" };

export async function checkWait(
  userId: string,
  token: string,
): Promise<WaitResult> {
  const store = getStore();

  const matchRaw = await store.get(matchKey(userId));
  if (matchRaw) {
    const notice = JSON.parse(matchRaw) as MatchNotice;
    if (!tokenMatches(token, notice.tokenHash))
      return { status: "unauthorized" };
    // Already marked left (e.g. heartbeat went stale before we noticed the
    // match): no resurrecting presence or access.
    if (await hasLeft(notice.roomId, userId)) return { status: "expired" };
    // Heartbeat presence so the partner does not think we vanished.
    await store.set(presenceKey(notice.roomId, userId), "1", PRESENCE_TTL);
    return {
      status: "matched",
      roomId: notice.roomId,
      partnerNickname: notice.partnerNickname,
    };
  }

  const entryRaw = await store.get(waitEntryKey(userId));
  if (!entryRaw) return { status: "expired" };
  const entry = JSON.parse(entryRaw) as QueueEntry;
  if (!tokenMatches(token, entry.tokenHash))
    return { status: "unauthorized" };
  await store.set(waitKey(userId), "1", WAIT_PRESENCE_TTL);
  await store.expire(waitEntryKey(userId), QUEUE_TTL);
  return { status: "waiting" };
}

export async function cancelWait(
  userId: string,
  token: string,
): Promise<void> {
  const store = getStore();
  const matchRaw = await store.get(matchKey(userId));
  if (matchRaw) {
    const notice = JSON.parse(matchRaw) as MatchNotice;
    if (tokenMatches(token, notice.tokenHash)) {
      await leaveRoom(notice.roomId, userId, token);
    }
    return;
  }
  const entryRaw = await store.get(waitEntryKey(userId));
  if (!entryRaw) return;
  const entry = JSON.parse(entryRaw) as QueueEntry;
  if (!tokenMatches(token, entry.tokenHash)) return;
  await store.lrem(QUEUE_KEY, entryRaw);
  await store.del(waitKey(userId), waitEntryKey(userId));
}

/* ---------------------------------- Chatting ------------------------------- */

export type RoomState =
  | { status: "ok"; messages: ChatMessage[]; partnerTyping: boolean }
  // Partner left/skipped/vanished: history stays readable for the person
  // who remains, but sending is closed. Deleted once they leave too.
  | { status: "partner-left"; messages: ChatMessage[]; partnerTyping: false }
  | { status: "ended" }
  | { status: "unauthorized" };

export async function getRoomState(
  roomId: string,
  userId: string,
  token: string,
  afterId: string | null,
): Promise<RoomState> {
  const store = getStore();
  const room = await loadRoom(roomId);
  if (!room) return { status: "ended" };
  const auth = await authenticateActive(room, userId, token);
  if (!auth) return { status: "unauthorized" };

  // Heartbeat: this poll is our presence signal.
  await store.set(presenceKey(roomId, userId), "1", PRESENCE_TTL);
  // While someone is still here viewing, keep the history from expiring
  // under them; the TTL is only a backstop for abandoned rooms.
  await store.expire(roomKey(roomId), ROOM_TTL);
  await store.expire(messagesKey(roomId), MESSAGES_TTL);

  let partnerLeft = await hasLeft(roomId, auth.partner.userId);
  if (!partnerLeft) {
    const partnerPresent = await store.exists(
      presenceKey(roomId, auth.partner.userId),
    );
    if (!partnerPresent && Date.now() - room.createdAt > MATCH_GRACE_MS) {
      // Partner closed the tab / lost connection without leaving cleanly.
      // Mark THEM left (they lose access); we keep the read-only history.
      await markLeft(room, auth.partner.userId);
      partnerLeft = true;
    }
  } else {
    // Keep the partner's left marker alive as long as we are viewing, so
    // the read-only state (and their loss of access) cannot lapse.
    await store.expire(leftKey(roomId, auth.partner.userId), HISTORY_TTL);
  }

  const rawMessages = await store.lrange(messagesKey(roomId));
  const all = rawMessages
    .map((raw) => {
      try {
        return JSON.parse(raw) as ChatMessage;
      } catch {
        return null;
      }
    })
    .filter((m): m is ChatMessage => m !== null);

  let messages = all;
  if (afterId) {
    const idx = all.findIndex((m) => m.id === afterId);
    if (idx >= 0) messages = all.slice(idx + 1);
  }

  if (partnerLeft) {
    return { status: "partner-left", messages, partnerTyping: false };
  }
  const partnerTyping = await store.exists(
    typingKey(roomId, auth.partner.userId),
  );
  return { status: "ok", messages, partnerTyping };
}

export async function sendMessage(
  roomId: string,
  userId: string,
  token: string,
  text: string,
): Promise<
  ChatMessage | "ended" | "partner-left" | "unauthorized" | "rate-limited"
> {
  const store = getStore();
  const room = await loadRoom(roomId);
  if (!room) return "ended";
  const auth = await authenticateActive(room, userId, token);
  if (!auth) return "unauthorized";
  // Read-only once the partner has left (or vanished): no new messages.
  if (await hasLeft(roomId, auth.partner.userId)) return "partner-left";
  const partnerPresent = await store.exists(
    presenceKey(roomId, auth.partner.userId),
  );
  if (!partnerPresent && Date.now() - room.createdAt > MATCH_GRACE_MS) {
    await markLeft(room, auth.partner.userId);
    return "partner-left";
  }
  if (!(await rateLimit(`msg:${userId}`, 30))) return "rate-limited";

  const message: ChatMessage = {
    id: randomUUID(),
    senderId: userId,
    nickname: auth.me.nickname,
    text,
    ts: Date.now(),
  };
  await store.rpush(messagesKey(roomId), JSON.stringify(message));
  await store.ltrim(messagesKey(roomId), -MAX_STORED_MESSAGES, -1);
  await store.expire(messagesKey(roomId), MESSAGES_TTL);
  await store.expire(roomKey(roomId), ROOM_TTL);
  await store.set(presenceKey(roomId, userId), "1", PRESENCE_TTL);
  await store.del(typingKey(roomId, userId));
  return message;
}

export async function setTyping(
  roomId: string,
  userId: string,
  token: string,
): Promise<void> {
  const room = await loadRoom(roomId);
  if (!room) return;
  const auth = await authenticateActive(room, userId, token);
  if (!auth || (await hasLeft(roomId, auth.partner.userId))) return;
  await getStore().set(typingKey(roomId, userId), "1", TYPING_TTL);
}

/**
 * Leave a room (end / skip / tab close). The leaver immediately loses all
 * access — the chat is deleted from their side. The partner keeps the
 * read-only history until they also leave; the moment BOTH have left, the
 * room's messages and metadata are deleted from KV. Idempotent.
 */
export async function leaveRoom(
  roomId: string,
  userId: string,
  token: string,
): Promise<void> {
  const room = await loadRoom(roomId);
  if (!room) return;
  const auth = authenticate(room, userId, token);
  if (!auth) return;
  // markLeft also handles the already-left case: it re-checks whether the
  // partner has left too and deletes the room if so.
  await markLeft(room, userId);
}

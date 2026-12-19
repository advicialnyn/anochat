import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { getStore } from "./store";

/* --------------------------------- Tuning --------------------------------- */

export const MAX_MESSAGE_LENGTH = 2000;
export const MAX_STORED_MESSAGES = 200;
const QUEUE_KEY = "queue:waiting";
const QUEUE_TTL = 3600; // backstop only; entries are validated by presence
const WAIT_PRESENCE_TTL = 20; // seconds; refreshed by wait polling
const ROOM_TTL = 2 * 3600; // backstop; rooms are deleted on leave
const MESSAGES_TTL = 3600; // backstop after last activity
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
 * typing flags and match notices. Called the moment either side leaves,
 * skips, ends the chat, or is detected as gone.
 */
export async function deleteRoom(room: Room): Promise<void> {
  const store = getStore();
  const keys = [roomKey(room.id), messagesKey(room.id)];
  for (const p of room.participants) {
    keys.push(
      presenceKey(room.id, p.userId),
      typingKey(room.id, p.userId),
      matchKey(p.userId),
    );
  }
  await store.del(...keys);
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
  const auth = authenticate(room, userId, token);
  if (!auth) return { status: "unauthorized" };

  // Heartbeat: this poll is our presence signal.
  await store.set(presenceKey(roomId, userId), "1", PRESENCE_TTL);

  const partnerPresent = await store.exists(
    presenceKey(roomId, auth.partner.userId),
  );
  if (!partnerPresent && Date.now() - room.createdAt > MATCH_GRACE_MS) {
    // Partner closed the tab / lost connection without leaving cleanly.
    // Delete the whole chat right now rather than waiting for TTLs.
    await deleteRoom(room);
    return { status: "ended" };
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
): Promise<ChatMessage | "ended" | "unauthorized" | "rate-limited"> {
  const store = getStore();
  const room = await loadRoom(roomId);
  if (!room) return "ended";
  const auth = authenticate(room, userId, token);
  if (!auth) return "unauthorized";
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
  if (!room || !authenticate(room, userId, token)) return;
  await getStore().set(typingKey(roomId, userId), "1", TYPING_TTL);
}

/**
 * Leave a room: verify membership, then delete messages + metadata from KV
 * immediately. Idempotent — leaving an already-deleted room is fine.
 */
export async function leaveRoom(
  roomId: string,
  userId: string,
  token: string,
): Promise<void> {
  const room = await loadRoom(roomId);
  if (!room) return;
  if (!authenticate(room, userId, token)) return;
  await deleteRoom(room);
}

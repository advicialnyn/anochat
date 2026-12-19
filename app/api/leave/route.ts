import { cancelWait, leaveRoom } from "@/lib/chat";
import { json } from "@/lib/http";

export const dynamic = "force-dynamic";

/**
 * Leave endpoint. Credentials travel in the JSON body (not headers) so the
 * browser can call this with navigator.sendBeacon() on tab close
 * (pagehide), which cannot set custom headers.
 * Leaving deletes the chat from the leaver's side immediately; the partner
 * keeps a read-only history until they also leave, at which point the
 * room's messages and metadata are deleted from KV.
 */
export async function POST(req: Request) {
  let body: { roomId?: string; userId?: string; token?: string };
  try {
    body = await req.json();
  } catch {
    return json({ error: "Invalid body" }, 400);
  }
  const { roomId, userId, token } = body;
  if (!userId || !token) return json({ error: "Missing credentials" }, 401);

  if (roomId) await leaveRoom(roomId, userId, token);
  else await cancelWait(userId, token);
  return json({ ok: true });
}

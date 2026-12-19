import { getRoomState } from "@/lib/chat";
import { credentials, json } from "@/lib/http";

export const dynamic = "force-dynamic";

/** Poll endpoint: new messages + partner typing. Also the presence heartbeat. */
export async function GET(
  req: Request,
  { params }: { params: Promise<{ roomId: string }> },
) {
  const { roomId } = await params;
  const { userId, token } = credentials(req);
  if (!userId || !token) return json({ error: "Missing credentials" }, 401);
  const after = new URL(req.url).searchParams.get("after");
  const state = await getRoomState(roomId, userId, token, after);
  if (state.status === "unauthorized")
    return json({ error: "Unauthorized" }, 401);
  return json(state);
}

import { setTyping } from "@/lib/chat";
import { credentials, json } from "@/lib/http";

export const dynamic = "force-dynamic";

export async function POST(
  req: Request,
  { params }: { params: Promise<{ roomId: string }> },
) {
  const { roomId } = await params;
  const { userId, token } = credentials(req);
  if (!userId || !token) return json({ error: "Missing credentials" }, 401);
  await setTyping(roomId, userId, token);
  return json({ ok: true });
}

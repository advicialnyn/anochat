import { MAX_MESSAGE_LENGTH, sendMessage } from "@/lib/chat";
import { credentials, json } from "@/lib/http";

export const dynamic = "force-dynamic";

export async function POST(
  req: Request,
  { params }: { params: Promise<{ roomId: string }> },
) {
  const { roomId } = await params;
  const { userId, token } = credentials(req);
  if (!userId || !token) return json({ error: "Missing credentials" }, 401);

  let body: { text?: unknown };
  try {
    body = await req.json();
  } catch {
    return json({ error: "Invalid body" }, 400);
  }
  const text = typeof body.text === "string" ? body.text.trim() : "";
  if (!text) return json({ error: "Message is empty" }, 400);
  if (text.length > MAX_MESSAGE_LENGTH)
    return json(
      { error: `Message too long (max ${MAX_MESSAGE_LENGTH} characters)` },
      400,
    );

  const result = await sendMessage(roomId, userId, token, text);
  if (result === "unauthorized") return json({ error: "Unauthorized" }, 401);
  if (result === "partner-left")
    return json({ status: "partner-left" }, 410);
  if (result === "ended") return json({ status: "ended" }, 410);
  if (result === "rate-limited")
    return json({ error: "Slow down a little." }, 429);
  return json({ message: result });
}

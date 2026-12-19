import { checkWait } from "@/lib/chat";
import { credentials, json } from "@/lib/http";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const { userId, token } = credentials(req);
  if (!userId || !token) return json({ error: "Missing credentials" }, 401);
  const result = await checkWait(userId, token);
  if (result.status === "unauthorized")
    return json({ error: "Unauthorized" }, 401);
  return json(result);
}

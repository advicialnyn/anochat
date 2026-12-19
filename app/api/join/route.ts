import { hashIp, joinQueue, rateLimit } from "@/lib/chat";
import { clientIp, json } from "@/lib/http";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  // Basic abuse guard. Only a hash of the IP is stored, for ~1 minute.
  if (!(await rateLimit(`join:${hashIp(clientIp(req))}`, 30))) {
    return json({ error: "Too many attempts, slow down." }, 429);
  }
  const result = await joinQueue();
  return json(result);
}

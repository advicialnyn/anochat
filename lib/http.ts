import { NextResponse } from "next/server";

export const json = (data: unknown, status = 200) =>
  NextResponse.json(data, {
    status,
    headers: { "Cache-Control": "no-store" },
  });

export function credentials(req: Request): { userId: string; token: string } {
  return {
    userId: req.headers.get("x-user-id") ?? "",
    token: req.headers.get("x-token") ?? "",
  };
}

export function clientIp(req: Request): string {
  const forwarded = req.headers.get("x-forwarded-for");
  return forwarded?.split(",")[0]?.trim() || "unknown";
}

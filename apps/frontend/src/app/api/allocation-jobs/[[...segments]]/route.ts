import { NextRequest, NextResponse } from "next/server";
import {
  getAuthHeader,
  getBackendUrl,
  readJson,
  serverNotReadyResponse,
  unauthorizedResponse,
} from "../../allocation/allocation-bff";

type Context = { params: Promise<{ segments?: string[] }> };

async function proxy(request: NextRequest, context: Context) {
  try {
    const { segments = [] } = await context.params;
    const [id, action] = segments;
    const validId = typeof id === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id);
    const valid = segments.length === 0 ||
      (validId && request.method === "GET" && segments.length === 1) ||
      (validId && request.method === "POST" && segments.length === 2 &&
        ["resume", "cancel-remaining", "reverse-all"].includes(action));
    if (!valid) return NextResponse.json({ message: "Not found" }, { status: 404 });
    const auth = await getAuthHeader();
    if (!auth) return unauthorizedResponse();
    const start = request.method === "POST" && segments.length === 0;
    const upstream = await fetch(`${getBackendUrl()}/allocation-jobs${segments.map((segment) => `/${segment}`).join("")}`, {
      method: request.method,
      headers: {
        ...auth,
        ...(start ? { "Content-Type": "application/json", "Idempotency-Key": request.headers.get("idempotency-key") ?? "" } : {}),
      },
      body: start ? JSON.stringify(await request.json()) : undefined,
      cache: "no-store",
    });
    const result = await readJson(upstream);
    return NextResponse.json(upstream.ok ? result : { message: "ดำเนินการกับงานแบ่งเงินไม่สำเร็จ" }, { status: upstream.status });
  } catch {
    return serverNotReadyResponse();
  }
}

export const GET = proxy;
export const POST = proxy;

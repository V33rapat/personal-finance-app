import { NextRequest, NextResponse } from "next/server";
import { getAuthHeader, getBackendUrl, readJson, serverNotReadyResponse, unauthorizedResponse } from "../../allocation/allocation-bff";

async function proxy(request: NextRequest, context: { params: Promise<{ segments: string[] }> }) {
  try {
    const { segments } = await context.params;
    const [id, command] = segments;
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id) ||
      !(request.method === "GET" && segments.length === 1 ||
        request.method === "POST" && segments.length === 2 && ["resume", "cancel-remaining", "reverse-all"].includes(command))) {
      return NextResponse.json({ message: "Not found" }, { status: 404 });
    }
    const auth = await getAuthHeader();
    if (!auth) return unauthorizedResponse();
    const response = await fetch(`${getBackendUrl()}/allocation-edit-jobs/${segments.join("/")}`, { method: request.method, headers: auth, cache: "no-store" });
    const result = await readJson(response);
    return NextResponse.json(response.ok ? result : { message: "ดำเนินการกับงานแก้ไขไม่สำเร็จ" }, { status: response.status });
  } catch {
    return serverNotReadyResponse();
  }
}
export const GET = proxy;
export const POST = proxy;

import { NextRequest, NextResponse } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAuthHeader } from "../../allocation/allocation-bff";
import { GET, POST } from "./route";

vi.mock("../../allocation/allocation-bff", () => ({
  getAuthHeader: vi.fn(),
  getBackendUrl: () => "http://backend.test",
  readJson: (response: Response) => response.json(),
  serverNotReadyResponse: () => NextResponse.json({}, { status: 503 }),
  unauthorizedResponse: () => NextResponse.json({}, { status: 401 }),
}));

const id = "58eeaec7-47d2-4711-a67c-82ce3f3e0f42";
const url = "http://app.test/api/allocation-edit-jobs";
const context = (...segments: string[]) => ({ params: Promise.resolve({ segments }) });
const upstream = vi.fn();

describe("allocation edit jobs BFF", () => {
  beforeEach(() => {
    upstream.mockReset();
    vi.stubGlobal("fetch", upstream);
    vi.mocked(getAuthHeader).mockResolvedValue({ Authorization: "Bearer test-token" });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("requires authentication and rejects invalid commands", async () => {
    vi.mocked(getAuthHeader).mockResolvedValue(null);
    expect((await GET(new NextRequest(url), context(id))).status).toBe(401);
    expect((await POST(new NextRequest(url, { method: "POST" }), context(id, "delete"))).status).toBe(404);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("proxies edit commands without exposing internal errors", async () => {
    upstream.mockResolvedValue(Response.json({ message: "internal-stack" }, { status: 409 }));
    const response = await POST(new NextRequest(url, { method: "POST" }), context(id, "reverse-all"));
    expect(upstream).toHaveBeenCalledWith(`http://backend.test/allocation-edit-jobs/${id}/reverse-all`, expect.objectContaining({ method: "POST" }));
    expect(response.status).toBe(409);
    expect(await response.text()).not.toContain("internal-stack");
  });
});

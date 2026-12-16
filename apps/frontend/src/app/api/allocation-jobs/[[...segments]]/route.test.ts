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
const url = "http://app.test/api/allocation-jobs";
const context = (...segments: string[]) => ({ params: Promise.resolve({ segments }) });
const upstream = vi.fn();

describe("allocation jobs BFF", () => {
  beforeEach(() => {
    upstream.mockReset();
    vi.stubGlobal("fetch", upstream);
    vi.mocked(getAuthHeader).mockResolvedValue({ Authorization: "Bearer test-token" });
  });

  afterEach(() => vi.unstubAllGlobals());

  it("requires authentication and rejects unknown paths without calling the backend", async () => {
    vi.mocked(getAuthHeader).mockResolvedValue(null);
    expect((await GET(new NextRequest(url), context())).status).toBe(401);
    expect((await POST(new NextRequest(url, { method: "POST" }), context(id, "delete"))).status).toBe(404);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("forwards the original idempotency key and returns the accepted job", async () => {
    upstream.mockResolvedValue(Response.json({ jobId: id }, { status: 202 }));
    const body = JSON.stringify({ amount: 100 });
    const response = await POST(new NextRequest(url, {
      method: "POST", body, headers: { "Idempotency-Key": "test-key" },
    }), context());
    expect(upstream).toHaveBeenCalledWith("http://backend.test/allocation-jobs", {
      method: "POST", body, cache: "no-store",
      headers: { Authorization: "Bearer test-token", "Content-Type": "application/json", "Idempotency-Key": "test-key" },
    });
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ jobId: id });
  });

  it("allows reversal but does not expose upstream error details", async () => {
    upstream.mockResolvedValue(Response.json({ message: "internal-stack" }, { status: 409 }));
    const response = await POST(new NextRequest(url, { method: "POST" }), context(id, "reverse-all"));
    expect(upstream).toHaveBeenCalledWith(`http://backend.test/allocation-jobs/${id}/reverse-all`, expect.objectContaining({ method: "POST", body: undefined }));
    expect(response.status).toBe(409);
    expect(await response.text()).not.toContain("internal-stack");
  });
});

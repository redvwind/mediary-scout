import { describe, expect, it, vi } from "vitest";
import { OpenListRapidClient } from "../src/openlist-rapid-client.js";
import { OpenListRapidFallback, type RapidCandidateFacts } from "../src/openlist-rapid-fallback.js";
import type { ResourceCandidate } from "../src/domain.js";

function candidate(): ResourceCandidate {
  return {
    id: "cand_1",
    snapshotId: "snap_1",
    index: 0,
    title: "低俗小说 (1994)",
    type: "share",
    source: "pansou",
    providerPayload: { url: "https://115.com/s/abc" },
  };
}

const facts: RapidCandidateFacts = {
  categoryDirectory: "Movies",
  showDirectory: "低俗小说 (1994) {tmdb-680}",
  fileName: "低俗小说 (1994) - 2160p.mkv",
};

function clientReturning(outcome: { ok: boolean; method: string; error?: string; name?: string }) {
  const calls: Array<Record<string, unknown>> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    calls.push({ path, ...body });
    if (path.endsWith("/seed/generate")) {
      return new Response(
        JSON.stringify({ code: 200, data: { artifacts: [{ seed_data: "seed", file_name: "f" }] } }),
        { status: 200 },
      );
    }
    return new Response(JSON.stringify({ code: 200, data: { results: [outcome] } }), { status: 200 });
  }) as unknown as typeof fetch;
  return new OpenListRapidClient({
    baseUrl: "http://127.0.0.1:2999",
    token: "tok",
    fetchImpl,
    sleep: async () => {},
  });
}

describe("OpenListRapidFallback", () => {
  it("does not claim a hit when the destination listing lacks the file", async () => {
    const fallback = new OpenListRapidFallback({
      client: clientReturning({ ok: true, method: "rapid_upload", name: facts.fileName }),
      resolveTarget: () => facts,
      listLanded: async () => [],
    });

    const result = await fallback.tryRapid({
      workflowRunId: "run",
      directoryId: "dir",
      candidate: candidate(),
    });

    expect(result).toBeNull();
  });

  it("reports the landed file ids when the listing confirms it", async () => {
    const fallback = new OpenListRapidFallback({
      client: clientReturning({ ok: true, method: "rapid_upload", name: facts.fileName }),
      resolveTarget: () => facts,
      listLanded: async () => [
        { id: "fid_a", name: facts.fileName, sizeBytes: 100 } as never,
        { id: "fid_other", name: "其他.mkv", sizeBytes: 100 } as never,
      ],
    });

    const result = await fallback.tryRapid({
      workflowRunId: "run",
      directoryId: "dir",
      candidate: candidate(),
    });

    expect(result?.materializedFileIds).toEqual(["fid_a"]);
    expect(result?.providerMessage).toContain("秒传");
  });

  it("does not call listLanded when OpenList reports a miss", async () => {
    const listLanded = vi.fn(async () => []);
    const fallback = new OpenListRapidFallback({
      client: clientReturning({ ok: false, method: "unavailable", error: "required hash is unavailable" }),
      resolveTarget: () => facts,
      listLanded,
    });

    const result = await fallback.tryRapid({
      workflowRunId: "run",
      directoryId: "dir",
      candidate: candidate(),
    });

    expect(result).toBeNull();
    expect(listLanded).not.toHaveBeenCalled();
  });

  it("derives the default 115 target from the Quark layout", async () => {
    const seen: Array<{ pathname: string; body: Record<string, unknown> }> = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const pathname = new URL(String(input)).pathname;
      seen.push({ pathname, body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {} });
      if (pathname.endsWith("/seed/generate")) {
        return new Response(JSON.stringify({ code: 200, data: { artifacts: [{ seed_data: "s", file_name: "f" }] } }), {
          status: 200,
        });
      }
      return new Response(JSON.stringify({ code: 200, data: { results: [{ method: "rapid_upload" }] } }), {
        status: 200,
      });
    }) as unknown as typeof fetch;

    const fallback = new OpenListRapidFallback({
      client: new OpenListRapidClient({
        baseUrl: "http://127.0.0.1:2999",
        token: "tok",
        fetchImpl,
        sleep: async () => {},
      }),
      resolveTarget: () => facts,
      listLanded: async () => [{ id: "fid", name: facts.fileName, sizeBytes: 1 } as never],
    });

    await fallback.tryRapid({ workflowRunId: "run", directoryId: "dir", candidate: candidate() });

    const upload = seen.find((call) => call.pathname.includes("/rapid_upload"));
    // The 115 destination defaults to the Quark layout minus the file name.
    expect(upload?.body.path).toBe("/115/Movies/低俗小说 (1994) {tmdb-680}");
  });

  it("canHandle is false when the resolver declines", () => {
    const fallback = new OpenListRapidFallback({
      client: clientReturning({ ok: true, method: "rapid_upload" }),
      resolveTarget: () => null,
      listLanded: async () => [],
    });
    expect(fallback.canHandle(candidate())).toBe(false);
  });
});

import { describe, expect, it } from "vitest";
import {
  OpenListRapidClient,
  OpenListRapidError,
  deriveQuarkRelativePath,
  joinMountPath,
  parseRapidUploadResponse,
  parseSeedGenerateResponse,
  parseSeedTaskState,
  parseSeedTaskId,
} from "../src/openlist-rapid-client.js";

/* ------------------------------------------------------------------ *
 * Pure helpers
 * ------------------------------------------------------------------ */

describe("joinMountPath", () => {
  it("joins a mount and a relative path with a single slash", () => {
    expect(joinMountPath("/115", "Mediary Scout/TV/Show/Season 01/x.mkv")).toBe(
      "/115/Mediary Scout/TV/Show/Season 01/x.mkv",
    );
  });

  it("normalises stray slashes on both sides", () => {
    expect(joinMountPath("115/", "//a//b//")).toBe("/115/a/b");
  });

  it("returns the mount itself for an empty relative path", () => {
    expect(joinMountPath("/QuarkCookies", "")).toBe("/QuarkCookies");
  });

  it("refuses traversal instead of clamping it", () => {
    expect(() => joinMountPath("/115", "a/../../etc/passwd")).toThrow(/OPENLIST_PATH_TRAVERSAL/);
    expect(() => joinMountPath("/115", "..")).toThrow(/OPENLIST_PATH_TRAVERSAL/);
    expect(() => joinMountPath("/115", "./a")).toThrow(/OPENLIST_PATH_TRAVERSAL/);
  });

  it("refuses NUL bytes and backslashes", () => {
    expect(() => joinMountPath("/115", "a\u0000b")).toThrow(/OPENLIST_PATH_INVALID/);
    expect(() => joinMountPath("/115", "a\\b")).toThrow(/OPENLIST_PATH_INVALID/);
  });
});

describe("deriveQuarkRelativePath", () => {
  it("builds the deterministic show layout Scout creates", () => {
    const target = deriveQuarkRelativePath({
      categoryDirectory: "TV",
      showDirectory: "欲罢不能 (2020) {tmdb-102085}",
      seasonDirectory: "Season 01",
      fileName: "S01E01.mp4",
    });
    expect(target.relativePath).toBe("TV/欲罢不能 (2020) {tmdb-102085}/Season 01/S01E01.mp4");
  });

  it("omits the season directory for a movie", () => {
    const target = deriveQuarkRelativePath({
      categoryDirectory: "Movies",
      showDirectory: "低俗小说 (1994) {tmdb-680}",
      fileName: "低俗小说 (1994) - 2160p.mkv",
    });
    expect(target.relativePath).toBe("Movies/低俗小说 (1994) {tmdb-680}/低俗小说 (1994) - 2160p.mkv");
  });
});

describe("parseRapidUploadResponse", () => {
  it("reports a hit when OpenList says rapid_upload", () => {
    const outcome = parseRapidUploadResponse({
      code: 200,
      data: { results: [{ method: "rapid_upload", name: "x.mkv", path: "x.mkv" }] },
    });
    expect(outcome).toEqual({ ok: true, method: "rapid_upload", name: "x.mkv" });
  });

  it("reports a miss with the provider error, and does not throw", () => {
    const outcome = parseRapidUploadResponse({
      code: 200,
      data: {
        results: [{ method: "unavailable", error: "rapid upload failed: required hash is unavailable" }],
      },
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.method).toBe("unavailable");
    expect(outcome.error).toContain("required hash is unavailable");
  });

  it("treats an empty results array as success-with-unknown-method", () => {
    // OpenList omits results entirely when nothing needed reporting.
    expect(parseRapidUploadResponse({ code: 200, data: { results: [] } }).ok).toBe(true);
  });

  it("fails safe when data is missing", () => {
    expect(parseRapidUploadResponse({ code: 200 }).ok).toBe(false);
    expect(parseRapidUploadResponse(null).ok).toBe(false);
  });
});

describe("parseSeedGenerateResponse", () => {
  it("pulls the first seed artifact", () => {
    const artifact = parseSeedGenerateResponse({
      code: 200,
      data: { artifacts: [{ seed_data: "YWJj", file_name: "a.oss" }] },
    });
    expect(artifact).toEqual({ seedData: "YWJj", fileName: "a.oss" });
  });

  it("returns null for an async response that only carries a tid", () => {
    expect(parseSeedGenerateResponse({ code: 200, data: { tid: "t1" } })).toBeNull();
  });
});

describe("parseSeedTaskId / parseSeedTaskState", () => {
  it("reads a tid", () => {
    expect(parseSeedTaskId({ data: { tid: "abc" } })).toBe("abc");
    expect(parseSeedTaskId({ data: {} })).toBeNull();
  });

  it("reads the async envelope's task.id (the shape that silently broke 巴西篇 S02)", () => {
    // Real response: {"data":{"async":true,"task":{"id":"-Lp4dVL0..."}}}. Before
    // this was recognised, generateSeed threw "carried neither artifacts nor a
    // task id" and the whole mirror no-op'd while the seed landed fine on disk.
    expect(parseSeedTaskId({ data: { async: true, task: { id: "t-1" } } })).toBe("t-1");
    expect(parseSeedTaskId({ data: { task: {} } })).toBeNull();
    expect(parseSeedTaskId({ data: { task: { id: "" } } })).toBeNull();
  });

  it("reads state 2 (done) and 7 (failed)", () => {
    expect(parseSeedTaskState({ data: { state: 2 } })).toEqual({ state: 2, error: undefined });
    expect(parseSeedTaskState({ data: { state: 7, error: "boom" } })).toEqual({
      state: 7,
      error: "boom",
    });
  });

  it("coerces numeric strings the API sometimes sends", () => {
    expect(parseSeedTaskState({ data: { state: "2" } })?.state).toBe(2);
  });

  it("returns null on garbage", () => {
    expect(parseSeedTaskState({ data: { state: "x" } })).toBeNull();
    expect(parseSeedTaskState({})).toBeNull();
  });
});

/* ------------------------------------------------------------------ *
 * Client behaviour with an injected fetch
 * ------------------------------------------------------------------ */

interface RecordedCall {
  url: string;
  body: Record<string, unknown>;
  headers: Record<string, string>;
}

function fakeFetch(
  handler: (path: string, body: Record<string, unknown>) => { status?: number; json: unknown },
): { fetchImpl: typeof fetch; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const path = new URL(url).pathname;
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    calls.push({ url, body, headers: (init?.headers ?? {}) as Record<string, string> });
    const result = handler(path, body);
    return new Response(JSON.stringify(result.json), {
      status: result.status ?? 200,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

const baseOptions = {
  baseUrl: "http://127.0.0.1:2999/",
  token: "tok",
  sleep: async () => {},
};

describe("OpenListRapidClient", () => {
  it("sends the raw token with no Bearer prefix", async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({ json: { code: 200, data: { artifacts: [{ seed_data: "s", file_name: "f" }] } } }));
    const client = new OpenListRapidClient({ ...baseOptions, fetchImpl });
    await client.generateSeed("/QuarkCookies/a.mkv");
    expect(calls[0]?.headers.Authorization).toBe("tok");
  });

  it("ALWAYS passes include_direct_source — the whole point of the module", async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({
      json: { code: 200, data: { artifacts: [{ seed_data: "s", file_name: "f" }] } },
    }));
    const client = new OpenListRapidClient({ ...baseOptions, fetchImpl });
    await client.generateSeed("/QuarkCookies/a.mkv");
    const generate = calls.find((call) => call.url.includes("/api/fs/seed/generate"));
    expect(generate?.body.include_direct_source).toBe(true);
    expect(generate?.body.format).toBe("oss");
    expect(generate?.body.output_path).toBe("/Local/Movies");
  });

  it("reports a rapid hit end to end", async () => {
    const { fetchImpl } = fakeFetch((path) => {
      if (path.endsWith("/seed/generate")) {
        return { json: { code: 200, data: { artifacts: [{ seed_data: "seed", file_name: "f" }] } } };
      }
      return { json: { code: 200, data: { results: [{ method: "rapid_upload", name: "a.mkv" }] } } };
    });
    const client = new OpenListRapidClient({ ...baseOptions, fetchImpl });
    const outcome = await client.rapidTransfer({
      quarkFilePath: { relativePath: "TV/Show/Season 01/a.mkv" },
      targetDirectory: { relativePath: "Mediary Scout/TV/Show/Season 01" },
    });
    expect(outcome.ok).toBe(true);
    expect(outcome.method).toBe("rapid_upload");
  });

  it("derives absolute mount paths on both ends", async () => {
    const { fetchImpl, calls } = fakeFetch((path) => {
      if (path.endsWith("/seed/generate")) {
        return { json: { code: 200, data: { artifacts: [{ seed_data: "seed", file_name: "f" }] } } };
      }
      return { json: { code: 200, data: { results: [] } } };
    });
    const client = new OpenListRapidClient({ ...baseOptions, fetchImpl });
    await client.rapidTransfer({
      quarkFilePath: { relativePath: "TV/Show/Season 01/a.mkv" },
      targetDirectory: { relativePath: "Mediary Scout/TV/Show/Season 01" },
    });
    expect(calls[0]?.body.paths).toEqual(["/QuarkCookies/TV/Show/Season 01/a.mkv"]);
    const upload = calls.find((call) => call.url.includes("/rapid_upload"));
    expect(upload?.body.path).toBe("/115/Mediary Scout/TV/Show/Season 01");
  });

  it("surfaces a miss as ok:false rather than throwing", async () => {
    const { fetchImpl } = fakeFetch((path) => {
      if (path.endsWith("/seed/generate")) {
        return { json: { code: 200, data: { artifacts: [{ seed_data: "seed", file_name: "f" }] } } };
      }
      return {
        json: { code: 200, data: { results: [{ method: "unavailable", error: "required hash is unavailable" }] } },
      };
    });
    const client = new OpenListRapidClient({ ...baseOptions, fetchImpl });
    const outcome = await client.rapidTransfer({
      quarkFilePath: { relativePath: "a.mkv" },
      targetDirectory: { relativePath: "d" },
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.error).toContain("required hash is unavailable");
  });

  it("polls an async seed task until it completes", async () => {
    let polls = 0;
    const { fetchImpl, calls } = fakeFetch((path) => {
      if (path.endsWith("/seed/generate")) {
        return { json: { code: 200, data: { tid: "t1" } } };
      }
      polls += 1;
      if (polls < 3) {
        return { json: { code: 200, data: { state: 1 } } };
      }
      return { json: { code: 200, data: { state: 2, artifacts: [{ seed_data: "done", file_name: "f" }] } } };
    });
    const client = new OpenListRapidClient({ ...baseOptions, fetchImpl });
    const artifact = await client.generateSeed("/QuarkCookies/a.mkv");
    expect(artifact.seedData).toBe("done");
    expect(calls.filter((call) => call.url.includes("/task/seed_generate/info"))).toHaveLength(3);
  });

  it("fails the seed task with its reported error", async () => {
    const { fetchImpl } = fakeFetch((path) => {
      if (path.endsWith("/seed/generate")) {
        return { json: { code: 200, data: { tid: "t1" } } };
      }
      return { json: { code: 200, data: { state: 7, error: "read failed" } } };
    });
    const client = new OpenListRapidClient({ ...baseOptions, fetchImpl });
    await expect(client.generateSeed("/QuarkCookies/a.mkv")).rejects.toThrow(/read failed/);
  });

  it("falls back to the .oss on disk when the async task answers 'task not found'", async () => {
    // OpenList writes the seed to the work dir but the task-info endpoint answers
    // code:404 "task not found" — the 巴西篇 S02 field failure. generateSeed must
    // read <basename>.oss rather than give up.
    const nowIso = new Date().toISOString();
    const { fetchImpl } = fakeFetch((path) => {
      if (path.endsWith("/seed/generate")) {
        return { json: { code: 200, data: { async: true, task: { id: "t1" } } } };
      }
      if (path.endsWith("/task/seed_generate/info")) {
        return { json: { code: 404, message: "task not found" } };
      }
      if (path.endsWith("/api/fs/list")) {
        return {
          json: { code: 200, data: { content: [{ name: "a.oss", size: 10, is_dir: false, modified: nowIso }] } },
        };
      }
      // GET /d/... → the raw seed bytes
      return { json: "SEEDDATA" };
    });
    const client = new OpenListRapidClient({ ...baseOptions, fetchImpl });
    const artifact = await client.generateSeed("/QuarkCookies/a.mkv");
    expect(artifact.fileName).toBe("a.oss");
    expect(artifact.seedData.length).toBeGreaterThan(0);
  });

  it("maps 401 to an auth error", async () => {
    const { fetchImpl } = fakeFetch(() => ({ status: 401, json: { code: 401 } }));
    const client = new OpenListRapidClient({ ...baseOptions, fetchImpl });
    await expect(client.generateSeed("/QuarkCookies/a.mkv")).rejects.toMatchObject({ kind: "auth" });
  });

  it("maps a non-200 code inside a 200 response to an api error", async () => {
    const { fetchImpl } = fakeFetch(() => ({ json: { code: 500, message: "storage not found" } }));
    const client = new OpenListRapidClient({ ...baseOptions, fetchImpl });
    await expect(client.generateSeed("/QuarkCookies/a.mkv")).rejects.toThrow(/storage not found/);
  });

  it("refuses to construct without a base url or token", () => {
    expect(() => new OpenListRapidClient({ baseUrl: "", token: "t" })).toThrow(OpenListRapidError);
    expect(() => new OpenListRapidClient({ baseUrl: "http://x", token: "" })).toThrow(OpenListRapidError);
  });
});

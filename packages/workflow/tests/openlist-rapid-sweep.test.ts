import { describe, expect, it } from "vitest";
import { listSeedEntries, OpenListRapidClient } from "../src/openlist-rapid-client.js";

describe("listSeedEntries", () => {
  it("keeps only .oss files and ignores directories", () => {
    const entries = listSeedEntries({
      code: 200,
      data: {
        content: [
          { name: "a.oss", size: 859, is_dir: false, modified: "2026-12-15T01:30:21+08:00" },
          { name: "电影.mkv", size: 5_000_000, is_dir: false, modified: "2026-12-15T01:30:21+08:00" },
          { name: "somedir", size: 0, is_dir: true, modified: "2026-12-15T01:30:21+08:00" },
          { name: "b.OSS", size: 100, is_dir: false, modified: "2026-12-15T02:00:00+08:00" },
        ],
      },
    });
    expect(entries.map((e) => e.name)).toEqual(["a.oss", "b.OSS"]);
    expect(entries[0]?.size).toBe(859);
    expect(entries[0]?.modifiedMs).toBeGreaterThan(0);
  });

  it("returns [] for a malformed body instead of throwing", () => {
    expect(listSeedEntries(null)).toEqual([]);
    expect(listSeedEntries({})).toEqual([]);
    expect(listSeedEntries({ data: { content: "nope" } })).toEqual([]);
  });

  it("treats an unparseable date as epoch (so it ages out first)", () => {
    const [entry] = listSeedEntries({
      data: { content: [{ name: "x.oss", size: 10, modified: "not-a-date" }] },
    });
    expect(entry?.modifiedMs).toBe(0);
  });
});

/** A client whose HTTP is fully scripted, so the sweep logic is tested without
 *  a live OpenList. */
function scriptedClient(responses: {
  list?: unknown;
  remove?: unknown;
  onRemove?: (body: Record<string, unknown>) => void;
}) {
  const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    calls.push({ path, body });
    let payload: unknown = { code: 200, data: null };
    if (path.endsWith("/fs/list")) payload = responses.list;
    if (path.endsWith("/fs/remove")) {
      responses.onRemove?.(body);
      payload = responses.remove ?? { code: 200, data: null };
    }
    return new Response(JSON.stringify(payload), { status: 200 });
  }) as unknown as typeof fetch;
  return {
    client: new OpenListRapidClient({
      baseUrl: "http://127.0.0.1:2999",
      token: "tok",
      seedWorkDir: "/Local/TV",
      fetchImpl,
    }),
    calls,
  };
}

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-12-15T12:00:00Z");

describe("sweepSeedArtifacts", () => {
  it("deletes seeds older than maxAgeMs and leaves younger ones", async () => {
    const { client, calls } = scriptedClient({
      list: {
        code: 200,
        data: {
          content: [
            { name: "old.oss", size: 900, modified: new Date(NOW - 10 * DAY).toISOString() },
            { name: "new.oss", size: 900, modified: new Date(NOW - 1 * DAY).toISOString() },
          ],
        },
      },
    });
    const result = await client.sweepSeedArtifacts({ maxAgeMs: 7 * DAY, maxTotalBytes: 1_000_000, now: NOW });
    expect(result.deleted).toEqual(["old.oss"]);
    expect(result.freedBytes).toBe(900);
    const remove = calls.find((c) => c.path.endsWith("/fs/remove"));
    expect(remove?.body).toMatchObject({ dir: "/Local/TV", names: ["old.oss"] });
  });

  it("enforces the size cap oldest-first when nothing is expired", async () => {
    const { client } = scriptedClient({
      list: {
        code: 200,
        data: {
          content: [
            { name: "a.oss", size: 600, modified: new Date(NOW - 3 * DAY).toISOString() },
            { name: "b.oss", size: 600, modified: new Date(NOW - 2 * DAY).toISOString() },
            { name: "c.oss", size: 600, modified: new Date(NOW - 1 * DAY).toISOString() },
          ],
        },
      },
    });
    // 1800 total vs a 1000 cap → must drop the two oldest (1200 freed, 600 left).
    const result = await client.sweepSeedArtifacts({ maxAgeMs: 30 * DAY, maxTotalBytes: 1000, now: NOW });
    expect(result.deleted).toEqual(["a.oss", "b.oss"]);
    expect(result.freedBytes).toBe(1200);
  });

  it("does nothing when both limits are satisfied", async () => {
    const { client, calls } = scriptedClient({
      list: {
        code: 200,
        data: { content: [{ name: "a.oss", size: 100, modified: new Date(NOW).toISOString() }] },
      },
    });
    const result = await client.sweepSeedArtifacts({ maxAgeMs: 7 * DAY, maxTotalBytes: 1_000_000, now: NOW });
    expect(result).toEqual({ deleted: [], freedBytes: 0 });
    expect(calls.some((c) => c.path.endsWith("/fs/remove"))).toBe(false);
  });

  it("never throws when listing fails", async () => {
    const fetchImpl = (async () => {
      throw new Error("network down");
    }) as unknown as typeof fetch;
    const client = new OpenListRapidClient({ baseUrl: "http://x:1", token: "t", fetchImpl });
    await expect(
      client.sweepSeedArtifacts({ maxAgeMs: 1, maxTotalBytes: 1, now: NOW }),
    ).resolves.toEqual({ deleted: [], freedBytes: 0 });
  });
});

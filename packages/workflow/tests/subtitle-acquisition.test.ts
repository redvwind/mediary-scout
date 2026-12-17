import { describe, expect, it, vi } from "vitest";
import {
  acquireSubtitlesForTarget,
  decodeSubtitleText,
  rankCandidates,
  type SubtitleAcquisitionPorts,
  type SubtitleAcquisitionTarget,
} from "../src/subtitle-acquisition.js";
import type { AssrtCandidate, AssrtSubtitleFile } from "../src/subtitle-provider.js";

function goodSrtBytes(): Buffer {
  const cues = [];
  for (let i = 0; i < 60; i += 1) {
    const startSec = 10 + i * 40;
    cues.push(
      `${i + 1}\n00:${String(Math.floor(startSec / 60)).padStart(2, "0")}:${String(startSec % 60).padStart(2, "0")},000 --> 00:${String(
        Math.floor((startSec + 5) / 60),
      ).padStart(2, "0")}:${String((startSec + 5) % 60).padStart(2, "0")},000\n这是第 ${i + 1} 条测试字幕，内容足够长。`,
    );
  }
  return Buffer.from(cues.join("\n\n"), "utf8");
}

function tinySrtBytes(): Buffer {
  return Buffer.from("1\n00:00:01,000 --> 00:00:02,000\n短\n", "utf8");
}

const target: SubtitleAcquisitionTarget = {
  accountId: "acct_default",
  tmdbId: 261317,
  mediaType: "tv",
  searchTitles: ["槲寄生谋杀案"],
  target: {
    titles: ["槲寄生谋杀案"],
    year: 2024,
    mediaType: "tv",
    episodeCode: "S01E02",
    seasonNumber: 1,
  },
  targetSeasonNumber: 1,
  targetEpisodeCode: "S01E02",
};

function ports(overrides: Partial<SubtitleAcquisitionPorts> = {}): SubtitleAcquisitionPorts {
  return {
    search: async () => [],
    detail: async () => [],
    fetchBytes: async () => goodSrtBytes(),
    ingest: async () => ({ status: "landed", landedCount: 1 }),
    ...overrides,
  };
}

function candidate(overrides: Partial<AssrtCandidate> = {}): AssrtCandidate {
  return { id: 1, title: "槲寄生谋杀案 S01E02", lang: "简 英 双语", ...overrides };
}

function file(name = "槲寄生谋杀案.The.Mistletoe.Murder.S01E02.zh.srt"): AssrtSubtitleFile[] {
  return [{ filename: name, url: "https://example.test/a.srt" }];
}

describe("acquireSubtitlesForTarget", () => {
  it("lands a verified subtitle", async () => {
    const ingest = vi.fn(async () => ({ status: "landed", landedCount: 1 }));
    const outcome = await acquireSubtitlesForTarget(
      ports({ search: async () => [candidate()], detail: async () => file(), ingest }),
      target,
    );
    expect(outcome.status).toBe("landed");
    expect(outcome.landedCount).toBe(1);
    expect(ingest).toHaveBeenCalledTimes(1);
  });

  it("does NOT land a candidate that fails verification — the core promise", async () => {
    const ingest = vi.fn(async () => ({ status: "landed", landedCount: 1 }));
    const outcome = await acquireSubtitlesForTarget(
      ports({
        search: async () => [candidate()],
        detail: async () => file(),
        fetchBytes: async () => tinySrtBytes(),
        ingest,
      }),
      target,
    );
    expect(outcome.status).toBe("no_verified_candidate");
    expect(outcome.landedCount).toBe(0);
    expect(ingest).not.toHaveBeenCalled();
    expect(outcome.considered[0]?.findings.map((f) => f.code)).toContain("SUBTITLE_TOO_FEW_CUES");
  });

  it("falls through a rejected candidate to a good one", async () => {
    const ingest = vi.fn(async () => ({ status: "landed", landedCount: 1 }));
    let fetches = 0;
    const outcome = await acquireSubtitlesForTarget(
      ports({
        search: async () => [candidate({ id: 1, voteScore: 99 }), candidate({ id: 2, voteScore: 0 })],
        detail: async (id) => file(id === 2 ? "槲寄生谋杀案.S01E02.zh.srt" : "槲寄生谋杀案.S01E09.zh.srt"),
        fetchBytes: async () => {
          fetches += 1;
          return goodSrtBytes();
        },
        ingest,
      }),
      target,
    );
    expect(outcome.status).toBe("landed");
    expect(fetches).toBeGreaterThanOrEqual(2);
    expect(ingest).toHaveBeenCalledTimes(1);
    // The episode-9 candidate must be the one rejected.
    expect(outcome.considered.some((c) => c.verdict === "reject")).toBe(true);
  });

  it("returns no_candidate when every search comes back empty", async () => {
    const outcome = await acquireSubtitlesForTarget(
      ports({ search: async () => [] }),
      target,
    );
    expect(outcome.status).toBe("no_candidate");
  });

  it("survives a throwing search without failing the run", async () => {
    const outcome = await acquireSubtitlesForTarget(
      ports({
        search: async () => {
          throw new Error("network down");
        },
      }),
      target,
    );
    expect(outcome.status).toBe("no_candidate");
  });

  it("survives a throwing detail", async () => {
    const outcome = await acquireSubtitlesForTarget(
      ports({
        search: async () => [candidate()],
        detail: async () => {
          throw new Error("detail exploded");
        },
      }),
      target,
    );
    expect(outcome.status).toBe("no_verified_candidate");
    expect(outcome.considered[0]?.verdict).toBe("error");
  });

  it("skips an archive-only package it cannot probe", async () => {
    // A .zip is now unpacked and probed (see subtitle-acquisition-zip.test.ts);
    // .rar/7z still have no extractor, so they remain unprobeable.
    const ingest = vi.fn(async () => ({ status: "landed", landedCount: 1 }));
    const outcome = await acquireSubtitlesForTarget(
      ports({
        search: async () => [candidate()],
        detail: async () => [{ filename: "bundle.rar", url: "https://example.test/b.rar" }],
        ingest,
      }),
      target,
    );
    expect(ingest).not.toHaveBeenCalled();
    expect(outcome.considered[0]?.findings.map((f) => f.code)).toContain("SUBTITLE_PROBE_UNSUPPORTED");
  });

  it("tries multiple search titles until one yields candidates", async () => {
    const seen: string[] = [];
    const outcome = await acquireSubtitlesForTarget(
      ports({
        search: async (keyword) => {
          seen.push(keyword);
          return keyword === "The Mistletoe Murder" ? [candidate()] : [];
        },
        detail: async () => file("The.Mistletoe.Murder.S01E02.zh.srt"),
      }),
      { ...target, searchTitles: ["槲寄生谋杀案", "The Mistletoe Murder"] },
    );
    expect(seen).toContain("The Mistletoe Murder");
    expect(outcome.status).toBe("landed");
  });

  it("honours requireEpisodeMarker", async () => {
    const ingest = vi.fn(async () => ({ status: "landed", landedCount: 1 }));
    const outcome = await acquireSubtitlesForTarget(
      ports({
        search: async () => [candidate()],
        detail: async () => file("槲寄生谋杀案.zh.srt"),
        ingest,
      }),
      target,
      { requireEpisodeMarker: true },
    );
    expect(ingest).not.toHaveBeenCalled();
    expect(outcome.status).toBe("no_verified_candidate");
  });
});

describe("rankCandidates", () => {
  it("prefers Chinese bilingual over English-only", () => {
    const ranked = rankCandidates(
      [candidate({ id: 1, lang: "英" }), candidate({ id: 2, lang: "简 英 双语" })],
      target.target,
    );
    expect(ranked[0]?.id).toBe(2);
  });

  it("prefers a title that names the exact episode", () => {
    const ranked = rankCandidates(
      [candidate({ id: 1, title: "槲寄生谋杀案 全集" }), candidate({ id: 2, title: "槲寄生谋杀案 S01E02" })],
      target.target,
    );
    expect(ranked[0]?.id).toBe(2);
  });
});

describe("decodeSubtitleText", () => {
  it("decodes plain UTF-8", () => {
    expect(decodeSubtitleText(Buffer.from("你好世界", "utf8"))).toBe("你好世界");
  });

  it("decodes UTF-8 with BOM", () => {
    expect(decodeSubtitleText(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("你好", "utf8")]))).toBe("你好");
  });

  it("decodes UTF-16LE with BOM", () => {
    const payload = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("你好", "utf16le")]);
    expect(decodeSubtitleText(payload)).toBe("你好");
  });
});

import { describe, expect, it, vi } from "vitest";
import {
  episodesFromObtained,
  sweepSubtitlesForLandedEpisodes,
  type SubtitleSweepRequest,
} from "../src/subtitle-sweep.js";
import type { SubtitleAcquisitionPorts } from "../src/subtitle-acquisition.js";

function goodSrt(): Buffer {
  const cues = [];
  for (let i = 0; i < 60; i += 1) {
    const s = 10 + i * 40;
    cues.push(
      `${i + 1}\n00:${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")},000 --> 00:${String(
        Math.floor((s + 5) / 60),
      ).padStart(2, "0")}:${String((s + 5) % 60).padStart(2, "0")},000\n这是第 ${i + 1} 条测试字幕，内容足够长避免判为占位。`,
    );
  }
  return Buffer.from(cues.join("\n\n"), "utf8");
}

const request: SubtitleSweepRequest = {
  accountId: "acct_default",
  tmdbId: 261317,
  mediaType: "tv",
  searchTitles: ["槲寄生谋杀案"],
  year: 2024,
  episodes: [
    { episodeCode: "S01E01", seasonNumber: 1 },
    { episodeCode: "S01E02", seasonNumber: 1 },
  ],
  allowedSeasons: [1],
};

function ports(overrides: Partial<SubtitleAcquisitionPorts> = {}): SubtitleAcquisitionPorts {
  return {
    search: async () => [{ id: 1, title: "槲寄生谋杀案", lang: "简 双语", voteScore: 5 }],
    detail: async () => [{ filename: "槲寄生谋杀案.zh.srt", url: "https://example.test/a.srt" }],
    fetchBytes: async () => goodSrt(),
    ingest: async () => ({ status: "landed", landedCount: 1 }),
    ...overrides,
  };
}

describe("sweepSubtitlesForLandedEpisodes", () => {
  it("lands a subtitle for each episode with no episode marker in the file name", async () => {
    // The caption file has no SxxEyy, so verification warns but the ingest target
    // is pinned by targetEpisodeCode — exactly the single-file-package case.
    const result = await sweepSubtitlesForLandedEpisodes(ports(), request);
    expect(result.landed).toEqual(["S01E01", "S01E02"]);
    expect(result.skipped).toEqual([]);
    expect(result.deferred).toEqual([]);
  });

  it("never throws when every port explodes", async () => {
    const result = await sweepSubtitlesForLandedEpisodes(
      ports({
        search: async () => {
          throw new Error("down");
        },
      }),
      request,
    );
    expect(result.landed).toEqual([]);
    expect(result.skipped).toEqual(["S01E01", "S01E02"]);
  });

  it("defers episodes past the cap instead of silently dropping them", async () => {
    const result = await sweepSubtitlesForLandedEpisodes(
      ports(),
      {
        ...request,
        episodes: [
          { episodeCode: "S01E01", seasonNumber: 1 },
          { episodeCode: "S01E02", seasonNumber: 1 },
          { episodeCode: "S01E03", seasonNumber: 1 },
        ],
      },
      { maxEpisodes: 2 },
    );
    expect(result.landed).toHaveLength(2);
    expect(result.deferred).toEqual(["S01E03"]);
    expect(result.notes.some((note) => note.includes("单次上限"))).toBe(true);
  });

  it("dedupes repeated episode codes", async () => {
    const ingest = vi.fn(async () => ({ status: "landed", landedCount: 1 }));
    const result = await sweepSubtitlesForLandedEpisodes(
      ports({ ingest }),
      {
        ...request,
        episodes: [
          { episodeCode: "S01E01", seasonNumber: 1 },
          { episodeCode: "S01E01", seasonNumber: 1 },
        ],
      },
    );
    expect(result.landed).toEqual(["S01E01"]);
    expect(ingest).toHaveBeenCalledTimes(1);
  });

  it("does not land when verification rejects", async () => {
    const ingest = vi.fn(async () => ({ status: "landed", landedCount: 1 }));
    const result = await sweepSubtitlesForLandedEpisodes(
      ports({
        fetchBytes: async () => Buffer.from("1\n00:00:01,000 --> 00:00:02,000\n短\n"),
        ingest,
      }),
      request,
    );
    expect(ingest).not.toHaveBeenCalled();
    expect(result.landed).toEqual([]);
    expect(result.skipped).toEqual(["S01E01", "S01E02"]);
  });

  it("reports a per-episode note for every episode", async () => {
    const result = await sweepSubtitlesForLandedEpisodes(ports(), request);
    expect(result.notes).toHaveLength(2);
  });
});

describe("episodesFromObtained", () => {
  it("keeps well-formed codes and drops anything else", () => {
    const episodes = episodesFromObtained(["S01E01", "S01E02", "garbage", "E03"], 1);
    expect(episodes).toEqual([
      { episodeCode: "S01E01", seasonNumber: 1 },
      { episodeCode: "S01E02", seasonNumber: 1 },
    ]);
  });

  it("returns empty for an empty input", () => {
    expect(episodesFromObtained([], 1)).toEqual([]);
  });
});

import { describe, expect, it } from "vitest";
import {
  createMultiSourceSubtitleProvider,
  interleaveSources,
  SUBF2M_ID_OFFSET,
} from "../src/subtitle-sources.js";
import { selectCandidates } from "../src/subtitle-acquisition.js";
import type { AssrtCandidate } from "../src/subtitle-provider.js";
import { JitteredIntervalLimiter, jitteredDelayMs } from "../src/jittered-limiter.js";
import { findNextTag, hasClassToken } from "../src/html-tag-scan.js";
import { Subf2mSubtitleProvider } from "../src/subf2m-provider.js";

describe("interleaveSources", () => {
  it("alternates the top entries of every source so a low-volume source is not buried", () => {
    const merged = interleaveSources([
      [
        { id: 1, title: "a1", lang: "简" },
        { id: 2, title: "a2", lang: "简" },
        { id: 3, title: "a3", lang: "简" },
      ],
      [
        { id: 10, title: "b1", lang: "简" },
        { id: 11, title: "b2", lang: "简" },
      ],
    ]);
    expect(merged.map((c) => c.id)).toEqual([1, 10, 2, 11, 3]);
  });

  it("preserves each source's own ordering", () => {
    const merged = interleaveSources([
      [{ id: 1, title: "a1", lang: "简" }, { id: 2, title: "b1", lang: "简" }],
      [{ id: 3, title: "c1", lang: "简" }, { id: 4, title: "d1", lang: "简" }],
    ]);
    expect(merged.map((c) => c.id)).toEqual([1, 3, 2, 4]);
  });

  it("handles a single source unchanged", () => {
    const list = [{ id: 1, title: "a", lang: "简" }];
    expect(interleaveSources([list])).toEqual(list);
  });
});

describe("selectCandidates per-source floor", () => {
  function c(id: number, source: string, score = 0): AssrtCandidate {
    return { id, title: `t${id}`, lang: "简", source, ...(score ? { voteScore: score } : {}) };
  }

  it("keeps at least one candidate from the second source when the ranking cut would drop it", () => {
    const ranked = [
      c(1, "assrt", 99), c(2, "assrt", 98), c(3, "assrt", 97),
      c(4, "assrt", 96), c(5, "assrt", 95), c(6, "assrt", 94),
      c(7, "subf2m"),
    ];
    const selected = selectCandidates(ranked, 6, 1);
    expect(selected).toHaveLength(6);
    expect(selected.map((x) => x.id)).toContain(7);
    // 排序仍按 rank 顺序：subf2m 补回后落在窗口内但其它的相对顺序不乱
    expect(selected.map((x) => x.id)).toEqual([1, 2, 3, 4, 5, 7]);
  });

  it("does not add anything when the second source is already inside the window", () => {
    const ranked = [c(1, "assrt", 99), c(7, "subf2m"), c(2, "assrt", 98)];
    const selected = selectCandidates(ranked, 6, 1);
    expect(selected.map((x) => x.id)).toEqual([1, 7, 2]);
  });

  it("respects the floor per source (floor 2)", () => {
    const ranked = [
      c(1, "assrt", 9), c(2, "assrt", 8), c(3, "assrt", 7), c(4, "assrt", 6),
      c(10, "subf2m"), c(11, "subf2m"),
    ];
    const selected = selectCandidates(ranked, 4, 2);
    expect(selected.map((x) => x.id)).toEqual([1, 2, 10, 11]);
  });

  it("leaves untagged candidates alone", () => {
    const ranked = [c(1, "assrt", 9), { id: 2, title: "x", lang: "简" }];
    expect(selectCandidates(ranked, 2, 1)).toEqual(ranked);
  });
});

describe("JitteredIntervalLimiter", () => {
  it("jitteredDelayMs respects base and range bounds", () => {
    expect(jitteredDelayMs(2000, 3000, () => 0)).toBe(2000);
    expect(jitteredDelayMs(2000, 3000, () => 0.999)).toBeCloseTo(4997, 0);
  });

  it("serializes concurrent waits so they do not all fire at the same instant", async () => {
    const limiter = new JitteredIntervalLimiter(10, 0);
    const starts: number[] = [];
    await Promise.all([
      limiter.wait().then(() => starts.push(Date.now())),
      limiter.wait().then(() => starts.push(Date.now())),
      limiter.wait().then(() => starts.push(Date.now())),
    ]);
    starts.sort((a, b) => a - b);
    expect(starts.length).toBe(3);
    expect(starts[1]! - starts[0]!).toBeGreaterThanOrEqual(8);
    expect(starts[2]! - starts[1]!).toBeGreaterThanOrEqual(8);
  });
});

describe("findNextTag tolerant HTML scanning", () => {
  it("reads attributes regardless of order and quote style", () => {
    const html = `<a data-x="1" class='download icon-download' href='/subtitles/x/chinese-simplified/9'>go</a>`;
    const tag = findNextTag(html, "a");
    expect(tag).not.toBeNull();
    expect(tag!.attrs.href).toBe("/subtitles/x/chinese-simplified/9");
    expect(hasClassToken(tag!, "download")).toBe(true);
    expect(hasClassToken(tag!, "icon-download")).toBe(true);
    expect(hasClassToken(tag!, "nope")).toBe(false);
  });

  it("does not end the tag on a '>' inside a quoted attribute value", () => {
    const html = `<a title="a > b" href="/subtitles/s1/chinese-simplified/77">x</a>`;
    const tag = findNextTag(html, "a");
    expect(tag!.attrs.href).toBe("/subtitles/s1/chinese-simplified/77");
    expect(tag!.attrs.title).toBe("a > b");
  });
});

describe("subf2m parser resilience", () => {
  const SEARCH_HTML = `<a href='/subtitles/slow-horses-season-4'>Slow Horses - Season 4  (2022)</a>`;
  const LIST_HTML_REORDERED = `
  <li class='item  active'>
    <a data-role="dl" class='icon-download download' href="/subtitles/slow-horses-season-4/chinese-simplified/3546100"></a>
    <div><ul class='scrolllist'><li>Slow.Horses.S04E01</li></ul></div>
    <div class='topright'><span class='language zh'>Chinese(Simplified)</span></div>
    <p>S04, ass, cn &amp; en, webdl.</p>
  </li>`;

  it("parses entries whose attribute order and quotes differ from the captured page", async () => {
    const provider = new Subf2mSubtitleProvider({
      fetchText: async (url) => {
        if (url.includes("searchbytitle")) return SEARCH_HTML;
        if (url.includes("/chinese-simplified")) return LIST_HTML_REORDERED;
        throw new Error(`unexpected ${url}`);
      },
    });
    const out = await provider.search("slow horses");
    expect(out).toHaveLength(1);
    expect(out[0]!.id).toBe(3546100);
    expect(out[0]!.lang).toContain("双语");
  });
});

describe("source error visibility", () => {
  it("reports which source failed instead of swallowing it silently", async () => {
    const errors: { source: string; endpoint: string; error: string }[] = [];
    const provider = createMultiSourceSubtitleProvider({
      assrtToken: "T",
      subf2m: true,
      assrtFetchJson: async () => {
        throw new Error("assrt down");
      },
      subf2mFetchText: async (url) => {
        if (url.includes("searchbytitle")) return `<a href='/subtitles/x'>X  (2020)</a>`;
        if (url.includes("/chinese-simplified")) throw new Error("HTTP 503");
        throw new Error(`unexpected ${url}`);
      },
      onSourceError: (info) => errors.push(info),
    });
    await provider!.search("x");
    expect(errors.some((e) => e.source === "assrt" && e.endpoint === "sub/search")).toBe(true);
    expect(errors.some((e) => e.source === "subf2m" && e.endpoint === "title-page")).toBe(true);
  });

  it("still returns candidates from the surviving source", async () => {
    const provider = createMultiSourceSubtitleProvider({
      assrtToken: "T",
      subf2m: true,
      assrtFetchJson: async () => {
        throw new Error("assrt down");
      },
      subf2mFetchText: async (url) => {
        if (url.includes("searchbytitle")) return `<a href='/subtitles/x'>X  (2020)</a>`;
        if (url.includes("/chinese-simplified")) {
          return `<li class='item'><a class='download icon-download' href='/subtitles/x/chinese-simplified/5'></a><div><ul><li>X.S01E01</li></ul></div></li>`;
        }
        throw new Error(`unexpected ${url}`);
      },
      onSourceError: () => undefined,
    });
    const candidates = await provider!.search("x");
    expect(candidates.map((c) => c.id)).toEqual([SUBF2M_ID_OFFSET + 5]);
    expect(candidates[0]!.source).toBe("subf2m");
  });
});

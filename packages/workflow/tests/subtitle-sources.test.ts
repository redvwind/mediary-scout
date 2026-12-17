import { describe, expect, it } from "vitest";
import {
  createMultiSourceSubtitleProvider,
  SUBF2M_ID_OFFSET,
} from "../src/subtitle-sources.js";

const SEARCH_HTML = `
<a href="/subtitles/slow-horses-season-4">Slow Horses - Season 4  (2022)</a>`;

const LIST_HTML = `
<li class='item '>
  <div class='col-info'>
    <div class='topright'> <span class='language farsi-persian'>Chinese(Simplified)</span></div>
    <div><ul class='scrolllist'><li>Slow.Horses.S04E01</li></ul></div>
  </div>
  <div class='comment-col'><p>cn &amp; en</p></div>
  <a class='download icon-download' href='/subtitles/slow-horses-season-4/chinese-simplified/3546100'></a>
</li>`;

describe("createMultiSourceSubtitleProvider", () => {
  it("returns undefined when neither source is configured", () => {
    expect(createMultiSourceSubtitleProvider({})).toBeUndefined();
  });

  it("shifts subf2m ids into their own namespace and keeps assrt ids intact", async () => {
    const provider = createMultiSourceSubtitleProvider({
      assrtToken: "T",
      subf2m: true,
      assrtFetchJson: async (url) => {
        if (url.includes("sub/search")) {
          return {
            status: 0,
            sub: { subs: [{ id: 42, videoname: "SH.S04", native_name: "流人 第四季", lang: { desc: "简 英" } }] },
          };
        }
        return { status: 0, sub: { subs: [{ filelist: [{ f: "a.srt", url: "https://assrt.test/a.srt" }] }] } };
      },
      subf2mFetchText: async (url) => {
        if (url.includes("searchbytitle")) return SEARCH_HTML;
        if (url.includes("/chinese-simplified")) return LIST_HTML;
        throw new Error(`unexpected ${url}`);
      },
    });
    expect(provider).toBeDefined();

    const candidates = await provider!.search("slow horses");
    const assrtHit = candidates.find((c) => c.id === 42);
    const subf2mHit = candidates.find((c) => c.id === SUBF2M_ID_OFFSET + 3546100);
    expect(assrtHit).toBeDefined();
    expect(subf2mHit).toBeDefined();

    // detail 按命名空间路由：assrt id 走 assrt，偏移后的 id 走 subf2m。
    expect(await provider!.detail(42)).toEqual([
      { filename: "a.srt", url: "https://assrt.test/a.srt" },
    ]);
    const subf2mFiles = await provider!.detail(SUBF2M_ID_OFFSET + 3546100);
    expect(subf2mFiles[0]!.url).toContain("subf2m.co");
    expect(subf2mFiles[0]!.url).toContain("3546100/download");
  });

  it("keeps working when one source throws", async () => {
    const provider = createMultiSourceSubtitleProvider({
      assrtToken: "T",
      subf2m: true,
      assrtFetchJson: async () => {
        throw new Error("assrt down");
      },
      subf2mFetchText: async (url) => {
        if (url.includes("searchbytitle")) return SEARCH_HTML;
        if (url.includes("/chinese-simplified")) return LIST_HTML;
        throw new Error(`unexpected ${url}`);
      },
    });
    const candidates = await provider!.search("slow horses");
    expect(candidates.map((c) => c.id)).toEqual([SUBF2M_ID_OFFSET + 3546100]);
  });

  it("supports subf2m alone (no assrt token)", async () => {
    const provider = createMultiSourceSubtitleProvider({
      subf2m: true,
      subf2mFetchText: async (url) => {
        if (url.includes("searchbytitle")) return SEARCH_HTML;
        if (url.includes("/chinese-simplified")) return LIST_HTML;
        throw new Error(`unexpected ${url}`);
      },
    });
    expect(provider!.sources).toEqual(["subf2m"]);
    const candidates = await provider!.search("slow horses");
    expect(candidates).toHaveLength(1);
    // 未偏移的 id 不属于 subf2m 命名空间 → 返回空，绝不误配。
    expect(await provider!.detail(3546100)).toEqual([]);
  });

  it("supports assrt alone with unchanged ids", async () => {
    const provider = createMultiSourceSubtitleProvider({
      assrtToken: "T",
      assrtFetchJson: async () => ({ status: 0, sub: { subs: [] } }),
    });
    expect(provider!.sources).toEqual(["assrt"]);
    expect(await provider!.search("x")).toEqual([]);
  });
});

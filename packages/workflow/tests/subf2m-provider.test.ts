import { describe, expect, it } from "vitest";
import { Subf2mSubtitleProvider } from "../src/subf2m-provider.js";

/** 真实页面结构的最小复刻（取自 2026-12-17 实抓的 slow-horses-season-4）。 */
const SEARCH_HTML = `
<div class="content">
  <a href="/subtitles/slow-horses-season-4">Slow Horses - Season 4  (2022)</a>
  <a href="/subtitles/slow-horses-season-5">Slow Horses - Season 5  (2022)</a>
  <a href="/subtitles/slow-video-2014">Slow Video (2014)  (2014)</a>
</div>`;

const LIST_HTML = `
<ul class='sublist larglist'>
  <li class='item '>
    <div class='col-info'>
      <div class='topright'> <span class='language farsi-persian'>Chinese(Simplified)</span></div>
      <div class=''><ul class='scrolllist'>
        <li>Slow.Horses.S04E01.Identity.Theft.1080p.ATVP.WEB-DL.DDP5.1.H.264-NTb</li>
      </ul></div>
    </div>
    <div class='comment-col'><div class='vertical-middle'> <b>By <a href="/u/66020">J.K</a></b>
      <p>S04, ass, cn &amp; en, webdl, NTb.</p></div></div>
    <a class='download icon-download' href='/subtitles/slow-horses-season-4/chinese-simplified/3546100'></a>
  </li>
  <li class='item '>
    <div class='col-info'>
      <div class='topright'> <span class='language farsi-persian'>Chinese(Simplified)</span></div>
      <div class=''><ul class='scrolllist'><li>Slow.Horses.S04E02</li></ul></div>
    </div>
    <div class='comment-col'><div class='vertical-middle'><p>1080p</p></div></div>
    <a class='download icon-download' href='/subtitles/slow-horses-season-4/chinese-simplified/3546101'></a>
  </li>
</ul>`;

function fakeFetchText(byNeedle: Record<string, string>) {
  return async (url: string): Promise<string> => {
    for (const [needle, body] of Object.entries(byNeedle)) {
      if (url.includes(needle)) return body;
    }
    throw new Error(`unexpected url ${url}`);
  };
}

describe("Subf2mSubtitleProvider.search", () => {
  it("maps search hits → episode page → Chinese entries to candidates", async () => {
    const provider = new Subf2mSubtitleProvider({
      fetchText: fakeFetchText({
        "searchbytitle": SEARCH_HTML,
        "/subtitles/slow-horses-season-4/chinese-simplified": LIST_HTML,
        "/subtitles/slow-horses-season-5/chinese-simplified": "<html></html>",
        "/subtitles/slow-video-2014/chinese-simplified": "<html></html>",
      }),
    });
    const out = await provider.search("slow horses");
    expect(out.map((c) => c.id)).toEqual([3546100, 3546101]);
    expect(out[0]!.title).toContain("Slow Horses - Season 4");
    // 备注里的 "cn & en" → 双语标签，让 rankCandidates 的中文加权生效。
    expect(out[0]!.lang).toBe("简 英 双语");
    expect(out[1]!.lang).toBe("简");
  });

  it("returns [] when the search page fails", async () => {
    const provider = new Subf2mSubtitleProvider({
      fetchText: async () => {
        throw new Error("network down");
      },
    });
    expect(await provider.search("anything")).toEqual([]);
  });

  it("returns [] for a blank keyword without any network call", async () => {
    let called = 0;
    const provider = new Subf2mSubtitleProvider({
      fetchText: async () => {
        called += 1;
        return "";
      },
    });
    expect(await provider.search("   ")).toEqual([]);
    expect(called).toBe(0);
  });

  it("ignores a show with no Chinese tab", async () => {
    const provider = new Subf2mSubtitleProvider({
      fetchText: fakeFetchText({
        "searchbytitle": SEARCH_HTML,
      }),
    });
    // 所有剧集页都 404/没有中文 tab → 候选为空，不猜路径。
    expect(await provider.search("slow horses")).toEqual([]);
  });
});

describe("Subf2mSubtitleProvider.detail", () => {
  it("returns the archive download URL for an id seen in search", async () => {
    const provider = new Subf2mSubtitleProvider({
      fetchText: fakeFetchText({
        "searchbytitle": SEARCH_HTML,
        "/subtitles/slow-horses-season-4/chinese-simplified": LIST_HTML,
        "/subtitles/slow-horses-season-5/chinese-simplified": "",
        "/subtitles/slow-video-2014/chinese-simplified": "",
      }),
    });
    await provider.search("slow horses");
    const files = await provider.detail(3546100);
    expect(files).toHaveLength(1);
    expect(files[0]!.url).toBe(
      "https://subf2m.co/subtitles/slow-horses-season-4/chinese-simplified/3546100/download",
    );
    // 落盘侧只把 .zip 送进解包分支，所以文件名必须以 .zip 结尾。
    expect(files[0]!.filename.endsWith(".zip")).toBe(true);
  });

  it("returns [] for an id that never came from search (no path cache)", async () => {
    const provider = new Subf2mSubtitleProvider({ fetchText: async () => "" });
    expect(await provider.detail(3546100)).toEqual([]);
  });
});

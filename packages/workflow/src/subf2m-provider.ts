/**
 * subf2m.co (subscene 镜像) 字幕源 — 第二字幕源，纯 HTML 抓取，无 API、无 Token。
 *
 * 为什么需要它：ASSRT 是唯一内置源，一旦 ASSRT 没有某个冷门剧/新剧的中字，字幕链路
 * 就只能「宁缺毋错」地放弃。subf2m 提供社区上传的中字（`Chinese(Simplified)` 分类），
 * 下载端直出 zip，正好复用 `extractSubtitlesFromZip`。
 *
 * 与 ASSRT 的能力差异（决定了本模块的形状）：
 *  - **没有数字 id 入口**。`/subtitle/<id>` 与 `/subtitles/<id>` 都是 404，唯一可用路径
 *    是 `/subtitles/<slug>/<lang>/<id>`。而 `<slug>` 来自搜索页，所以「按 id 取详情」
 *    必须靠实例内的路径缓存（search 阶段填充）。缓存丢失时返回空，绝不猜路径
 *    —— 猜错会命中另一部剧的字幕，比没有更糟。
 *  - **只有 zip**。所有下载都是 `<detail>/download` → 302 → isubcdn 的压缩包，
 *    包内通常多集（实测 Slow Horses S04 为 6 集 .cn&en.ass）。
 *
 * 容错哲学与 ASSRT 一致：任何非命中（无结果 / 反爬拦截 / 网络异常 / 结构变化）
 * 一律返回空，绝不抛错，让上层软评判。
 */
import type { AssrtCandidate, AssrtSubtitleFile } from "./subtitle-provider.js";

const SUBF2M_BASE_URL = "https://subf2m.co";
const SUBF2M_FETCH_TIMEOUT_MS = 20000;
/** 浏览器 UA：subf2m 对空 UA / 明显脚本 UA 返回空列表。 */
const SUBF2M_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export type Subf2mFetchText = (url: string) => Promise<string>;

export interface Subf2mSubtitleProviderOptions {
  fetchText?: Subf2mFetchText;
  baseUrl?: string;
}

/** 搜索页一条命中：剧集页路径 + 展示名。 */
interface Subf2mTitleHit {
  path: string;
  title: string;
  year?: number;
}

/** 详情页一条字幕：完整详情路径（含 slug/lang/id）+ 该条的文件名清单。 */
interface Subf2mSubtitleEntry {
  detailPath: string;
  /** 该条字幕声明的文件名（页面上的 scrolllist，通常就是发布名）。 */
  fileNames: string[];
  language: string;
  /** 上传者备注里的语言描述（"S04, ass, cn & en, webdl"）。 */
  comment: string;
}

async function defaultSubf2mFetchText(url: string): Promise<string> {
  const response = await fetch(url, {
    method: "GET",
    headers: {
      "User-Agent": SUBF2M_USER_AGENT,
      Accept: "text/html,application/xhtml+xml",
      "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
    },
    signal: AbortSignal.timeout(SUBF2M_FETCH_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`subf2m request failed with HTTP ${response.status}`);
  }
  return response.text();
}

function stripTags(html: string): string {
  return html
    .replace(/<[^>]*>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** subf2m 的中文语言路径。繁体走同一分类，仍按简体抓（社区中字多为简）。 */
const CHINESE_LANG_PATH = "chinese-simplified";

export class Subf2mSubtitleProvider {
  private readonly fetchText: Subf2mFetchText;
  private readonly baseUrl: string;
  /** 详情路径缓存：数字 id → 完整详情路径。由 search 填充，detail 依赖它。
   *  只活在单个实例内：subf2m 没有按 id 反查的能力，重启后必须重新 search。 */
  private readonly detailPathById = new Map<number, string>();
  /** 该 id 的条目元数据（文件名清单），随 search 一起缓存，供 detail 复用。 */
  private readonly entriesById = new Map<number, Subf2mSubtitleEntry>();
  /** 已展开过的剧集路径（避免同一关键词内重复抓同一剧）。 */
  private readonly expandedTitlePaths = new Set<string>();

  constructor(options: Subf2mSubtitleProviderOptions = {}) {
    this.fetchText = options.fetchText ?? defaultSubf2mFetchText;
    this.baseUrl = options.baseUrl ?? SUBF2M_BASE_URL;
  }

  /** 按标题搜索，返回可喂给通用 acquisition 流程的候选。
   *
   *  subf2m 的「候选」粒度是**一条字幕包**（一个 detail 路径），不是一部剧。
   *  为了让上层 `search → rank → verify → land` 原样可用，这里把每条字幕包降维成
   *  与 ASSRT 同形状的候选（数字 id + title + lang），数字 id 从 detail 路径尾部取。
   */
  async search(keyword: string): Promise<AssrtCandidate[]> {
    const trimmed = keyword.trim();
    if (!trimmed) return [];
    const hits = await this.searchTitles(trimmed);
    if (hits.length === 0) return [];

    const out: AssrtCandidate[] = [];
    const seen = new Set<number>();
    // 只展开前几部剧：搜索页常混入同名/相近剧，全展开既慢又浪费配额。
    for (const hit of hits.slice(0, 3)) {
      if (this.expandedTitlePaths.has(hit.path)) continue;
      this.expandedTitlePaths.add(hit.path);
      const entries = await this.listChineseEntries(hit.path);
      for (const entry of entries) {
        const id = idFromDetailPath(entry.detailPath);
        if (id === null || seen.has(id)) continue;
        seen.add(id);
        this.detailPathById.set(id, entry.detailPath);
        this.entriesById.set(id, entry);
        out.push({
          id,
          title: titleForCandidate(hit, entry),
          lang: chineseLangLabel(entry),
          ...(hit.year !== undefined ? { releaseSite: "subf2m" } : {}),
        });
      }
      if (out.length >= 15) break;
    }
    return out;
  }

  /** 取一条字幕包的可下载文件。subf2m 只有整包 zip，所以恒定返回单条 zip 条目。
   *  路径缓存缺失（重启过 / 没走过 search）时返回空：宁可没字幕，也不错配。 */
  async detail(id: number): Promise<AssrtSubtitleFile[]> {
    const detailPath = this.detailPathById.get(id);
    if (!detailPath) return [];
    const entry = this.entriesById.get(id);
    const zipName = zipNameForEntry(entry, id);
    return [{ filename: zipName, url: `${this.baseUrl}${detailPath}/download` }];
  }

  /** 搜索页 → 剧集页命中（标题、年份、路径）。 */
  private async searchTitles(keyword: string): Promise<Subf2mTitleHit[]> {
    const url = `${this.baseUrl}/subtitles/searchbytitle?query=${encodeURIComponent(keyword)}`;
    let html: string;
    try {
      html = await this.fetchText(url);
    } catch {
      return [];
    }
    const hits: Subf2mTitleHit[] = [];
    const re = /<a href="(\/subtitles\/[^"\/]+)"[^>]*>([\s\S]{0,200}?)<\/a>/g;
    let match: RegExpExecArray | null;
    while ((match = re.exec(html)) !== null) {
      const path = match[1]!;
      const label = stripTags(match[2] ?? "");
      if (!label) continue;
      // 展示名形如 "Slow Horses - Season 4  (2022)"，年份在末尾括号里。
      const yearMatch = /\((\d{4})\)\s*$/.exec(label);
      const year = yearMatch ? Number.parseInt(yearMatch[1]!, 10) : undefined;
      hits.push({
        path,
        title: label.replace(/\s*\(\d{4}\)\s*$/, "").trim(),
        ...(year !== undefined && Number.isFinite(year) ? { year } : {}),
      });
    }
    return hits;
  }

  /** 剧集页 → 中文条目清单。语言 tab 是服务端渲染的，但某些剧根本没有中文 tab，
   *  这时返回空（不做繁简互猜）。 */
  private async listChineseEntries(titlePath: string): Promise<Subf2mSubtitleEntry[]> {
    const url = `${this.baseUrl}${titlePath}/${CHINESE_LANG_PATH}`;
    let html: string;
    try {
      html = await this.fetchText(url);
    } catch {
      return [];
    }
    const entries: Subf2mSubtitleEntry[] = [];
    // 每条字幕以 `<a class='download icon-download' href='/subtitles/<slug>/<lang>/<id>'>` 收尾，
    // 前面同一 <li class='item'> 内有文件名清单与备注。按**条目**（class='item'）
    // 分段 —— 不能按 `<li` 切，条目内部还有嵌套 <li>（文件名清单），会把文件名
    // 切到上一个块外面去。
    const blocks = html.split(/<li[^>]*class=['"]item\b[^>]*>/i);
    for (const block of blocks) {
      const hrefMatch = /class='download icon-download' href='([^']+)'/.exec(block);
      if (!hrefMatch) continue;
      const detailPath = hrefMatch[1]!;
      if (!/^\/subtitles\/.+\/\d+$/.test(detailPath)) continue;
      const fileNames: string[] = [];
      const nameRe = /<li>([^<]{1,400})<\/li>/g;
      let nameMatch: RegExpExecArray | null;
      while ((nameMatch = nameRe.exec(block)) !== null) {
        const name = (nameMatch[1] ?? "").trim();
        // Release names usually carry NO extension (plain `.srt`/`.ass` listings
        // are rarer), so accept either an explicit subtitle extension or an SxxEyy
        // marker. Short labels (language names, "Visited") are dropped here.
        if (!name) continue;
        const hasExt = /\.(srt|ass|ssa|vtt|sup|zip)$/i.test(name);
        const hasEpisode = /\bS\d{1,2}[ ._-]?E\d{1,3}\b/i.test(name);
        if (hasExt || hasEpisode) fileNames.push(name);
      }
      const comment = stripTags((/<p>([\s\S]{0,300}?)<\/p>/.exec(block) ?? [])[1] ?? "");
      const langMatch = /<span class='language [^']*'>([^<]+)<\/span>/.exec(block);
      entries.push({
        detailPath,
        fileNames,
        language: langMatch ? langMatch[1]!.trim() : "",
        comment,
      });
    }
    return entries;
  }
}

function idFromDetailPath(detailPath: string): number | null {
  const m = /(\d+)$/.exec(detailPath);
  if (!m) return null;
  const id = Number.parseInt(m[1]!, 10);
  return Number.isFinite(id) ? id : null;
}

function titleForCandidate(hit: Subf2mTitleHit, entry: Subf2mSubtitleEntry): string {
  const parts = [hit.title];
  const firstFile = entry.fileNames[0];
  if (firstFile) parts.push(firstFile);
  const label = parts.filter((p) => p.trim().length > 0).join(" · ");
  return label.length > 0 ? label : `subf2m #${idFromDetailPath(entry.detailPath) ?? "?"}`;
}

/** 语言标签对齐 ASSRT 的写法，让 rankCandidates 的中文加权直接生效。 */
function chineseLangLabel(entry: Subf2mSubtitleEntry): string {
  const haystack = `${entry.language} ${entry.comment}`.toLowerCase();
  const bilingual = /(cn|chinese|chi)\s*(&|and)\s*(en|english)/i.test(haystack) || /双语/.test(haystack);
  const traditional = /traditional|繁体|繁中/i.test(haystack);
  if (bilingual) return traditional ? "繁 英 双语" : "简 英 双语";
  return traditional ? "繁" : "简";
}

/** 落盘侧按扩展名分流：zip 名必须以 .zip 结尾才会走解包分支。 */
function zipNameForEntry(entry: Subf2mSubtitleEntry | undefined, id: number): string {
  const first = entry?.fileNames[0];
  if (first) {
    const base = first.replace(/\.(srt|ass|ssa|vtt|sup)$/i, "");
    return `${base}.zip`;
  }
  return `subf2m-${id}.zip`;
}

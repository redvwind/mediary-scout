/**
 * 多字幕源路由 —— 把「一个源」的既有链路（search / detail / land）扩展成多源，
 * 而不改动上层任何签名。
 *
 * 关键约束：`SubtitleAcquisitionPorts` 与 sandbox 都用**数字 candidateId** 作为键
 * （`transferSubtitle({ candidateId })`、`detail(id)`、落盘的 `sourceRef`）。subf2m 的
 * id 空间与 ASSRT 完全独立，且是外部站点的内部编号，两者必然撞号。因此这里做
 * **id 命名空间分区**：
 *
 *   [1, 1e9)            → ASSRT（真实 id，原样透传，旧行为零变化）
 *   [1e9, 2e9)          → subf2m（真实 id + SUBF2M_ID_OFFSET）
 *
 * 这样上层看到的仍然是一个连续的数字 id 空间，路由只需要比较区间，落盘侧也天然
 * 区分了来源（sourceRef 里带偏移，不会把两个站的同一编号混成一条）。
 */
import { AssrtSubtitleProvider, type AssrtCandidate, type AssrtSubtitleFile, type AssrtProviderPort } from "./subtitle-provider.js";
import { Subf2mSubtitleProvider } from "./subf2m-provider.js";

/** subf2m id 的偏移量。取 1e9：远大于任何真实 ASSRT id（当前最大约 7 位），
 *  又远小于 Number.MAX_SAFE_INTEGER，加法不会丢精度。 */
export const SUBF2M_ID_OFFSET = 1_000_000_000;

export interface MultiSourceSubtitleProviderOptions {
  /** ASSRT token。空/未配 = 不启用 ASSRT 源。 */
  assrtToken?: string;
  /** 是否启用 subf2m 源（无需 token）。 */
  subf2m?: boolean;
  /** 测试注入：替换 ASSRT 的 JSON 取数。 */
  assrtFetchJson?: (url: string) => Promise<unknown>;
  /** 测试注入：替换 subf2m 的 HTML 取数。 */
  subf2mFetchText?: (url: string) => Promise<string>;
}

/** Whether the subf2m source is on, from the environment.
 *
 *  Deliberately env-driven, matching how this project already switches optional
 *  capabilities on (`OPENLIST_RAPID_ENABLED`). Threading another boolean through
 *  every worker→runner→workflow call site buys nothing here: the deployment runs
 *  one account, and an explicit `subtitleSources` argument always wins over env
 *  (tests pass it directly). */
export function subf2mEnabledFromEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.MEDIA_TRACK_SUBF2M_ENABLED?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

/**
 * 组合多个字幕源，对外暴露单一 `AssrtProviderPort`。
 *
 * 任一源失败都只影响它自己的候选：`search` 逐源 try/catch，某源挂了仍返回其它源的
 * 结果；一个都没配则返回 undefined（调用方据此跳过整个字幕流程）。
 */
export function createMultiSourceSubtitleProvider(
  options: MultiSourceSubtitleProviderOptions,
): (AssrtProviderPort & { sources: readonly string[] }) | undefined {
  const assrt =
    options.assrtToken && options.assrtToken.trim() !== ""
      ? new AssrtSubtitleProvider({
          token: options.assrtToken,
          ...(options.assrtFetchJson ? { fetchJson: options.assrtFetchJson } : {}),
        })
      : null;
  const subf2m =
    options.subf2m === true
      ? new Subf2mSubtitleProvider(
          options.subf2mFetchText ? { fetchText: options.subf2mFetchText } : {},
        )
      : null;

  if (!assrt && !subf2m) return undefined;
  if (!assrt) return withSubf2mOnly(subf2m!);
  if (!subf2m) return withAssrtOnly(assrt);

  return {
    sources: ["assrt", "subf2m"],
    async search(keyword: string): Promise<AssrtCandidate[]> {
      const [assrtHits, subf2mHits] = await Promise.all([
        safe(() => assrt.search(keyword)),
        safe(() => subf2m.search(keyword)),
      ]);
      return [...assrtHits, ...subf2mHits.map(shiftCandidate)];
    },
    async detail(id: number): Promise<AssrtSubtitleFile[]> {
      if (isSubf2mId(id)) return subf2m.detail(id - SUBF2M_ID_OFFSET);
      return assrt.detail(id);
    },
  };
}

function withAssrtOnly(assrt: AssrtSubtitleProvider): AssrtProviderPort & { sources: readonly string[] } {
  return {
    sources: ["assrt"],
    search: (keyword: string) => assrt.search(keyword),
    detail: (id: number) => assrt.detail(id),
  };
}

function withSubf2mOnly(subf2m: Subf2mSubtitleProvider): AssrtProviderPort & { sources: readonly string[] } {
  return {
    sources: ["subf2m"],
    async search(keyword: string): Promise<AssrtCandidate[]> {
      return (await safe(() => subf2m.search(keyword))).map(shiftCandidate);
    },
    async detail(id: number): Promise<AssrtSubtitleFile[]> {
      if (!isSubf2mId(id)) return [];
      return subf2m.detail(id - SUBF2M_ID_OFFSET);
    },
  };
}

function isSubf2mId(id: number): boolean {
  return Number.isInteger(id) && id >= SUBF2M_ID_OFFSET && id < SUBF2M_ID_OFFSET * 2;
}

/** subf2m 候选的 id 平移到独立命名空间，展示名追加来源后缀，让 agent 与审计
 *  一眼看出这条不是伪射手的。 */
function shiftCandidate(candidate: AssrtCandidate): AssrtCandidate {
  return {
    ...candidate,
    id: candidate.id + SUBF2M_ID_OFFSET,
    releaseSite: candidate.releaseSite ?? "subf2m",
  };
}

async function safe<T>(fn: () => Promise<T[]>): Promise<T[]> {
  try {
    return await fn();
  } catch {
    return [];
  }
}

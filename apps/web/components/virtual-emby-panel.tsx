"use client";

import { useCallback, useEffect, useRef, useState, useTransition } from "react";
import { useRouter } from "../lib/use-router";
import { Check, Copy, DatabaseBackup, Eye, EyeOff, LoaderCircle, Power, RefreshCw } from "lucide-react";
import {
  getVirtualEmbyBackfillStatusAction,
  regenerateVirtualEmbyTokenAction,
  setDriveProviderPriorityAction,
  setVirtualEmbyEnabledAction,
  setVirtualEmbyPublishProvidersAction,
  startVirtualEmbyBackfillAction,
} from "../app/actions";
import type { VirtualEmbyBackfillJobSnapshot } from "../lib/virtual-emby-backfill-runner";
import { runAction } from "../lib/run-action";

export interface VirtualEmbyPanelProps {
  initialEnabled: boolean;
  initialServerUrl: string;
  username: string;
  initialToken: string;
  isOwner: boolean;
  isRemote?: boolean;
  counts: {
    movies: number;
    series: number;
    episodes: number;
  };
  unindexedSeasons?: number;
  unindexedCountError?: boolean;
  initialBackfillStatus?: VirtualEmbyBackfillJobSnapshot | undefined;
  /** Provider ids currently published (empty = publish every eligible drive). */
  initialPublishProviders?: string[];
  /** Drives the owner can publish from (provider + label only; no credentials). */
  availableDrives?: Array<{ id: string; provider: string; label: string | null; status: string }>;
  /** Brand-level provider priority deciding which drive new acquisitions land on when no
   *  explicit per-storage `drive_order` is configured. `null` = default (115 first). */
  initialProviderPriority?: string[] | null;
}

function formatBackfillMessage(
  backfill: VirtualEmbyBackfillJobSnapshot | null,
  unindexedSeasons: number,
  unindexedCountError: boolean,
): string {
  if (backfill?.status === "running") {
    const total = backfill.totalSeasons || unindexedSeasons;
    return `正在索引：${backfill.scannedSeasons} / ${total} 季 · 已新增 ${backfill.indexedEpisodes} 集…`;
  }
  if (backfill?.status === "completed") {
    const failNote = backfill.failedSeasons > 0 ? `（${backfill.failedSeasons} 季跳过/失败）` : "";
    const remainNote = unindexedSeasons > 0 ? ` · 仍有 ${unindexedSeasons} 季待索引` : "";
    return `✅ 上次同步完成：新入库 ${backfill.indexedSeasons} 季 · ${backfill.indexedEpisodes} 集${failNote}${remainNote}`;
  }
  if (backfill?.status === "failed") {
    return `❌ 历史片源索引失败：${backfill.fatalError ?? "未知错误"}`;
  }
  if (unindexedCountError) {
    return "暂时无法统计待索引历史目录，仍可点击手动触发同步";
  }
  return `检测到 ${unindexedSeasons} 个早期已获取目录尚未写入播放索引，同步后即可在 Emby 播放器直接观看`;
}

function parseServerEndpoint(rawUrl: string): { protocol: string; host: string; port: string } | null {
  try {
    const parsed = new URL(rawUrl);
    const protocol = parsed.protocol === "https:" ? "HTTPS" : "HTTP";
    const port = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
    return { protocol, host: parsed.hostname, port };
  } catch {
    return null;
  }
}

export function VirtualEmbyPanel({
  initialEnabled,
  initialServerUrl,
  username,
  initialToken,
  isOwner,
  isRemote = false,
  counts,
  unindexedSeasons = 0,
  unindexedCountError = false,
  initialBackfillStatus,
  initialPublishProviders,
  availableDrives,
  initialProviderPriority,
}: VirtualEmbyPanelProps) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [enabled, setEnabled] = useState(initialEnabled);
  const [token, setToken] = useState(initialToken);
  const [showToken, setShowToken] = useState(false);
  const [copiedField, setCopiedField] = useState<"url" | "host" | "user" | "token" | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [clientOrigin, setClientOrigin] = useState<string | null>(null);
  const [backfill, setBackfill] = useState<VirtualEmbyBackfillJobSnapshot | null>(
    initialBackfillStatus ?? null,
  );
  const [isStartingBackfill, setIsStartingBackfill] = useState(false);
  const [publishProviders, setPublishProviders] = useState<string[]>(initialPublishProviders ?? []);
  const [providerPriority, setProviderPriority] = useState<string[] | null>(
    initialProviderPriority ?? null,
  );

  useEffect(() => {
    setProviderPriority(initialProviderPriority ?? null);
  }, [initialProviderPriority]);

  useEffect(() => {
    setPublishProviders(initialPublishProviders ?? []);
  }, [initialPublishProviders]);

  useEffect(() => {
    setEnabled(initialEnabled);
  }, [initialEnabled]);

  useEffect(() => {
    setToken(initialToken);
  }, [initialToken]);

  useEffect(() => {
    setClientOrigin(window.location.origin);
  }, []);

  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const showStatus = useCallback((msg: string, ms = 3500) => {
    if (timerRef.current) clearTimeout(timerRef.current);
    setStatusMessage(msg);
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      setStatusMessage(null);
    }, ms);
  }, []);
  useEffect(
    () => () => {
      if (timerRef.current) clearTimeout(timerRef.current);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    },
    [],
  );

  useEffect(() => {
    if (backfill?.status !== "running") return;
    let active = true;
    let pollTimer: ReturnType<typeof setTimeout> | null = null;
    const poll = async () => {
      try {
        const res = await getVirtualEmbyBackfillStatusAction();
        if (!active) return;
        if (res.ok && res.snapshot) {
          setBackfill(res.snapshot);
          if (res.snapshot.status === "completed") {
            showStatus(
              `✅ 历史片源索引完成：新入库 ${res.snapshot.indexedSeasons} 季 · ${res.snapshot.indexedEpisodes} 集`,
              6000,
            );
            router.refresh();
            return;
          }
          if (res.snapshot.status === "failed") {
            showStatus(`❌ 历史片源索引失败：${res.snapshot.fatalError ?? "未知错误"}`, 6000);
            return;
          }
        }
      } catch {
        // Keep polling transiently
      }
      if (active) {
        pollTimer = setTimeout(() => {
          void poll();
        }, 2000);
      }
    };
    pollTimer = setTimeout(() => {
      void poll();
    }, 1500);
    return () => {
      active = false;
      if (pollTimer) clearTimeout(pollTimer);
    };
  }, [backfill?.status, router, showStatus]);

  const handleStartBackfill = async () => {
    if (isStartingBackfill || backfill?.status === "running") return;
    setIsStartingBackfill(true);
    try {
      const r = await runAction(
        () => startVirtualEmbyBackfillAction(),
        (msg) => showStatus(`❌ ${msg}`),
      );
      if (!r.ok) return;
      if (r.value.ok && r.value.snapshot) {
        setBackfill(r.value.snapshot);
        showStatus("⏳ 已在后台开始同步历史片源索引，可留在页面查看进度...", 4000);
      } else {
        showStatus(`❌ ${r.value.message ?? "启动同步失败"}`);
      }
    } finally {
      setIsStartingBackfill(false);
    }
  };

  const serverUrl = (clientOrigin ?? initialServerUrl).replace(/\/emby\/?$/i, "").replace(/\/+$/, "");
  const endpoint = parseServerEndpoint(serverUrl);

  const copyText = async (field: "url" | "host" | "user" | "token", value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedField(field);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = null;
        setCopiedField((prev) => (prev === field ? null : prev));
      }, 2000);
    } catch {
      showStatus("❌ 无法访问剪贴板，请手动复制");
    }
  };

  const handleToggle = () => {
    const nextEnabled = !enabled;
    startTransition(async () => {
      const r = await runAction(
        () => setVirtualEmbyEnabledAction(nextEnabled),
        (msg) => showStatus(`❌ ${msg}`),
      );
      if (!r.ok) return;
      if (r.value.ok) {
        setEnabled(nextEnabled);
        if (r.value.token) setToken(r.value.token);
        showStatus(nextEnabled ? "✅ 虚拟 Emby 服务已开启" : "✅ 虚拟 Emby 服务已关闭");
        router.refresh();
      } else {
        showStatus(`❌ ${r.value.message ?? "操作失败"}`);
      }
    });
  };

  const handleRegenerateToken = () => {
    startTransition(async () => {
      const r = await runAction(
        () => regenerateVirtualEmbyTokenAction(),
        (msg) => showStatus(`❌ ${msg}`),
      );
      if (!r.ok) return;
      if (r.value.ok && r.value.token) {
        setToken(r.value.token);
        setShowToken(true);
        showStatus("✅ 已重置访问令牌，旧客户端需重新填入新令牌", 5000);
        router.refresh();
      } else {
        showStatus(`❌ ${r.value.message ?? "重置失败"}`);
      }
    });
  };

  const handleSavePublishProviders = (next: string[]) => {
    startTransition(async () => {
      const r = await runAction(
        () => setVirtualEmbyPublishProvidersAction(next),
        (msg) => showStatus(`❌ ${msg}`),
      );
      if (!r.ok) return;
      if (r.value.ok) {
        setPublishProviders(next);
        showStatus(
          next.length === 0
            ? "✅ 已恢复：发布全部已连接网盘"
            : `✅ 已限制为 ${next.length} 类网盘发布`,
          4500,
        );
        router.refresh();
      } else {
        showStatus(`❌ ${r.value.message ?? "保存失败"}`);
      }
    });
  };

  const handleSaveProviderPriority = (next: string[] | null) => {
    startTransition(async () => {
      const r = await runAction(
        () => setDriveProviderPriorityAction(next),
        (msg) => showStatus(`❌ ${msg}`),
      );
      if (!r.ok) return;
      if (r.value.ok) {
        setProviderPriority(next);
        showStatus(
          next === null
            ? "✅ 已恢复默认优先级（115 优先）"
            : next.length === 0
              ? "✅ 已设为按连接顺序（无品牌偏好）"
              : `✅ 已保存 ${next.length} 类网盘优先级`,
          4500,
        );
        router.refresh();
      } else {
        showStatus(`❌ ${r.value.message ?? "保存失败"}`);
      }
    });
  };

  const maskedToken = token ? `${token.slice(0, 6)}${"•".repeat(16)}${token.slice(-4)}` : "";

  return (
    <div className="virtual-emby-panel">
      <div className="virtual-emby-head">
        <div className="virtual-emby-badges">
          <span className={`hub-badge ${enabled ? "tone-green" : "tone-muted"}`}>
            {enabled ? "已开启" : "未开启"}
          </span>
          <span className="panel-note">
            当前可播：{counts.movies} 部电影 · {counts.series} 部剧集（{counts.episodes} 集）
            {isRemote ? " · 外网仅展示 302 直链网盘" : ""}
          </span>
        </div>
        {isOwner ? (
          <button
            type="button"
            className={enabled ? "secondary-button" : "primary-button"}
            onClick={handleToggle}
            disabled={isPending}
          >
            {isPending ? (
              <LoaderCircle size={14} className="spin" aria-hidden />
            ) : (
              <Power size={14} aria-hidden />
            )}
            {enabled ? "关闭服务" : "开启虚拟 Emby"}
          </button>
        ) : null}
      </div>

      {enabled ? (
        <div className="virtual-emby-fields">
          {(unindexedSeasons > 0 ||
            unindexedCountError ||
            backfill?.status === "running" ||
            backfill?.status === "completed" ||
            backfill?.status === "failed") ? (
            <div className="virtual-emby-row">
              <label className="push-label">历史片源索引</label>
              <div className="virtual-emby-copy-line">
                <span className="panel-note" style={{ flex: 1 }}>
                  {formatBackfillMessage(backfill, unindexedSeasons, unindexedCountError)}
                </span>
                {isOwner &&
                (unindexedSeasons > 0 ||
                  unindexedCountError ||
                  backfill?.status === "running" ||
                  backfill?.status === "failed") ? (
                  <button
                    type="button"
                    className="secondary-button"
                    onClick={handleStartBackfill}
                    disabled={isStartingBackfill || backfill?.status === "running"}
                  >
                    {isStartingBackfill || backfill?.status === "running" ? (
                      <LoaderCircle size={13} className="spin" aria-hidden />
                    ) : (
                      <DatabaseBackup size={13} aria-hidden />
                    )}
                    {backfill?.status === "running" ? "索引中…" : "同步历史片源"}
                  </button>
                ) : null}
              </div>
            </div>
          ) : null}

          <div className="virtual-emby-row">
            <label className="push-label">发布盘位</label>
            <div className="virtual-emby-copy-line" style={{ flexWrap: "wrap", gap: 8 }}>
              {(() => {
                const providers = [
                  ...new Set((availableDrives ?? []).map((d) => d.provider)),
                ].sort();
                if (providers.length === 0) {
                  return <span className="panel-note">尚未连接任何网盘</span>;
                }
                const labelFor = (provider: string) => {
                  const drive = (availableDrives ?? []).find((d) => d.provider === provider);
                  return drive?.label ?? provider;
                };
                return providers.map((provider) => {
                  const checked = publishProviders.includes(provider);
                  return (
                    <label
                      key={provider}
                      className="panel-note"
                      style={{ display: "inline-flex", alignItems: "center", gap: 6, cursor: "pointer" }}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={!isOwner || isPending}
                        onChange={(e) => {
                          const next = e.target.checked
                            ? [...publishProviders, provider]
                            : publishProviders.filter((p) => p !== provider);
                          handleSavePublishProviders(next);
                        }}
                      />
                      {labelFor(provider)}
                    </label>
                  );
                });
              })()}
              {publishProviders.length > 0 ? (
                <button
                  type="button"
                  className="secondary-button"
                  disabled={!isOwner || isPending}
                  onClick={() => handleSavePublishProviders([])}
                >
                  恢复全部
                </button>
              ) : null}
            </div>
            <span className="panel-note">
              {publishProviders.length === 0
                ? "当前发布全部已连接网盘。勾选后仅发布所选盘位（例如只勾 115），其他盘的副本不会出现在播放器里，也无法通过直链绕过。"
                : `当前仅发布：${publishProviders.join(" / ")}。未勾选的网盘副本对播放器完全不可见。`}
            </span>
          </div>

          <div className="virtual-emby-row">
            <label className="push-label">落盘优先级</label>
            <div className="virtual-emby-copy-line" style={{ flexWrap: "wrap", gap: 8 }}>
              {(() => {
                const connectedProviders = [
                  ...new Set((availableDrives ?? []).map((d) => d.provider)),
                ];
                if (connectedProviders.length === 0) {
                  return <span className="panel-note">尚未连接任何网盘</span>;
                }
                const providerLabel = (provider: string) =>
                  (availableDrives ?? []).find((d) => d.provider === provider)?.label ?? provider;
                // Effective order: saved priority, else the built-in default.
                const effective =
                  providerPriority ?? ["pan115", "pan123", "guangya", "tianyi"];
                const ordered = [
                  ...effective.filter((p) => connectedProviders.includes(p)),
                  ...connectedProviders.filter((p) => !effective.includes(p)),
                ];
                const move = (index: number, delta: number) => {
                  const next = [...ordered];
                  const target = index + delta;
                  if (target < 0 || target >= next.length) return;
                  [next[index], next[target]] = [next[target]!, next[index]!];
                  handleSaveProviderPriority(next);
                };
                return (
                  <>
                    {ordered.map((provider, idx) => (
                      <span
                        key={provider}
                        className="panel-note"
                        style={{ display: "inline-flex", alignItems: "center", gap: 4 }}
                      >
                        <span
                          style={{
                            display: "inline-flex",
                            alignItems: "center",
                            gap: 6,
                            padding: "2px 8px",
                            borderRadius: 6,
                            background: idx === 0 ? "rgba(46,204,113,0.14)" : undefined,
                          }}
                        >
                          {providerLabel(provider)}
                          {idx === 0 ? <span style={{ opacity: 0.7 }}>首选</span> : null}
                        </span>
                        <button
                          type="button"
                          className="secondary-button"
                          disabled={!isOwner || isPending || idx === 0}
                          aria-label={`${providerLabel(provider)} 上移`}
                          onClick={() => move(idx, -1)}
                        >
                          ↑
                        </button>
                        <button
                          type="button"
                          className="secondary-button"
                          disabled={!isOwner || isPending || idx === ordered.length - 1}
                          aria-label={`${providerLabel(provider)} 下移`}
                          onClick={() => move(idx, 1)}
                        >
                          ↓
                        </button>
                      </span>
                    ))}
                    {providerPriority !== null ? (
                      <button
                        type="button"
                        className="secondary-button"
                        disabled={!isOwner || isPending}
                        onClick={() => handleSaveProviderPriority(null)}
                      >
                        恢复默认（115 优先）
                      </button>
                    ) : null}
                  </>
                );
              })()}
            </div>
            <span className="panel-note">
              新获取的影视优先落在排在首位的网盘（默认 115）。仅当您未在上方手工设过每盘顺序时生效；空间不足时自动落到下一个有余量的盘。
            </span>
          </div>

          <div className="virtual-emby-row">
            <label className="push-label">服务器地址（Emby）</label>
            <div className="virtual-emby-copy-line">
              <code className="virtual-emby-code">{serverUrl}</code>
              <button
                type="button"
                className="secondary-button"
                onClick={() => copyText("url", serverUrl)}
              >
                {copiedField === "url" ? <Check size={13} aria-hidden /> : <Copy size={13} aria-hidden />}
                {copiedField === "url" ? "已复制" : "复制"}
              </button>
              {endpoint ? (
                <button
                  type="button"
                  className="secondary-button"
                  onClick={() => copyText("host", endpoint.host)}
                  title="仅复制域名或 IP（适合网易爆米花 / VidHub 等拆分填写协议、地址、端口的播放器）"
                >
                  {copiedField === "host" ? <Check size={13} aria-hidden /> : <Copy size={13} aria-hidden />}
                  {copiedField === "host" ? "已复制域名" : "复制域名"}
                </button>
              ) : null}
            </div>
            {endpoint ? (
              <span className="panel-note">
                拆分填写（网易爆米花 / VidHub）：协议 <code>{endpoint.protocol}</code> · 地址{" "}
                <code>{endpoint.host}</code> · 端口 <code>{endpoint.port}</code>（路径留空或填 <code>/emby</code> 均可）
              </span>
            ) : null}
          </div>

          <div className="virtual-emby-row">
            <label className="push-label">用户名</label>
            <div className="virtual-emby-copy-line">
              <code className="virtual-emby-code">{username}</code>
              <button
                type="button"
                className="secondary-button"
                onClick={() => copyText("user", username)}
              >
                {copiedField === "user" ? <Check size={13} aria-hidden /> : <Copy size={13} aria-hidden />}
                {copiedField === "user" ? "已复制" : "复制"}
              </button>
            </div>
          </div>

          <div className="virtual-emby-row">
            <label className="push-label">访问令牌（在播放器中作为密码填入）</label>
            <div className="virtual-emby-copy-line">
              <code className="virtual-emby-code">{showToken ? token : maskedToken}</code>
              <button
                type="button"
                className="secondary-button"
                onClick={() => setShowToken((v) => !v)}
                aria-label={showToken ? "隐藏令牌" : "显示令牌"}
              >
                {showToken ? <EyeOff size={13} aria-hidden /> : <Eye size={13} aria-hidden />}
              </button>
              <button
                type="button"
                className="secondary-button"
                onClick={() => copyText("token", token)}
                disabled={!token}
              >
                {copiedField === "token" ? <Check size={13} aria-hidden /> : <Copy size={13} aria-hidden />}
                {copiedField === "token" ? "已复制" : "复制"}
              </button>
              <button
                type="button"
                className="secondary-button"
                onClick={handleRegenerateToken}
                disabled={isPending}
                title="重置访问令牌（旧令牌立即失效）"
              >
                <RefreshCw size={13} aria-hidden />
                重置
              </button>
            </div>
          </div>

          <div className="virtual-emby-tips">
            <p>
              <strong>播放器接入（网易爆米花 / VidHub / Infuse / Yamby / AfuseKt）：</strong>
              添加媒体服务器 → 选择 <strong>Emby</strong> → 直接填上方地址（支持根地址直连，无需 <code>/emby</code>；网易爆米花等拆分表单按上方协议 / 地址 / 端口填写，注意将默认端口改为{" "}
              <code>{endpoint?.port ?? "443"}</code>），用户名填 <code>{username}</code>，密码填上方
              <strong>访问令牌</strong>（已设访问密码时也可直接用登录密码）。
            </p>
            <p>
              <strong>网盘播放策略：</strong>
              115 / 123 / 光鸭 / 天翼走 <strong>302 直链</strong>（局域网与外网 Mediary Connect 均支持，零服务器流量）；夸克 / UC 走{" "}
              <strong>流式 Range 代理</strong>，仅在局域网内可用（外网隧道访问时自动隐藏）。同一影片多盘并存支持切换版本，某盘文件被删会自动故障转移，且巡检不会把你手动删掉的影片重新下回来。
            </p>
          </div>
        </div>
      ) : (
        <p className="panel-note" style={{ marginTop: 10 }}>
          开启后，无需安装 Emby、无需配置 STRM 或 CloudDrive2/rclone 挂载、无需扫库：直接用网易爆米花 / Infuse / VidHub 连接本机即可看你六个网盘里的全部影视。
        </p>
      )}

      {statusMessage ? (
        <p className="panel-note" style={{ marginTop: 10 }}>
          {statusMessage}
        </p>
      ) : null}
    </div>
  );
}

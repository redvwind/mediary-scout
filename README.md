<p align="center">
  <img src="docs/images/hero.svg" alt="巡影 · Mediary Scout" width="600">
</p>

<p align="center">
  <b>巡影 · Mediary Scout</b><br>
  <b>给你自己网盘用的 agent 驱动媒体库。</b>
</p>

<p align="center">
  <a href="https://github.com/fancydirty/mediary-scout/actions/workflows/ci.yml"><img src="https://github.com/fancydirty/mediary-scout/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/fancydirty/mediary-scout/releases/latest"><img src="https://img.shields.io/github/v/release/fancydirty/mediary-scout?display_name=tag" alt="最新版本"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-0BSD-blue" alt="license"></a>
</p>

<p align="center">
  <a href="https://github.com/fancydirty/mediary-scout/releases/latest">📥 下载</a> ·
  <a href="https://mediaryscout.app">🌐 官网</a> ·
  <a href="https://demo.mediaryscout.app">🔭 在线 Demo</a> ·
  <a href="README.en.md">English</a>
</p>

> ### 关于本仓库（redvwind fork）
>
> 这是 [`fancydirty/mediary-scout`](https://github.com/fancydirty/mediary-scout) 的**个人自部署分支**，不是上游官方仓库。
> 上游的版本、文档、issue 处理都以**上游仓库**为准；本 fork 只承载「家庭 NAS 场景」的定制与试验性改动。
>
> - 上游原版：<https://github.com/fancydirty/mediary-scout>
> - 上游文档：<https://mediaryscout.app>
> - 本 fork 的改造清单与进度：见下方 **[改造路线图](#改造路线图-fork-专属)**
>
> 如果你是来找上游项目的，请直接去上游仓库；下面的内容仍然适用于上游软件本体。

你说要哪部电影、剧或番，agent 自己去搜资源，挑最合适的转存进你自己的网盘（夸克 / UC / 115 / 光鸭 / 123 / 天翼），转完读回来确认真的到了，之后缺哪集还会接着补。内置[零扫库虚拟 Emby](docs/virtual-emby.md)，打开网易爆米花 / Infuse / Yamby / VidHub 等播放器直连就能看。

点击前往下载：[GitHub Releases](https://github.com/fancydirty/mediary-scout/releases/latest)（macOS / Windows 桌面版）

点击前往赏饭：[要饭嘛，不寒碜](docs/support/README.md)

交流：本项目积极参与并认可 [LINUX DO 社区](https://linux.do)，许多用户在那里自部署、交流网盘经验，部署问题也能很快得到回应。 [![认可 LINUX DO](https://img.shields.io/badge/LINUX%20DO-认可-2ecc71?style=flat&labelColor=1f1f1f)](https://linux.do)

![巡影：搜片 → 点获取 → agent 自动搜索、转存、验证落进你的网盘](docs/images/demo.gif)

## 安装

### 桌面版（最省事）

| 平台 | 下载 | 说明 |
|---|---|---|
| macOS（Apple 芯片） | [.dmg](https://github.com/fancydirty/mediary-scout/releases/latest) | 已签名公证，直接打开 |
| Windows（x64） | [.exe](https://github.com/fancydirty/mediary-scout/releases/latest) | 未签名，SmartScreen 弹窗时点「仍要运行」 |

安装后打开 → 在设置里连网盘、填 AI 模型 → 搜片点「获取」。有新版本时应用会提示你下载。

### Docker（NAS / 软路由 / 服务器）

```bash
git clone https://github.com/fancydirty/mediary-scout && cd mediary-scout
docker compose up -d
```

打开 `http://<主机IP>:3000`，在设置里配置。以后在 **设置 → 更新** 里一键升级，也可以设成每天自动更新。国内构建加速、Tailscale / Cloudflare Tunnel 远程访问、多用户、备份，以及让 AI agent 替你部署的提示词，都在 **[部署指南](docs/deploy.md)**。

| | 桌面版 | Docker |
|---|---|---|
| 适合 | 自己用，Mac / Windows | NAS、服务器，常开 |
| 定时巡检补缺 | 应用开着时才跑 | 24 小时 |
| 多用户 | 不支持 | 支持 |
| 手机、出门访问 | 仅本机 | Tailscale / Cloudflare Tunnel |

两种形态下，自带 OpenAI 兼容的 AI 模型接口都是可选升级（key 只存在你自己的实例里）。未配置 AI 模型时，默认使用 Kilo Code 的公共免费模型池（无需注册；获取任务的对话上下文——搜索查询、任务与留言内容、候选结果、文件名等——会发送给 Kilo 及其上游模型提供商）。影视信息开箱即用。资源搜索用 PanSou：Docker 版自带一个，桌面版默认用公共实例，可以在设置里换成你自己的；可选再接 Prowlarr 找磁力。

## 支持的网盘

连接多个网盘时，agent 会自动联合各盘资源池并按实时剩余容量与画质分配落盘，也可以跨盘凑齐同一季（[多网盘联合获取详解](https://mediaryscout.app/features/multi-drive-agent/)）：

- **夸克**：分享链转存，扫码登录，PanSou 上资源最多。
- **UC网盘**：分享链转存，扫码登录，免费容量大。
- **115**：分享链 + 磁力，扫码登录。
- **123网盘**：分享链 + 磁力，免费账号也能转存，扫码登录。[连接教程](docs/deploy.md#123网盘连接)
- **光鸭云盘**：分享链 + 磁力，粘 token 登录。[连接教程](docs/deploy.md#光鸭云盘guangyapan连接)
- **天翼云盘**：分享链转存，扫码登录，电影资源偏少。[连接教程](docs/deploy.md#天翼云盘连接)

各盘资源量对比、为什么只支持这六家：[追剧用哪个网盘好](https://mediaryscout.app/guides/which-cloud-drive/) · [网盘评估](docs/drive-brand-evaluations.md)。

## 更多文档

- [官网指南中心](https://mediaryscout.app/guides/)：[NAS / Docker 部署教程](https://mediaryscout.app/guides/docker-nas-deploy/) · [网盘与搜索源配置](https://mediaryscout.app/guides/cloud-drive-setup/) · [与 MoviePilot / Sonarr 对比](https://mediaryscout.app/compare/mediary-scout-vs-moviepilot-sonarr/)
- [内置虚拟 Emby](docs/virtual-emby.md)：零 STRM、零挂载、零扫库，播放器直连六大网盘与外挂字幕
- [部署指南](docs/deploy.md)
- [Agent API](https://mediaryscout.app/features/agent-api/)（[仓库文档](docs/agent-api.md)）：让 Claude Code、Codex、OpenClaw 等 agent 直接操作巡影
- [AI 选源与外挂字幕](https://mediaryscout.app/features/smart-search-and-subtitles/) · [搜索与网页查证](docs/web-research.md)：描述也能找片；官方不分季的作品怎么对集号
- [架构速览](docs/architecture.md)

## 改造路线图（fork 专属）

本 fork 由自部署使用者维护，目标是把「多网盘混存」收敛成「**115 为主、夸克兜底**」的稳定播放链路。上游是通用多盘方案，本 fork 是单向度的深度定制，两者会长期存在差异。

### 在做什么

| # | 目标 | 为什么 | 状态 |
|---|---|---|---|
| 1 | **虚拟 Emby 只发布指定盘位** | 多盘共用时，同名低质副本会混进播放器列表，体验不可控 | ✅ 已完成（[PR #1](https://github.com/redvwind/mediary-scout/pull/1)） |
| 2 | **115 优先选源** | 115 直链稳定、秒传可用，应作为首选落地盘 | ✅ 已完成（[PR #2](https://github.com/redvwind/mediary-scout/pull/2)） |
| 3 | **夸克 → 115 转存兜底** | 夸克资源多但直链弱；有的片子只能从夸克找到 | ✅ 已完成（[PR #12](https://github.com/redvwind/mediary-scout/pull/12)，8/8 集真机验证） |
| 4 | **虚拟 Emby 仅挂 115** | 依托第 1 项的白名单，把播放面收敛到单一盘位 | 🚧 待验收 |
| 5 | **多源字幕自动匹配** | 外挂字幕是本场景刚需，单源命中率不够 | 📋 计划中 |

### 阶段 1：虚拟 Emby 发布盘位白名单 ✅

新增账号级设置 `virtual_emby_publish_providers`，决定虚拟 Emby **只发布哪些盘位**的内容。

关键设计：白名单是**硬过滤**而非排序。列表渲染（`loadAccountCatalog`）与直连播放解析（`loadPlayableCopiesForItem`）两处同时过滤——否则会出现「界面上看不见、但拿到 item id 仍能直链播放」的漏洞。

未设置或设为空 → 不限制，维持原行为，对既有部署零破坏。

### 阶段 2：115 优先选源 ✅

新增账号级「网盘品牌优先级」（`drive_provider_priority`），让 115 成为默认落盘与播放首选。

此前落盘盘位只由「连接先后」决定（`createdAt` 升序）——谁先连谁优先，与盘本身能力无关。现在改为三级优先级：

1. **显式 `drive_order`**（storageId 列表）—— 用户手工指定过就照办，不覆盖；
2. **`drive_provider_priority`**（品牌列表）—— 未设置则用内置默认 `[pan115, pan123, guangya, tianyi]`；
3. **`createdAt`**（连接顺序）—— 最终兜底。

设置页可拖拽调整顺序、标「首选」、一键恢复默认。与阶段 1 的区别：阶段 1 管「发布什么」，阶段 2 管「优先存哪」。

### 阶段 3：夸克 → 115 转存兜底 ✅

目标：当 115 侧没有可用资源、或质量明显低于夸克侧时，先在夸克转存，再把它落到 115。

#### 已完成的第一个子项：标记「无可用盘」候选

在 115-only 账号里，夸克/天翼/UC 的分享链**根本无法落盘**（转存必抛 `SANDBOX_NO_COMPATIBLE_DRIVE`）。以前 AI 只能靠试错发现，浪费一次 transfer 尝试。现在候选一进视野就带 `❌无可用盘` 标记与图例说明，AI 直接跳过。

关键设计：**只标记，不过滤**。「这部片只存在于我没连的盘上」本身就是重要信息，直接删会让 AI 误报「无资源」。

#### 后续子项的技术约束

跨盘搬运受 API 能力限制，三条路径：

| 方案 | 做法 | 代价 |
|---|---|---|
| A. 优先找 115 分享链 | 同片若在 115 也有分享，直接 `receiveShare` 秒转 | 实现简单；但「只有夸克有」的片子救不了 |
| B. 经 OpenList 走 115 秒传 | 夸克侧算 SHA1 → 拼种子 → `POST /api/fs/seed/rapid_upload` | 需自建 OpenList；命中时不落盘不耗带宽 |
| C. 下载到 NAS 再上传 | 夸克直链 → NAS → 上传 115 | 吃带宽磁盘，大文件慢，但通用 |

事实依据：

- **115 Open 支持 SHA1 秒传。** `drivers/115_open` 的 `Put()` 内建 `UploadInit{FileID: 整文件 SHA1, PreID: 128 KiB 前缀 SHA1}`；115 返回 `status 2` 即命中，文件直接落到账号内，不传内容。
- **需要两步握手。** 115 对已识别哈希的请求回 `status 6/7/8`，给出区间 `SignCheck` 与 `SignKey`；须再发一次带 `SignKey` + 该区间 SHA1（`SignVal`）的 `UploadInit` 才转 `status 2`。处理不当会让所有「云端已有」的文件报失败。
- `Pan115StorageApi`（Scout 内置的分享链/离线接口）确实只有 `receiveShare` 与 `addOfflineTask`，但**这不等于 115 没有上传能力** —— 上传与秒传要走 115 开放平台，Scout 侧通过 OpenList 复用，不必自己实现协议。
- **实测**（2026-12-13）：1.5 GiB 文件真传 115 → 删除 → 种子秒传，`{"method":"rapid_upload"}`，9.3 s，复核云端 1610612736 字节且 SHA1 一致，零重传。
- **源必须是代理型存储**：OpenList 的 SSRF 校验要求 302 同 host，115 自己的 `/d/` 会 302 到 `*.115cdn.net` 被拦；夸克与 Local 的 `/d/` 是 206 代理流，可用。
- 大文件需放开 OpenList 的 `seed_max_content_size`（默认 1 GiB，本实例设 100 GiB）。

### 阶段 4：端到端验收

真实 Emby 客户端 + 真实 115 账号 + 真实剧集，确认：列表只出现 115 源、点开能播、缺集能补、字幕能挂上。

### 进度记录

本表随开发更新。当前里程碑：

- **2026-12-13** —— 阶段 1 完成，[PR #1](https://github.com/redvwind/mediary-scout/pull/1) 已提交，CI 全绿（含真 Postgres 16 下的 `.pg.test.ts`）。
- **2026-12-13** —— 阶段 2 完成，[PR #2](https://github.com/redvwind/mediary-scout/pull/2)（stacked on #1），新增 11 个单测，全量 5127 passed。
- **2026-12-13** —— 阶段 3 前置完成：候选「无可用盘」标记（随 #2 合入），新增 4 个单测。
- **2026-12-13** —— 阶段 2/3 前置均合入 `main`（#1 `999e34c1`、#2 `839b6a42`、#3 `46474f30`）。
- **2026-12-13** —— 方案 B 可行性实测通过：OpenList 种子秒传 1.5 GiB 真机命中，零重传（见上「事实依据」）。跨盘搬运不再受「115 无上传能力」限制。
- **2026-12-16** —— 跨盘镜像（「只有夸克有」→ 自动落 115）**完整实现并端到端验证**：夸克分享链落地夸克后，按集号比对 115 季目录，逐集经 OpenList 种子秒传镜像到 115。真机实跑《欲罢不能：巴西篇》S2，**8/8 集全部落地 115**（`method:rapid_upload`，自动对齐库根 `/115/<账号>/TV/...`），零重复。修复覆盖四处：镜像适配器此前从未实现（协调器在 `?.mirrorEpisode` 处静默退出）、镜像候选按 id 映射（跨盘 id 空间不一致全 miss，改为按 episodeCode）、OpenList 异步种子任务 `task not found` 需回退读磁盘 `.oss`、`OPENLIST_TARGET_MOUNT`/`QUARK_MOUNT` 需含账号容器前缀。

## 免责声明

巡影是开源、自部署的软件，不提供、也永远不会提供托管服务：你自己跑实例，自带网盘和 AI 模型的凭证。它做的就是你本可以在自己网盘里手动完成的那些文件操作。详见[项目定位](docs/distribution-and-legal-positioning.md)。与 115、夸克、UC、光鸭、123、天翼、TMDB 及任何索引器均无隶属关系。

## 致谢

### 上游项目

- [fancydirty/mediary-scout](https://github.com/fancydirty/mediary-scout)：本项目前身。本 fork 的全部代码基础来自它，采用 0BSD 许可证
- [fancydirty/subtitle-scout](https://github.com/fancydirty/subtitle-scout)：多源字幕搜索（AGPL-3.0，需独立进程运行）

### 依赖与服务

- [PanSou](https://github.com/fish2018/pansou-web)：资源搜索后端
- [Prowlarr](https://github.com/Prowlarr/Prowlarr)：索引器管理（可选）
- [p115client](https://github.com/ChenyangGao/p115client)：115 API 参考
- [p123client](https://github.com/ChenyangGao/p123client)：123网盘 API 参考
- [AList](https://github.com/AlistGo/alist)：光鸭云盘 API 参考（`drivers/guangyapan`）
- [OpenList](https://github.com/OpenListTeam/OpenList)：挂载与 STRM 生成（本部署单独运行，非本项目依赖）
- [cloud189-auto-save](https://github.com/1307super/cloud189-auto-save) / [cloudpan189-api](https://github.com/tickstep/cloudpan189-api)：天翼云盘 API 参考
- [TMDB](https://www.themoviedb.org/)：影视元数据（本产品未获 TMDB 认证或背书）
- [ASSRT](https://assrt.net/)：字幕搜索 API（可选）

### 本 fork 的参考与借镜

- [MoviePilot](https://github.com/jxxghp/MoviePilot)：国内自建媒体库的先驱，许多设计思路（转存、识别、字幕）均在参考之列
- [LINUX DO 社区](https://linux.do)：自部署经验与踩坑记录的重要来源

### 工具

- 本 fork 的部分开发与调试由 [OpenClaw](https://github.com/openclaw/openclaw) 协助完成

## Star History
<a href="https://www.star-history.com/?repos=fancydirty%2Fmediary-scout&type=date&legend=top-left">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=fancydirty/mediary-scout&type=date&theme=dark&legend=top-left&sealed_token=SyhZxdVgoG8rffU_0ypYi7eroHlPNo9kj1V0_4F2L1vJ_C_Yw_DBBmDqGADi7kl916TTZJ8nmCCIK6osu_tfo__vf8AfSlwqk176hnpqc_oIg_PcmKuulA" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=fancydirty/mediary-scout&type=date&legend=top-left&sealed_token=SyhZxdVgoG8rffU_0ypYi7eroHlPNo9kj1V0_4F2L1vJ_C_Yw_DBBmDqGADi7kl916TTZJ8nmCCIK6osu_tfo__vf8AfSlwqk176hnpqc_oIg_PcmKuulA" />
    <img alt="Star History Chart" src="https://api.star-history.com/chart?repos=fancydirty/mediary-scout&type=date&legend=top-left&sealed_token=SyhZxdVgoG8rffU_0ypYi7eroHlPNo9kj1V0_4F2L1vJ_C_Yw_DBBmDqGADi7kl916TTZJ8nmCCIK6osu_tfo__vf8AfSlwqk176hnpqc_oIg_PcmKuulA" />
  </picture>
</a>

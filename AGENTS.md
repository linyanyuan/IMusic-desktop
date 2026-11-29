# AGENTS.md — 本仓库的 agent 工作导引

> **这份文件是给新会话用的**：pi 会自动加载工作目录（及其父目录）的 `AGENTS.md`，
> 所以哪怕上下文为空，也请先读完这一页再动手 —— 它省下的是「通读代码来了解项目」那一步。
>
> 分工：**本文件 = 项目导引 + 不变量 + 工作约定**；
> `.agents/skills/imusic-electron-verify/SKILL.md` = 真机验收 / 发版 / 假故障排查的详细流程（需要时再读）。

## 0. 这是什么

IMusic Desktop：多音源音乐播放器（网易云 / B站 / GDStudio / ChKSz / Meting）。**一个仓库两套前端**，
发布渠道互相独立（细节见 `README.md` 开头，不要混）：

| 前端 | 目录 | 角色 | 发版 |
|---|---|---|---|
| Flutter 桌面版 | `lib/` `windows/` | 老用户线上版本，**也是行为基准** | 脚本 → 自建服务器 `60.205.218.90:8787` |
| **Electron + React 版** | `electron-app/` | **当前开发主线** | `v2.3.x` tag → GitHub Actions → GitHub Releases |

- ⚠️ `electron-app/` **只存在于 `feat/electron-ui-rewrite` 分支**；在 `main` 上找不到它不是文件丢了。
- ⚠️ **electron-app 是 Flutter 版的移植**：判断「哪种行为才对」时，仲裁依据是 `lib/` 里的 Dart 实现。
  Electron 端比 Dart 多出来的判断，都要先问一句「Dart 也这么做吗」。
- 当前版本 **2.3.10**（2026-10-16）。近期交付：离线缓存、ChKSz 多 Key 池、16 条代码评审修复。

## 1. 常用命令（工作目录 `electron-app/`）

| 目的 | 命令 |
|---|---|
| 类型检查 | `npm run typecheck`（tsc ×2：渲染层 + electron 主进程） |
| 单元测试 | `npm test`（`tests/run.mjs`：esbuild 打包 `tests/*.test.ts` → `node --test`；当前 220 条） |
| 构建 | `npm run build`（typecheck + vite build + copy-preload） |
| 本地开发 | `npm run dev`（= `electron:dev`）：Electron 由 vite-plugin-electron 自己拉起，**不要另起 `electron .`** |
| 真机验收 | `./node_modules/electron/dist/electron.exe qa/launch-app.cjs <port>` + `node qa/cdp-eval.mjs "<js>" <port>`（见 skill 第一、二节） |
| 发版 | `scripts/release_electron.ps1 -Version X -ChangelogFile <md>`（见 skill 第四节） |

## 2. electron-app 架构地图（改代码前先看这里）

三层，职责清晰，**改动要落在正确的一层**：

### 2.1 主进程（`electron/`）

| 文件 | 职责 |
|---|---|
| `main.ts` | frameless 窗口、单实例锁、session 请求头统一处理、CSP、鼠标侧键前进/后退、`webSecurity: !isDev` |
| `headers.ts` | `onBeforeSendHeaders`：按域名注入 `Referer`（B站/网易云等）、剥离 Cookie —— **这是「B站直链可流播」的关键** |
| `cacheProtocol.ts` | `imusic-audio://` 特权协议：本地缓存音频的 Range/206 流式读取 + 完整性校验 |
| `audioCache.ts` | 音频缓存：并发 2 下载、`.part` + rename 原子替换、元数据索引 `cache-index.json`（原子写）、过期清理 |
| `downloadQueue.ts` | 下载并发控制（默认 2） |
| `windowIpc.ts` / `lyricsWindow.ts` / `shortcuts.ts` | 窗口控制、桌面歌词窗、全局热键 |
| `update.ts` / `zipUpdaterScript.ts` | 应用内更新：拉远端 manifest（走 `net.fetch`）、host 白名单、下载校验 sha256、自替换 |
| `preload.cjs` | `contextBridge` 暴露 `window.imusicAPI`（接口类型在 `src/types/imusic-api.d.ts`） |

### 2.2 服务层（`src/services/`，纯 TS、可 `node --test` 单测）

| 文件 | 职责 |
|---|---|
| `runtime.ts` | 手写 DI：懒创建 settings/auth/music/library 单例，用回调打破循环依赖 |
| `musicService.ts` | 按 id 前缀分发到各 provider；空 id 过滤 |
| `hybrid.ts` | 元数据 Fallback（Meting → Default）+ 播放源融合（Bilibili / GDStudio / ChKSz / Netease） |
| `bilibili.ts` | 播放地址解析（含 PCDN 规避 `pickBestMediaUrl`）、综合热歌榜 |
| `gdstudio.ts` / `meting.ts` / `netease.ts` / `chksz.ts` | 各音源 client；网易云走**无需鉴权**的公开接口（Referer 由主进程注入） |
| `chkszKeyPool.ts` | ChKSz 多 Key 池：轮询分摊 + 401/403/429 冷却 60s 自动切换（纯逻辑、时间源可注入） |
| `library.ts` | 我的曲库：乐观更新 + 变更队列 + generation + 实体认领（`songsShareIdentity`） |
| `auth.ts` / `appSettings.ts` / `tastePreferences.ts` / `storage.ts` | 账号、设置（含 Key 池存储与旧单 key 迁移）、口味偏好、存储抽象 |
| `fallback.ts` / `collectionLyrics.ts` / `lrcTimestamp.ts` | 兜底、合集歌词、LRC 时间轴处理 |

### 2.3 状态与视图（`src/state/`、`src/contexts/`、`src/components/`、`src/views/`）

- `state/route.tsx`：**Shell 内路由**（不是 react-router）——`DeskRoute` 单 Shell 覆盖 10 个视图 + 前进/后退历史；专注模式是把路由换成 `FocusView`（**这会导致被覆盖的视图卸载重建**，跨卸载的状态必须放在组件外，例如 `state/categoryTab.ts`）。
- `state/hooks.ts`：服务 → React 粘合层，`useSubscription`（版本号触发重渲染）暴露 `useLibrary/useAuth/useSettings`。
- `contexts/PlayerContext.tsx`：**唯一的 context 文件**，播放引擎；内部再分 `PlayerTimeContext`（进度值单独一层，避免 `timeupdate` ~4Hz 让所有列表重渲染）。
- `state/` 其余：`shortcuts.ts`（inApp/global 拆分）、`update.ts`、`notice.ts`（全局提示条）、`likeAction.ts`（收藏统一入口 + 登录门）、`offlineCache.ts`（离线缓存胶水）、`playPlaylist.ts`、`lyrics.ts`、`genres.ts`（分类唯一数据源）、`featured.ts`、`history.ts`、`songUtils.ts`、`format.ts`、`color.ts`。
- `styles/tokens.css`：设计 token（颜色/圆角/阴影）—— **组件里只用 token 类，不写 hex**。

## 3. 不变量与硬约束（违反会出真 bug）

1. **渲染层 fetch + 主进程注入 Referer**：音乐数据请求在渲染进程发，B站等需要请求头的音源靠 `headers.ts` 统一注入 —— 所以 `<audio src="直链">` 能直接流播（Flutter 端必须先整首下载）。
2. **不用 transform 做视图切换/动画**：视图切换只用 opacity；任何含 `position: fixed` 后代的祖先都不能加 `transform`。
3. **服务层每次实时读设置**，不得在启动时快照（Dart 端是响应式 provider 语义）。
4. **跨卸载状态必须放在组件外**（专注模式/路由切换会卸载视图）；必须是**有限 key 集合**（如分类 key），否则会变成永不回收的全局缓存。
5. **不要用 rAF 作为唯一收尾机制**：窗口隐藏/最小化时 Chromium 停发 rAF，promise 链会永久挂起（真实案例：音量斜坡 → 最小化时全局热键切歌无反应）。要有挂钟定时器兜底。
6. **`Cover` 的 `size<=0` 约定**：表示「不写内联宽高，由父容器决定」，别自作聪明补 width/height。
7. **判断「是否已收藏」用 `library.isLiked(song)`**（内部走 `songsShareIdentity`）：B站分P id 带 `:pN` 后缀，严格 id 比较会误判。
8. **写文件要原子**（同类目录内 `.tmp`/`.part` + rename）；**命中路径避免重复整表读写**（缓存索引曾每次命中读两遍）。
9. **CSP（`index.html`）要显式放行后端 http 源**：`img-src` 少了 `http://60.205.218.90:8787` 会导致头像被静默拦截，回退字母头像。
10. **dev 与打包版是两个世界**：dev 页面是真实 web origin（`webSecurity: !isDev` 才让接口可用）、localStorage 按 origin 隔离（dev 里默认未登录 + 没有 Key）。排查「dev 请求不到数据」先读 skill 第二·补节。
11. **全局热键只注册 `scope:'global'` 的动作**；`inApp` 的（Space/F）留在渲染层，否则会抢占系统热键。
12. **更新器**：走 `net.fetch`（Node fetch 不读系统代理）、下载 URL 必须过 host 白名单、校验 sha256。

## 4. 工作方式约定（用户偏好，照做）

- **主 agent 只做方案设计 + 验收**，具体实现派子 agent；子 agent 模型用 `workbuddy/cn:deepseek-v4.1-flash`（不是官方 deepseek-flash）。
- 派活要求：**写明「只准改这几个文件」+ 明确禁止触碰的并行在制品 + 验证命令 + 禁止事项**，按「域」分组（一个域一个 agent），三四个并行最舒服。
- **子 agent 不得跑 `npm test` / `npm run build`**（`tests/run.mjs` 把全部测试打包进共享的 `tests/dist/`，并行会互相覆盖）；子 agent 只跑 `npm run typecheck`，要验证新测试就把自己的测试文件用 esbuild 单独打包到**仓库外**再 `node --test`。**全量测试与构建由主 agent 统一跑。**
- **验收 = 主 agent 亲自**：typecheck + 全量测试 + 逐行看 diff + 真机 CDP 验证（子 agent 的「我跑过了」只是自述）。
- 评审意见先自己读代码核实是否成立，再决定改法；涉及「哪种行为才对」比对 `lib/` 的 Dart 实现。
- **多会话纪律**：仓库里常同时有别的 agent 会话在改文件。提交前 `git status --short` + `git diff --stat` 逐条确认归属，只 `git add` 自己明确改动的路径，**禁止 `git add -A`**。
- 提交信息用中文 conventional commits（如 `feat(electron): …`、`fix(electron): …`）。
- 改 `scripts/*.ps1` 必须用 **Windows PowerShell 5.1**（`powershell`，不是 `pwsh`）验证，文件存成 **UTF-8 with BOM**。

## 5. 别重新读代码 —— 持久知识都在这些地方

| 来源 | 内容 | 怎么用 |
|---|---|---|
| **项目记忆**（`ctx_memory`） | 百余条已沉淀的规则/架构/约束/配置事实（还在增长），但会话里**只自动注入最近的一小部分**（约 20 条） | 用 `ctx_search` 按意图检索（sources: memory），关键词带上路径/符号名——别只凭注入的那几条干活 |
| **技能** `.agents/skills/imusic-electron-verify/SKILL.md` | 真机验收（CDP/hook 技巧、稳定选择器、隐藏窗口陷阱）、发版与校验、假故障速查表、PowerShell 5.1 坑、清理与协作 | 验收/发版/排查前读一遍 |
| **会话档案**（`ctx_search`） | 本项目归档的全部会话历史（分段保存，跨会话），含当时的决策与理由（`ctx_expand(start,end)` 取原文） | 「以前是不是决定过 X」直接搜，别猜 |
| **代码索引** | codegraph 索引已覆盖 electron-app（整个仓库 207 文件语料，其中 electron-app 源码 146 个文件）：`ctx_compose` 直接给相关文件+符号源码；`module_report`/`read_symbol` 看模块与函数 | 定位代码优先用它们，再决定要不要读文件 |
| **检索技巧** | `ctx_search`（记忆/档案）与 `ctx_compose`（代码）都靠关键词命中 | **纯中文查询命中率很低（中英文混合/纯 ASCII 才有效）**。用「中文意图 + ASCII 标识符」混合提问，如 `avatar CSP img-src 头像字母`、`audioCache 原子替换 .part` —— 把文件名/符号名/目录名带进去 |
| **文档** `docs/` | `electron-rewrite-technical-design.md`（架构与 Flutter→Electron 文件映射）、`2026-10-14-electron-ui-rewrite-requirements.md`（需求）、`electron-release-guide.md`（发版） | ⚠️ **部分内容落后于代码**：协议名已是 `imusic-audio://`（文档里写 `bilimusic-audio://`）、services/state 目录已大幅增长。以代码与记忆为准 |
| **会话 note**（`ctx_note`） | 待决/待办事项 | 开工前 `ctx_note read` 看一眼 |
| **git 历史** | 每个功能/修复的提交信息写得很细 | `git log --oneline -20` 快速了解最近做了什么 |

语义索引（`ctx_compose` 的 dense 检索）已构建好（2026-10-16：`lean-ctx embeddings provision` 装了 ONNX Runtime +
`lean-ctx index build-semantic`）；以后改了代码想刷新索引：`lean-ctx index build-full`。

## 6. 当前状态与未决项

- 版本 **2.3.10**（tag 已发布，Actions run 成功；发版校验 = 下载安装包实算 sha256 与清单/`SHA256SUMS.txt` 三方一致）。
- 未决：**更新检查时机改造** —— 目前只在启动时检查一次且距上次成功检查需 ≥24h（`%APPDATA%\imusic-desktop\update-prefs.json`），导致「长期不重启就收不到更新 / 发版当天重启被节流」；方案待定，详见会话 note。
- 已知欠缺：没有代码签名证书（首次运行会遇 SmartScreen），workflow 里已预留 `WIN_CSC_LINK` 接入点。

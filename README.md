# dsh-doubao-subagent · 豆包子智能体插件

把 Windows 上真实运行的豆包桌面端接入 DeepSeek Harness（DSH），作为独立、可开关的桌面子智能体：**插件开启时，主模型把豆包能独立完成的整项工作优先交给他，让他用自己的电脑、终端、文件、浏览器、搜索、技能和插件实际执行；主模型只保留必须亲自处理的部分、只读验收与最终交付。** 插件关闭时，工具与路由指令一起撤下。

- 当前版本：`2.2.0`
- 许可证：`AGPL-3.0-only`（完整条款见 [LICENSE](LICENSE)）
- 仓库：<https://github.com/Yonh-Ctrl/dsh-doubao-subagent>
- 运行依赖：无第三方 npm 运行时依赖

## 原生开关

本插件是 DSH 原生 bundle，开关由 DSH 插件管理器管理；没有单独的 `doubao_control`、`on/off` 命令或第二份 `enabled` 状态。

| 原生状态 | DSH 中的行为 |
| --- | --- |
| 开 | 注册 `doubao_delegate` 工具，并注入成本优先的广域整单委派指引与每轮入口提醒。 |
| 关 | Cordis 卸载插件：工具注销、路由指引撤下、在途与排队任务取消；旧工具句柄只返回 `fallback_required / disabled`，不会向豆包发送消息。 |
| 再开 | 重新挂载插件并注册同名工具，不继承旧运行状态，也不会重复注册。 |

豆包客户端不会因为关闭插件而被强制退出。

## 主模型如何委派

`doubao_delegate` 的工具说明、guidance 和每轮入口提醒共同规定成本优先策略；它是由主模型结合实时上下文执行的决策规则，不是插件内的本地硬分类器。

**默认：豆包能做的，整单交给他。**

1. **适合委派**：写作、翻译、润色、总结、方案、头脑风暴、通用问答与推理、联网调研、代码实现/调试/审查/测试、正则、SQL、算法、文件与文档/表格/演示文稿处理、数据分析、脚本与软件操作等。也支持委派豆包用他自己的桌面工具写文件、改代码、运行命令与测试、生成或修改文档。多个互不依赖的小项可合并为一次调用，同一项不重复投递。
2. **主智能体只保留**：必须访问豆包看不到的 DSH 私有上下文、凭据或专有工具且无法安全写成自包含交接的部分；需要双方同时修改同一文件或抢占同一窗口的协同；一句话即可完成且几乎不耗 token 的极小确认；最终只读验收与向用户交付。豆包明确缺少所需工具、权限或受阻时，剩余部分由主智能体接手。
3. **自包含交接**：豆包看不到 DSH 当前对话，主模型需要在一次 `doubao_delegate.prompt` 中写清目标、工作目录与绝对路径、必要原文或背景、硬约束、可用工具或插件、验收标准和期望产出；不要塞入密钥或无关私有内容，也不要与豆包并发修改同一工作区。
4. **完成即采用**：`outcome: "completed"` 时，`text` 是豆包已完成的成果。主模型只读核验豆包报告的文件、测试或结果并直接交付，不重做、不重写；豆包生成的文件保留在原路径。
5. **部分完成只补剩余**：豆包报告部分完成或工具/权限受阻时，取回已完成成果，主模型只接手未完成部分。
6. **失败即接手**：`fallback_required` 表示本次没有拿到可用正文；主模型不重试、不循环消耗，直接接手并简短说明原因。
7. **用户明确点名豆包**：插件开启时必须调用；插件关闭时没有该工具，由主模型说明并自行处理。

**成本说明**：该策略把理解、推理、写作、编码、排错、工具执行和多轮返工尽量放到豆包端，主模型只做交接、验收和交付，因此通常能减少主模型的生成与工具循环开销。但主模型编写交接和验收仍需 token，豆包端能力也取决于其当时已开启的工具、插件、权限和环境；插件不读取豆包账单，不承诺每一单都更便宜。插件不向豆包注入新的本地权限，也不绕过豆包的授权界面。

## 调用与返回

直接使用自然语言即可，无需手写工具名：

```text
让豆包独立分析这份方案的风险，列出前五项并给出反例。
让豆包在他的电脑上创建一个测试表格并验证内容，完成后把文件路径和验证结果告诉我。
这批独立的 SQL 题让豆包一起做，你负责核对答案并写成文件。
```

成功返回的关键字段：

```json
{
  "ok": true,
  "outcome": "completed",
  "provider": "doubao",
  "text": "豆包答复正文",
  "model": "DeepSeek V4.1 Flash 最高",
  "elapsedMs": 9672,
  "session": { "new": true, "url": "…" },
  "cleanup": { "ok": true, "status": "deleted" },
  "archive": { "ok": true, "result": "…\\result.md", "overview": "…\\成果总览.md" }
}
```

工具渲染文本会附带运行标记 `—— 豆包子智能体 · DeepSeek V4.1 Flash 最高 · 9672 ms`；模型名取自本次界面实际显示值，不依赖模型自报。

失败返回的关键字段：

```json
{
  "ok": false,
  "outcome": "fallback_required",
  "provider": "doubao",
  "reason": "ui_timeout",
  "stage": "await_reply",
  "message": "结构化故障说明",
  "elapsedMs": 120
}
```

常见 `reason` 包括：`disabled`（停用后的旧句柄）、`cancelled`（取消/停用）、`invalid_prompt`（空白任务）、`cdp_unavailable`（调试端点或聊天页不可用）、`new_chat_failed`（无法建立独立新会话）、`ui_error`（模型/工作模式/强度配置未生效）、`ui_timeout`（等待界面控件或删除确认超时）、`session_changed`（对话被切走或出现其他用户消息，无法确认归属）、`timeout`（等待最终答复超时）、`driver_error` / `runtime_error`（其他运行故障）。归档和清理的结果分别放在 `archive` 与 `cleanup` 字段，不会把归档或删除失败伪装成成功。

## 主侧归档与自动清理

插件开启且使用默认设置时，每次真正发出的委派都会在交付前自动做两件收尾工作，不需要额外调用一次主模型：

1. **主侧留存**：在 `archiveDir` 下创建 `时间-短编号` 文件夹：
   - `task.md`：交给豆包的完整任务原文与委派编号；
   - `result.md`：豆包完整答复正文（失败且没有正文时不创建）；
   - `meta.json`：模型、耗时、结果状态、会话信息、清理结果与文件索引；
   - 根目录 `index.jsonl`：追加式机器索引；
   - 根目录 `成果总览.md`：每次自动重写，按时间倒序列出每单链接、状态与任务摘要。
   即使超时、取消或由主智能体接手，也会保留任务原文和故障元数据；归档写入失败不会截断已经拿到的豆包答复。
2. **清理豆包端本次对话**：默认只删除本次由插件新建、且已转为持久编号的豆包会话，删除后界面回到另一个会话。兼容桌面端新建对话的三段 URL 切换：`/chat` → `/chat/local_…` → `/chat/<持久编号>`；空编号与 `local_…` 只是草稿占位，永远不会成为删除目标。若当前已经切到其他会话，不删除当前会话；`newSession: false` 沿用的原会话永不自动删除。删除失败会如实返回 `cleanup.status: "failed"` 或 `"unverified"`，不影响主侧正文留存。

`newSession: false` 时沿用当前选中的豆包会话，不执行自动删除；`cleanupRemote: false` 时保留本次新建的豆包会话。

## 配置

配置文件默认位于 `%USERPROFILE%\.dsh\doubao-subagent.json`；如果设置了 `DSH_HOME`，则为 `%DSH_HOME%\doubao-subagent.json`；`DSH_DOUBAO_STATE` 可直接指定状态文件路径。每次委派读取一次配置，修改后下一单生效，无需重启 DSH。直接编辑 JSON 写回需要覆盖的字段即可，未写的字段使用默认值。旧配置中的 `enabled` 字段会被忽略，是否启用只看原生插件开关。

| 字段 | 默认值 | 说明与范围 |
| --- | --- | --- |
| `exe` | `""`（空） | 豆包桌面端可执行文件路径，由使用者按自己的安装位置填写；`autoLaunch` 为 `true` 且调试端口不可达时必须配置。插件不内置任何机器专属路径。 |
| `port` | `9333` | 本机回环 CDP 调试端口，`1024`–`65535` |
| `model` | `"DeepSeek V4.1 Flash"` | 豆包界面模型菜单名称；不匹配会回退，不会偷偷换模型 |
| `effort` | `"最高"` | 推理强度：`低`、`中`、`高`、`极高`、`最高` |
| `newSession` | `true` | 每次点击“新对话”隔离委派；`false` 时沿用当前会话且不自动删除 |
| `cleanupRemote` | `true` | 交付后尝试删除本次新建的豆包会话 |
| `archiveDir` | `%USERPROFILE%\.dsh\doubao-subagent\artifacts` | 主侧归档目录；可用 `DSH_HOME` 改变 `.dsh` 基准位置，留空时使用默认路径，首次委派自动创建 |
| `autoLaunch` | `true` | 调试端点不可达时，按 `exe` 启动豆包 |
| `startupTimeoutMs` | `45000` | 等待客户端与聊天页就绪的上限，`2000`–`180000` |
| `responseTimeoutMs` | `1800000` | 等待最终答复的超时，默认 30 分钟，`5000`–`3600000`（5 秒至 60 分钟） |
| `pollMs` | `450` | 轮询界面状态的间隔，`150`–`3000` |
| `configureTimeoutMs` | `18000` | 等待单个界面选择控件确认的上限，`3000`–`60000` |
| `cleanupTimeoutMs` | `12000` | 等待删除菜单、确认框与页面跳转的上限，`2000`–`60000` |

数值超出范围会被夹到合法范围，损坏的 JSON 会回退为默认值。

## 环境要求与兼容性

- **操作系统**：当前仅面向并验证 Windows 桌面环境。
- **豆包**：需要安装 Windows 桌面版豆包并已登录可用账号；插件只附加到本机回环 CDP 调试端点，不绕过登录、验证码、账号授权或客户端权限。
- **DSH**：已在 DeepSeek Harness `0.3.x` 系列验证，插件以原生 bundle 方式挂载，需要 Node.js `>= 22.12.0`。
- **界面兼容性**：模型选择器、输入框、发送/停止按钮、删除会话菜单等通过当前豆包桌面版的 DOM 结构定位。豆包客户端更新后界面或模型名称可能变化，导致 `ui_error`、`new_chat_failed`、`cdp_unavailable` 等结构化回退；这不是对永久界面兼容性的保证。遇到模型名称变化时，先按实际界面修改配置里的 `model` / `effort`。
- **单实例与启动**：如果已有未开启调试端口的豆包实例占用单实例锁，`autoLaunch` 可能无法拉起可调试页面。请先正常退出已有豆包实例再重试，或用调试参数手动启动，并把 `autoLaunch` 设为 `false` 让插件只探测附加：

  ```powershell
  & "C:\Program Files\Doubao\Doubao.exe" --remote-debugging-port=9333 --remote-allow-origins=* --force-renderer-accessibility
  ```

  上述路径仅为示例，请替换为本机实际安装路径。

- **单窗口串行**：同一时刻只允许一单占用豆包界面，其余任务在队列中等待；取消在途或排队任务不会继续操作桌面端。
- **未验证范围**：macOS、Linux、网页版豆包以及豆包客户端的其他版本未纳入当前版本的兼容性承诺。

## 安装

1. 确认已安装 Node.js `>= 22.12`、可用的 DSH 桌面版和 Windows 版豆包桌面端。
2. 克隆公开仓库（路径可自定，下面以 DSH 插件目录为例）：

   ```powershell
   git clone https://github.com/Yonh-Ctrl/dsh-doubao-subagent.git "$env:USERPROFILE\.dsh\plugins\dsh-doubao-subagent"
   ```

3. 在 DSH profile（桌面版默认为 `%USERPROFILE%\.dsh\profiles\desktop\package.json`）中登记包名 `dsh-doubao-subagent` 与原生 bundle。将下面几项合并进现有文件，保留原有的基础 bundle：

   ```json
   {
     "dependencies": {
       "dsh-doubao-subagent": "link:D:/path/to/dsh-doubao-subagent"
     },
     "dsh": {
       "profile": {
         "bundles": [
           "@deepseek-ai/dsh-base",
           "@deepseek-ai/dsh-desktop-host",
           "dsh-doubao-subagent"
         ]
       }
     }
   }
   ```

   - `link:` 后填写你实际克隆的仓库绝对路径（Windows 可使用正斜杠）。
   - 依赖名必须与仓库根 `package.json` 的 `"name": "dsh-doubao-subagent"` 一致。
   - 插件自带 `cordis.patch.yml` 作为唯一挂载入口，不需要在 profile 的补丁文件里手工重复 `insert`。
   - 若通过 DSH 插件管理器安装本地插件，按其界面完成同样的依赖与 bundle 登记即可。若 profile 的 `node_modules` 尚未解析到该包，可在 profile 目录执行 `pnpm install` 或重载 DSH 让插件管理器建立链接。
4. 重载或重启 DSH，在插件管理中启用 **dsh-doubao-subagent / 豆包子智能体**（原生开关）。
5. 创建或修改 `%USERPROFILE%\.dsh\doubao-subagent.json`，至少配置 `exe`（按你的实际安装路径填写）：

   ```json
   {
     "exe": "C:\\Program Files\\Doubao\\Doubao.exe",
     "model": "DeepSeek V4.1 Flash",
     "effort": "最高"
   }
   ```

   `exe` 留空时不会启动错误程序：只有调试端点已经可用，插件才会直接附加；否则委派返回 `fallback_required` 并提示缺少可执行文件。

6. 发起一次委派验证；归档与配置都在 `.dsh` 下的 DSH 配置目录，不应放进插件仓库。

## 测试与验证

在仓库根目录运行（不需要 `npm install`，项目没有第三方运行时依赖）：

```powershell
npm test             # 27 项离线测试：unit / routing / archive / reliability
npm run test:smoke   # 模块加载、工具注册与渲染冒烟，不发送豆包消息
npm run test:live    # 可选：真实调用本机豆包桌面端
```

- `npm test` 使用替身驱动和临时目录，不启动豆包，也不会改动真实归档。
- `npm run test:smoke` 只挂载/卸载插件并检查注册接口与回退渲染，不向豆包发送消息。
- `npm run test:live` **会真实调用豆包桌面端**：发送两条短任务，验证回复归属、模型/强度、主侧归档、新建会话删除、原生卸载后的旧句柄拦截与重新挂载。它会向真实 `archiveDir` 写入两条自检归档记录，并依赖已配置好的 `exe`、已登录的豆包和可用调试端口；不要在未确认环境时随意运行。

测试文件：

- `test/unit.mjs`：默认配置、持久化与校验、旧 `enabled` 忽略、CDP 目标筛选、工具注册/卸载、提醒注入、成功透传、失败回退、空白/取消拦截、串行队列、归档故障隔离。
- `test/routing.mjs`：成本优先路由契约、主模型保留范围、自包含交接、完成采用不重写、失败不重试、归属编号与提示封装。
- `test/archive.mjs`：成功/失败归档、损坏索引容错、路径校验、任务/答复/元数据/总览内容和插件集成。
- `test/reliability.mjs`：对话编号解析、三段草稿 URL 路由、持久编号确认、旧会话定时汇报排除、只取本次编号后的稳定 assistant 回复。
- `test/smoke.mjs`：加载模块与注册接口冒烟。
- `test/live.mjs`：真实桌面端联调脚本（见上）。

## 项目结构

```text
.
├── index.js             DSH/Cordis 入口：工具注册、路由指引、串行队列、委派与归档衔接
├── cordis.patch.yml     DSH 原生 bundle 挂载补丁
├── src/
│   ├── doubao.mjs       CDP 界面驱动：新建会话、草稿转正、发送、归属读取、清理
│   ├── archive.mjs      主侧归档：task/result/meta、index.jsonl、成果总览.md
│   ├── cdp.mjs          本机回环 CDP 探测与 CDP 客户端
│   ├── ws.mjs           轻量 WebSocket 客户端
│   ├── process.mjs      探测调试端点与按配置启动豆包
│   └── settings.mjs     配置默认值、校验、读写与公共视图
├── test/                离线测试、烟雾测试与真实联调脚本
├── CHANGELOG.md         版本改动记录
├── LICENSE              GNU AGPL v3.0 官方全文
├── README.md
└── package.json
```

## 已知边界与安全提示

- 插件操作的是操作者本机已登录、已授权的豆包桌面端；不会绕过豆包权限、验证码或账号授权，也不会向豆包授予 DSH 侧的私有权限。
- 豆包生成的文件留在豆包可访问的原路径；交接时只提供必要信息，不要把 token、密码、Cookie 或其他密钥写进任务文本。
- 主侧归档以明文保存任务原文、答复正文和元数据。`archiveDir` 应放在只有操作者可读的目录；即使关闭 `cleanupRemote`，任务原文与答复仍会按默认配置留档。
- 成本路由是给主模型的决策规则，不是硬分类器，也不读取豆包账单。
- 豆包客户端或模型菜单升级可能改变界面 DOM 与模型名称，插件按设计回退到主智能体，而不是猜测或改用其他模型。
- 本项目是独立社区插件，与字节跳动/豆包及 DeepSeek 官方无隶属或背书关系；相关名称仅用于说明兼容对象。

## 许可证

本项目以 **AGPL-3.0-only** 发布，完整许可证文本见 [LICENSE](LICENSE)（GNU Affero General Public License v3.0 官方文本）。

你可以按照 AGPLv3 的条款免费使用、修改和分发本软件；分发时须保留许可证与版权声明并提供对应源代码。**如果你修改本软件并通过网络向用户提供服务，必须按照 AGPL 第 13 条向这些网络用户提供对应源代码。** 本软件按“现状”提供，不附带任何明示或默示担保。AGPL 是强著佐权许可证，并非“无任何约束”。
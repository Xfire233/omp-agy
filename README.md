# omp-agy

在 OMP 中运行 `/agy`，选择你已登录的 Antigravity CLI 账号可用的模型。AGY 负责推理，OMP 继续管理项目工具、权限确认、提问和会话历史。不需要另开 CLI 终端，也不会改写全局默认模型。

**[下载稳定版](https://github.com/Xfire233/omp-agy/releases/latest)** · [快速开始](#快速开始) · [从旧版升级](#从旧版升级) · [命令速查](#扩展斜杠命令) · [插件更新](#插件更新可选) · [实测报告](docs/2026-12-14-compatibility.md)

| 你想做什么 | 从哪里开始 |
|---|---|
| 在 OMP 里使用 AGY | 用 Git 克隆本仓库，加载 `index.ts`。Windows 需要专用 WSL2；Linux 和 macOS 可用 `native`。 |
| 在自己的 Bun 应用里接入 AGY | 下载 Release 中的 `.tgz`，导入 `omp-agy/core`。无需安装 OMP，参见[独立库示例](examples/standalone.ts)。 |

**v1.0.0 实测范围**：OMP 19.4.1 和 19.6.0 均通过扩展加载及本地命令检查。真实生成与工具回填使用 Windows OMP 19.4.1、专用 WSL2 中的 AGY 1.5.14 和 Hydrogen。其他模型以账号实时目录为准。

## 快速开始

### 前置条件

1. 安装 Git、Bun 1.4.4 或更新版本，以及 OMP 19.x（目标版本从 19.4.1 起）。
2. 在**实际运行 AGY 的环境内**安装[官方 CLI 并登录](https://antigravity.google/docs/install?tab=cli)。Windows 端 `agy.exe` 的登录态不会自动传给 WSL。
3. Windows 默认使用专用 WSL2 发行版 `omp-agy-wsl`，用户 `agy`，不自动挂载 Windows 盘。默认 CLI 为 `/home/agy/.local/bin/agy`，账号目录为 `/home/agy/.gemini/antigravity-cli`。扩展不会创建发行版或修改 `.wslconfig`。详见[运行模式与安全边界](#运行模式与安全边界)。

### 安装 OMP 扩展

```sh
git clone https://github.com/Xfire233/omp-agy.git
cd omp-agy
bun install --frozen-lockfile
bun scripts/host-smoke.ts
```

最后一条只验证宿主能否加载扩展。看到 `"extension":"loaded"`、`"agentInvoked":false` 后，按平台启动 OMP。要固定在发布版，可在安装依赖前执行 `git switch --detach v1.0.0`；手动固定的版本不会自动升级。

**Windows（默认专用 WSL2 模式）：**

```sh
# 在仓库目录按需加载（默认加载时不启动 WSL）
omp -e ./index.ts
```

**Linux / macOS（显式启用 `native` 模式）：**

```sh
export OMP_AGY_RUNNER_MODE=native
export OMP_AGY_CLI="$HOME/.local/bin/agy"                        # 已安装官方 CLI 的绝对路径
export OMP_AGY_ACCOUNT_DIRECTORY="$HOME/.gemini/antigravity-cli"  # 已登录账户目录（非单个 token 文件）
omp -e ./index.ts
```

如需在任意工作目录自动加载，可在个人 OMP 配置（如 `~/.omp/agent/config.yml`）的 `extensions` 列表中显式填入本仓库 `index.ts` 的绝对路径。扩展自身不会自动改写 OMP 核心或默认模型角色。

### 第一次对话

1. 在 OMP 输入 `/agy`。它会读取实时目录并显示模型选择器，不提交生成请求。
2. 选中模型，看到 `Selected AGY model` 后再发送任务，例如「只读查看项目根目录，告诉我如何运行测试」。这一步才会使用模型额度。
3. 用 `/agy-status` 查看执行状态，或用 `/agy-stop` 停止并等待清理。停止不会撤销已经执行的工具操作。

### 从旧版升级

从 `0.1.0` 升级需要**手动更新一次**：旧版没有 `/agy-update`，本次也更换了 OMP 依赖。先关闭使用这份插件的 OMP 会话，确认当前是干净的 `main` 分支；有本地修改时先保存，或另行克隆。

```sh
git pull --ff-only origin main
bun install --frozen-lockfile
bun scripts/host-smoke.ts
```

重启 OMP 后输入 `/agy`。若原先用 `OMP_AGY_DISCOVERY=startup` 绑定了固定模型，请先确认该模型仍在当前账号的目录内。

### 升级后先检查，不提交模型请求

1. OMP 升级后照常使用。若插件命令消失，在仓库内执行 `bun scripts/host-smoke.ts`，直接验证 PATH 上的 OMP 能否加载扩展并响应命令。无需 AGY 登录，不生成文本。仅首次安装或插件锁文件变化时需要 `bun install --frozen-lockfile`。
2. 重启 OMP，执行 `/agy-doctor` 查看本地阻塞项，再在空闲会话执行 `/agy-doctor live` 检查 CLI 发现与回收；后者不代替生成或配额验证。认证报错时先检查专用 WSL 的网络与登录，Windows 的登录态不代表专用 WSL；不要为排查网络而先 `/logout`。
3. 需要更新默认 WSL 内的 CLI 时，先关闭所有使用该账号的 AGY 会话，再手动运行 `wsl -d omp-agy-wsl -u agy -- /home/agy/.local/bin/agy update`，之后重新发现。上游变更不兼容时保留原错误，不自动切换模型或重试任务。

**自动适配默认开启，不依赖更新服务。** 重新加载时按 OMP 实际接口选择模型查询和显示方式。新激活与本配置最近的实时发现比对 CLI 版本、模型 ID、图片能力和所选模型的思维档位；发现变化时用独立的无工具会话刷新目录和窗口，不在执行任务中途切换模型。没有变化不额外启动探测。旧模型下架、预算过大、协议不明确时会在提交前停止，使用 `/agy` 重新选模型。相同版本仅窗口变化时，`/agy-discover` 可主动重测。

### 插件更新（可选）

| 命令 | 作用 |
|---|---|
| `/agy-update check` | 仅查询 [上游仓库](https://github.com/Xfire233/omp-agy) 的稳定 `vX.Y.Z` 标签；没有标签不追 main。 |
| `/agy-update` | 检查并安装较新的稳定版，完成后重启 OMP。 |
| `/agy-update auto` | 从下次符合条件的启动检查开始，允许在空闲时自动安装。 |
| `/agy-update off` | 停止后台检查与安装，仍可手动检查、更新。 |
| `/agy-update rollback` | 回到此次安装记录的前一个提交，保留 main，进入 detached HEAD；自动安装降为提醒。重启后可用 `/agy-update` 重新升级。 |

默认只提醒。仅本地交互主终端启动时后台查询，每个安装目录 24 小时至多一次，失败也限频。无定时任务，不上传会话或诊断。策略与回退记录位于 `~/.omp-agy-updates/`。除 `check` 外使用空闲的本地 OMP 主终端；先结束使用同一安装的其他会话。插件不更新 OMP、AGY 或全局配置。

安装要求独立、干净的官方 HTTPS Git 克隆、main 分支、标准位置的 Git、Bun 与独立 OMP 可执行文件。仅快进到查询时的提交，核对标签、包版本和依赖输入；候选在临时目录用锁文件安装、禁用安装脚本，由当前宿主加载并检查本地命令。验证失败、存在本地改动或依赖变动时不切换版本。**这会执行上游插件代码**，临时目录不是安全沙箱，也不验证作者签名；仅信任该仓库时才启用。源码开发目录或依赖变更请人工审查、更新。回退不还原账号、对话或工具副作用。

## 独立核心库

下载 [v1.0.0 的独立分发包](https://github.com/Xfire233/omp-agy/releases/download/v1.0.0/omp-agy-1.0.0.tgz)，在目标 Bun 项目中安装。`omp-agy/core` 不加载任何 `@oh-my-pi/*` 包。

```sh
bun add ./omp-agy-1.0.0.tgz
```

> **TypeScript 编译提示：** 本包直接导出 `.ts` 源码入口（`"./core": "./core.ts"`）。若宿主项目运行 `tsc --noEmit`，请在宿主 `tsconfig.json` 中启用 `"moduleResolution": "Bundler"`、`"allowImportingTsExtensions": true` 与 `"noEmit": true`（`bun init` 默认已启用）。

最小接入流程（完整可运行代码见 [examples/standalone.ts](examples/standalone.ts)）：

```ts
import { Agent } from "omp-agy/core";

const agent = await Agent.open({
  // 默认使用 Windows WSL runner；Linux/macOS 可传 { runner: { mode: "native", cli, accountDirectory } }
  tools: [
    {
      name: "greet",
      description: "Generate a greeting",
      parameters: {
        type: "object",
        properties: { name: { type: "string", maxLength: 80 } },
        required: ["name"],
        additionalProperties: false,
      },
    },
  ],
  executeTool(call, signal) {
    signal.throwIfAborted();
    return {
      source: "content",
      isError: false,
      content: [{ type: "text", text: `Hello, ${String(call.arguments.name)}!` }],
    };
  },
});

try {
  // 如需指定模型：await agent.selectModel("gemini-4-hydrogen");
  agent.send("Call greet with the name Ada, then summarize the result.");
  for await (const update of agent.receive()) {
    if (update.type === "text") process.stdout.write(update.text);
  }
} finally {
  await agent.close();
}
```

接入要点：
1. **单实例单会话**：一个 `Agent` 实例对应一次激活与单飞回合，请勿在并发宿主会话间共享同一个实例。
2. **工具执行归属宿主**：仅注册宿主实际支持的工具；既可通过 `executeTool` 自动回填，也可省略 `executeTool` 并在 `receive()` 收到 `{ type: "tool_call" }` 时调用 `await agent.complete(call.id, result)` 完成原请求（切勿把工具结果拼成新 prompt 重发）。
3. **显式回收与禁止盲目重放**：始终在 `finally` 中 `await agent.close()`；报错或取消后可能已有外部副作用，不应自动重放上一轮任务。

---

## 在 OMP 中使用

### 模型发现与角色边界

- **按需发现（默认）**：默认 `OMP_AGY_DISCOVERY=ondemand`，启动 OMP 时不拉起 WSL；在会话内运行 `/agy-discover` 或 `/agy <精确模型ID>` 时才执行实时 ACP 发现并立即回收发现进程（不发起文本生成）。
- **启动期发现（可选）**：若需通过命令行 `omp --model omp-agy/<模型ID>` 启动或将默认角色绑定到 AGY，可设置 `OMP_AGY_DISCOVERY=startup`。模型列表完全取决于当前账号与实时 CLI，发现成功不代表上游配额一定允许生成。
- **上下文窗口**：发现时按当前 CLI 版本和精确模型 ID，在独立空会话中观察 AGY 报告的会话窗口。能确认的读数优先于旧版本表；同尺寸、迟到或缺失的通知不能单独证明模型容量。没有可靠读数时仅使用同版本参考表、显式本地预算或默认 `400000`，不逐次调用弹警告。AGY 更新或账号新增模型后，可在空闲时用 `/agy-discover` 刷新，无需修改模型表。显式 `OMP_AGY_CONTEXT_WINDOW` 仍是本地预算上限。
- **角色边界**：主会话与拥有独立扩展会话的 `task` 子代理可使用 `omp-agy`；没有绑定扩展会话 ID 的调用（包括旧版 OMP 的 `advisor`）会被拒绝，请勿将此类角色直接绑定到 AGY。支持多模态图片输入不等同于支持图像生成、语音或内置联网搜索。

### 扩展斜杠命令

| 命令 | 说明 |
| :--- | :--- |
| `/agy-doctor`、`/agy-doctor live` | 默认仅看本地状态；`live` 在没有已绑定激活且空闲时刷新实时目录、验证清理，不选模型。 |
| `/agy-doctor report` | 本地去敏 JSON：宿主接口、最近发现的版本与计数、错误分类和下一步。没有原始 stderr、模型名、账号路径或对话。 |
| `/agy-update [check\|auto\|off\|rollback]` | 见[插件更新](#插件更新可选)。 |
| `/agy-discover` | 从真实 ACP 会话刷新当前配置的实时模型目录并立即清理，不生成文本。 |
| `/agy <精确模型ID>` | 实时刷新目录并将当前会话切换到指定模型 ID，不修改全局默认角色。 |
| `/agy`、`/agy orchestrator [Planner]` | 交互菜单把 Orchestrator 合为一项，再从当前账号可用的 Planner 中选择；也可直接执行 `/agy orchestrator Carbon`。单个可用 Planner 无需二次选择。OMP 原生 `/switch` 和脚本仍使用精确 ACP 模型 ID；Planner 不是思维档位。 |
| `/agy-status` | 查看去敏后的激活世代、进程/清理状态、pending 工具计数与当前上下文用量。 |
| `/agy-profile custom-clean\|default-agy\|omp-system` | 空闲时切换当前扩展会话的 Prompt Profile（下次显式输入按有效历史重建）：<br>• `custom-clean`（默认）：禁用默认自定义组件，不转发 OMP 系统提示词；<br>• `default-agy`：保留官方默认代理行为；<br>• `omp-system`：**显式开启**后将 OMP 系统提示词（可能含项目规则、记忆与扩展指令）写入当次私有主代理配置，请注意隐私边界。 |
| `/agy-login` | **仅限专用 WSL、本地主 TUI 且完全空闲时**：在同一终端前台拉起官方 CLI 手动登录流程以替换 `omp-agy-wsl` 默认账号。 |
| `/agy-login status` | GUI、RPC 和终端均可只读检查：区分 OMP 是否在运行、排队输入、provider 阻塞项和登录终端是否可用。不启动 WSL，不检查或修改账号。 |
| `/agy-stop` | 立即中止当前请求、撤销 MCP 能力并等待 Linux 清理确认；不回滚已执行的工具副作用。 |
| `/agy-reset` | **仅限 WSL 且空闲时**：核查 `boot_id`、PID 启动时间与持久收据，安全回收可证明已停止的残留注册表项，绝不按进程名盲杀。 |
| `/agy-debug on [目录]` \| `content [目录]` \| `status` \| `off` | 开启有界元数据跟踪（`on`）或敏感正文跟踪（`content`）、查看状态或关闭落盘。默认关闭；默认目录 `.omp/agy-debug/` 已在本仓库 `.gitignore` 忽略，自定义路径请自行妥善保护。 |

### 账号切换、配额、思维档位与实时 Steering

- **切换 WSL 账号（`/agy-login`）**：先确认所有使用 `omp-agy-wsl` 的窗口均已空闲。进入原生 AGY 界面后输入 `/logout`（若 CLI 退出可按提示按 `r` 重新打开），在浏览器登录目标账号并将授权码**仅粘贴回原生 AGY 提示框（切勿粘贴进 OMP 聊天框）**。注意 `/logout` 后即使取消新登录也不会恢复旧凭据。完成后退出原生 CLI，回到 OMP 执行 `/agy-discover`；若不希望旧对话历史发往新账号，请执行 `/new`。`native` 模式请直接在宿主机官方 `agy` 中管理账号。
- **停了仍不能换号**：先在报错的同一窗口执行 `/agy-login status`。`queuedInput: true` 时先检查并处理待发送输入，以免发给新账号；`providerBlockers` 会指出本会话待处理的具体工作。仅在本地主终端切换账号。若终端提示 WSL 注册表锁被占用，先结束另一个登录或等待启动/清理；若提示残留激活，则先停止所属会话，已关闭时可用 `/agy-reset` 做身份核验恢复。不要手删锁文件，也不需要例行重启 WSL。
- **登录启动后一直空白**：确认换号后，终端会提示正在启动 WSL。实际 Linux 登录包装脚本在 30 秒内未报告就绪时，OMP 报错并恢复终端；不会自动重启发行版。该期限不限制就绪后的浏览器操作与验证码输入。若启动超时，先在 PowerShell 用 `wsl -d omp-agy-wsl -u agy --exec /bin/echo WSL_OK` 区分发行版启动问题与登录问题。
- **原生思维档位（Thinking Efforts）**：档位列表取自各模型实时公开的 ACP `thought_level`（例如 Hydrogen 支持 `low` / `medium` / `high` / `xhigh`），通过 OMP 原生思维选择器切换，并在空闲边界经 `session/set_config_option` 确认后才发请求；工具回填途中改档会给出延后提示而不会打断正在执行的原工具调用。
- **双口径上下文与官方配额**：状态栏同时展示 `AGY ctx <已用>/<原生窗口> native` 与 `OMP <本地预算>`。WSL 模式下配额浮窗与 OMP 原生 `/usage` 均读取官方非生成式 `/usage` 输出的账户组 `5h` / `weekly` 剩余比例与重置时间，不做模型归属猜测；状态栏浮窗新鲜度上限为 60 秒，OMP `/usage` 面板带有自身分钟级缓存，请以报告附带的采样时间戳为准。
- **插话何时生效**：OMP 已写入历史的待办提醒、用户补充等输入不打断当前 AGY 回合。工具结果先回填，当前回合和已排队的工具全部结束后，适配器按原顺序把这些输入作为同一会话的下一条普通 prompt 提交。只要本次激活提供了宿主工具，用户在生成中追加的消息也留在 OMP 队列，不抢先发送；要立即停下，请显式停止当前工作。只有不提供宿主工具时，OMP 的实时用户插话才走原生 steering。
- **历史图片连续性与未知 Steering 隔离**：上下文账本兼容 OMP 5 图上限裁剪（覆盖用户消息、开发者消息、工具结果与压缩摘要帧），不会因正常老图淘汰而反复重启会话。流式生成期间的原生 steering 若在收到官方回显或成功响应前中断/超时，扩展会持久隔离该未知输入并停止当前激活——若 OMP 将该条输入恢复到待发队列，请先手动清除该待发项，再发送新的显式输入。

---

## 架构概览

```mermaid
flowchart LR
    H["OMP 或自研宿主"] <-->|"omp-agy 或 omp-agy/core"| C["会话控制器与上下文账本"]
    C <-->|"ACP stdio"| R["WSL2 / native / 自定义 Runner"]
    R <-->|"agy acp --stdio"| A["Antigravity CLI"]
    A <-->|"MCP Streamable HTTP"| B["本地工具桥"]
    B <-->|"校验、授权、执行与回填"| H
```

- **ACP** 处理会话、模型与思维档位选择、流式文本、原生插话和回合状态。
- **MCP** 将经 Schema 校验的工具请求交回宿主。宿主按自身权限策略授权并执行，桥接层只回填结果，不自行操作项目。
- [OMP 扩展](index.ts) 和 [独立 Bun 库](core.ts) 共享协议内核。[MIT 许可证](LICENSE) 仅适用于本仓库代码，不包含官方 CLI 或上游服务。

## 运行模式与安全边界

| 模式 | 运行条件 | 隔离与回收 |
|---|---|---|
| `wsl`（默认） | Windows 上的专用 WSL2，使用非 root 用户 `agy` 的现有登录态；账号凭据文件权限为 `0600` 或 `0400`。 | 每次激活使用私有目录和独立令牌，MCP 只绑定 WSL 网关接口。Linux 监督器保存清理收据，支持同次启动内的身份核验和 `/agy-reset`。 |
| `native` | Linux / macOS，显式指定可信 CLI 和当前用户所有的账号目录绝对路径。 | MCP 只绑定 `127.0.0.1`，临时配置目录权限为 `0700`，通过符号链接使用账号目录。按进程组回收，不提供跨崩溃恢复。 |
| 自定义 Runner | 独立库使用 `Agent.open({ bootstrap })`。 | 调用方的 `RunnerFactory` 提供 ACP 字节流、可达的桥接地址与进程回收证明。不要把令牌写入命令行或日志。 |

不会隐式切换后端或模型。私有目录不是抵御恶意代码或同用户进程的安全沙箱。取消只中止后续工作，不会撤销已执行的工具操作。

## 环境变量参考

> 注意：`omp-agy/core` 独立库入口仅使用调用方显式传入的配置对象，不会隐式读取 `OMP_AGY_*` 环境变量。

| 环境变量 | 默认值 / 适用范围 | 说明 |
| :--- | :--- | :--- |
| `OMP_AGY_RUNNER_MODE` | `wsl`（可选 `native`） | 选择运行后端；不做跨模式隐式回退。 |
| `OMP_AGY_DISCOVERY` | `ondemand`（可选 `startup`） | 默认按需发现；`startup` 在扩展加载时执行一次实时发现。 |
| `OMP_AGY_PROFILE` | `custom-clean` | 初始 Prompt Profile：`custom-clean`、`default-agy` 或 `omp-system`。 |
| `OMP_AGY_MODELS` | 未设置（全部实时模型） | 逗号分隔的模型 ID 白名单，仅取实时公开目录的子集。 |
| `OMP_AGY_INSTRUCTIONS` | 未设置 | 显式附加给 AGY 的指令文本。 |
| `OMP_AGY_CONTEXT_WINDOW` | 未设置（未知模型默认 `400000`） | 正安全整数本地预算（空串视为未设置）；已知模型上限更小时自动按较小值夹紧。 |
| `OMP_AGY_MAX_TOKENS` | `8192` | 暴露给宿主的单次输出 token 预算正安全整数。 |
| `OMP_AGY_STEERING_CONFIRMATION_MS` | `30000` | 原生 steering 的回执空闲窗口（毫秒）。会话正文或思考进展可续期，但不是送达证明；下一条 MCP 工具请求排队时不再续期，只等当前窗口的剩余时间。只有官方匹配回显或成功响应才确认送达。 |
| `OMP_AGY_DEBUG_DIR` / `OMP_AGY_DEBUG_MODE` | 未设置 / `metadata` | 设置目录后在启动时开启有界 JSONL 跟踪；模式可选 `metadata` 或 `content`。 |
| `OMP_AGY_CLI` | WSL: `/home/agy/.local/bin/agy` | 官方 `agy` 可执行文件的 Linux/macOS 绝对路径（`native` 模式必填）。 |
| `OMP_AGY_ACCOUNT_DIRECTORY` | WSL: `/home/agy/.gemini/antigravity-cli` | 已认证账户目录绝对路径（`native` 模式必填；非 token 单文件路径）。 |
| `OMP_AGY_WSL_PATH` / `OMP_AGY_WSL_DISTRIBUTION` / `OMP_AGY_WSL_USER` | `C:\Windows\System32\wsl.exe` / `omp-agy-wsl` / `agy` | 仅 `wsl` 模式可用；`native` 模式传入 WSL/HOME/XDG 覆盖项会直接报错拒绝。 |
| `OMP_AGY_HOME` / `OMP_AGY_XDG_{CONFIG,CACHE,DATA}_HOME` | `/home/agy` 及对应 `.config` / `.cache` / `.local/share` | 仅 `wsl` 模式可用的 Linux 目录覆盖项。 |
| `OMP_AGY_STARTUP_TIMEOUT_MS` / `OMP_AGY_CLEANUP_TIMEOUT_MS` / `OMP_AGY_STDERR_LIMIT_BYTES` | `30000` / `15000` / `65536` | 启动超时、清理确认超时（毫秒）与诊断尾缓冲字节上限（均须 `>= 1024`）。 |

---

## 验证与打包分发

```sh
# 1. 类型检查
bun run check

# 2. 运行单元与集成回归套件（Linux CI 无账号回归；Windows 含专用 WSL 监督器 fixture）
bun test --timeout 20000

# 3. 打包并校验独立无 OMP 消费者安装与 omp-agy/core 加载
bun scripts/check-package.ts

# 4. 生成本地分发包（omp-agy-1.0.0.tgz）
bun pm pack --ignore-scripts
```

- **真机验收（按需执行）**：`bun scripts/activation-smoke.ts --model gemini-4-hydrogen`。需要本机已安装 OMP、专用 WSL 及已登录账号。按需发现路径发起一次真实只读任务，启动发现路径不生成；报告默认保存到独立的 `.acceptance/activation-<时间戳>/`，也可用 `--out` 指定新目录。日常检查和 CI 不运行该脚本。
- **验证范围声明**：专用 WSL + Hydrogen 下的真实工具回填、多图连续读取、思维档位切换与退出清理已完成实机观察；真实 CLI 同时 45 个 pending 工具请求、各平台/账号下的 `native` 真机表现及完整 A01–A12 矩阵仍保留明确证据边界，不作过度承诺。历史本机验收轨迹（`.acceptance/`）不随源码或包分发。
- **延伸文档**：完整设计合同与验收矩阵见 [docs/omp-agy-v2.2-final-proposal.md](docs/omp-agy-v2.2-final-proposal.md)，统一术语表见 [GLOSSARY.md](GLOSSARY.md)，版本变更记录见 [CHANGELOG.md](CHANGELOG.md)。

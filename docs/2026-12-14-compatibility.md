# OMP / AGY 兼容检查与实施计划

## 开工前记录（基线 7ad544c + 现有工作区修改）

以实际 Windows 入口、专用 WSL2 和发布包为准，没有把 Windows `agy.exe` 当作插件的执行端。Context7 查询超额，未通过该服务核验文档；依据下面的本机命令与 npm 发布源码核对。

| 检查 | 实测结果（仅摘录去敏信号） | 能证明什么 |
|---|---|---|
| `omp --version`、`bun --version`、`npm view @oh-my-pi/pi-coding-agent version` | `omp/19.4.1`、`1.4.2`、`19.6.0` | 安装版和发布版不同，不能只测 npm 类型。 |
| `agy --version` 和 `wsl -d omp-agy-wsl -u agy -- /home/agy/.local/bin/agy --version` | Windows `1.5.9`，WSL `1.5.14`；WSL `acp --help` 仍列出 `--stdio` 与 `--process-per-session` | 默认路径不使用 Windows CLI。 |
| `omp --profile=agy-audit-1214 --no-extensions -e ./index.ts --no-session --mode rpc --no-ui`，关闭 stdin | 连续两次 `Failed to load extension: Export named 'snapcompactSupportedChars' not found in module 'omp-legacy-…`；启动期发现模式也失败 | 模块加载失败，甚至无法注册恢复命令。隔离 profile 另无默认模型，不能把消除一条 stderr 当成可用，须验命令响应。 |
| Bun 绕过 OMP 执行 `new ProviderRuntime(readConfig({})).discover()`；单独 `fetchQuota()` | `Authentication required`；`AGY quota read deadline exceeded` | 与宿主装载无关。未拿到模型目录或可解析的配额响应；超时不证明协议变了，也不证明令牌已过期。 |

## 架构与优化判定

- **换接缝，不推倒内核。** 独立 `core`、每宿主会话的 ProviderRuntime、ACP 控制器、MCP 授权回填、WSL 监督器和上下文账本各有独立的状态与回收责任。保留精确模型选择、账号隔离、原生模式、工具来源校验、图片与压缩、思维档、延后插话、未知回执隔离、配额、调试、停止和恢复。不改宿主核心或全局模型，不因认证失败自动换号、重发或换后端。
- **P0：渲染模块耦合。** `src/provider.ts:8,499` 只取图片数，却在加载时引入 18.13.1 的 `snapcompact/snapcompact`；其 `src/snapcompact.ts:69` 静态导入 `pi-natives.snapcompactSupportedChars`。19.6.0 发布包 `extensibility/plugins/legacy-pi-compat.ts` 映射 `pi-natives` 而非整个 snapcompact。混装解释了实测缺失导出。19.6.0 `pi-catalog/src/compat/request-size.ts:47` 优先模型预算；`snapcompact.ts:553–570` 无规则默认 5，另有全局覆盖。应让插件不再为了读一个数加载渲染器；用宿主实际裁剪测试约束行为。
- **P0：账号与 CLI。** 分清认证、启动、配额、清理四种故障。先核对官方登录和私有运行目录差异，不访问凭据正文，不代用户登录或退出。只有实测返回才改 schema；不得把超时当作零配额。
- **P1：维护成本。** `scripts/acceptance.ts:113–118` 写死旧版本，报告也固定旧值；原 CI 只在固定依赖上跑，捕捉不到安装版加载失败。开发基线应锁定，扩展运行时按能力使用宿主。按组升级同版本 SDK，定期自动提案并验证，不在会话里静默执行下载的代码。AGY 继续实时探测模型和窗口，不维护跨版本推测表。
- **P1：交互。** `index.ts:172–189` 状态仅有 JSON，发现错误缺下一步，用户不易区分宿主、账号和模型。保留现有机器输出，增加无需生成的分层自检；先给出结果和下一步，区分未检测和已失败。发现慢时显示进度，选择取消不改模型。
- **建议新增**：优先落地本机兼容检查与升级告警。后续可选：比较两次发现的模型增删和档位变化（仅内存，同账号周期）；按会话统计因何重建及历史重送规模（仅计数不存正文）；切换账号前展示将重建的历史范围。后两项需先明确隐私与计量口径，不能把上下文读数当账单。

## 实施顺序与通过条件

1. 对齐 19.x SDK、去掉原生渲染依赖，更新受影响的调用及宿主合同；确认实际 OMP 可载入并执行命令，而非只看编译成功。
2. 排查真实 WSL 认证路径和配额，改善错误与诊断交互。保持默认惰性，不自动登录；显式发现才启动 CLI。对无法授权的实机项目记为阻塞，不以离线测试替代。
3. 增加免生成宿主检查和自动依赖更新路径；验收脚本记录实际版本。保留现有端到端只读冒烟的工具及回收断言。
4. 验证类型、相关回归、独立打包、真实安装版和发布版宿主、终端交互、WSL 发现与清理；仅在认证可用时验证只读生成。结果另列，不回写基线。

## 实施后验收（去敏摘录）

**结论：两个宿主的加载与本地命令均已通过；恢复登录后，安装版 OMP 19.4.1 已用 Hydrogen 完成真实只读工具闭环。** 下表为登录前的基线，不代表当前账号状态。

| 验证 | 结果与证据边界 |
|---|---|
| SDK 与运行时 | 锁定 OMP SDK 19.6.0；系统 Bun 1.4.2 启动发布包明确报 `Bun runtime must be >= 1.4.4`，且新 SDK 的临时 SQLite 建库报 `no such table: main.cache`。使用独立 Bun 1.4.4 测试，不覆盖系统 Bun。 |
| 实机 RPC，`bun scripts/host-smoke.ts` | `{"ompVersion":"19.4.1","extension":"loaded","status":"stopped","doctor":"local","agentInvoked":false}`，退出 0。 |
| 发布版 RPC，`bun scripts/host-smoke.ts node_modules/@oh-my-pi/pi-coding-agent/dist/cli.js` | `{"ompVersion":"19.6.0","extension":"loaded","status":"stopped","doctor":"local","agentInvoked":false}`，退出 0。两个入口均检查命令归属、状态、无生成和退出。测试使用临时 HOME 和独立 daemon，未切换系统 OMP。 |
| Windows ConPTY，隔离配置，120×38 | 19.4.1 输入 `/agy-doctor` 可见 `Runner: wsl; profile: custom-clean; discovery: ondemand.`、`Authentication and quota: not checked.`；两版输入 `/agy-doctor live` 都可见 `AGY live discovery failed. Authentication required. Check WSL connectivity and sign-in.`。未完成浏览器认证，未操作 `/logout`。 |
| 同一 WSL 用户，不经过插件 | `agy models` 退出 1，登录提示匹配，未看到模型；公开 HTTPS 根地址 `oauth2.googleapis.com`、`antigravity.google` 分别返回 404、200，仅证明这两个请求收到响应，不等同于授权或配额服务可用。 |
| 回归 | `bun run check` 通过。下列定向测试在 Bun 1.4.4 下 **223 pass / 0 fail / 1924 expect**，不是全仓测试。`bun scripts/check-package.ts` 验证 30 个文件，独立消费者无 OMP 即可加载核心。 |

```sh
bun test test/entry.test.ts test/account-login.test.ts test/host-contract.test.ts test/ledger.test.ts test/provider.test.ts test/provider-lifecycle.test.ts test/provider-compaction.test.ts test/boundary-steering.test.ts test/controller-steering.test.ts test/controller-timer.test.ts test/steering-quarantine.test.ts test/quota.test.ts test/status.test.ts test/provenance.test.ts test/thinking.test.ts --timeout 20000
```

### 功能优化与保护范围

- 新宿主历史可能多出 `[1 image omitted: provider image limit]` 等计数块。初次回归中连续读取用例的激活世代从预期 1 变为 2。现在按本轮捕获的来源、顺序、数量和保留图字节验证裁剪。真实宿主转换加受控 controller 的七图用例覆盖普通、压缩和模型上限 2 三种情况，均断言单次启动、7 个原工具请求完成、0 次误重建，真实编辑仍重建。没有用离线结果估算节省的账单 token。无模型覆盖时按默认 5 图；宿主只改全局 `fallbackImageCountBudget` 的非默认投影未单独验收。
- 前台账户登录适配宿主 `suspend` 与旧式终端生命周期；认证、清理、超时、目录为空和 MCP 能力故障分别给出恢复建议。未知媒体不会伪装成图片或静默丢弃。保留 `/agy-status` JSON。新命令和升级流程见 [README](../README.md#升级后先检查不提交模型请求)。
- 升级策略调整：不做每周 SDK 更新 PR。它更新的是仓库开发依赖，不是用户安装的 OMP 或 WSL 中的 AGY。保留推送和 PR 时的 CI、按需宿主检查及实时模型发现。AGY 升级仍由用户选择是否执行[官方更新命令](https://antigravity.google/docs/cli/reference/)，不在会话里替换二进制或修改全局角色。

### 恢复登录后的实机证据

`.acceptance/hydrogen-live-1214/hydrogen-summary.json`：直接 RPC 路径，安装版 `omp/19.4.1`，精确模型 `omp-agy/gemini-4-hydrogen`。启动和发现 10.499 秒，只读任务 7.277 秒。文件内随机 UUID 与最终回答完全一致；1 个回合、1 次 `read`、1 次交付、0 pending、0 重建。停止状态和清理状态均为 `stopped`，进程退出 0。首次删除临时目录失败，随后用探针标记核对并清除。此直接测试没有代替自动脚本的独立 Linux 清理证据。

原自动脚本在提交任务前失败：测试用非 AGY 模型没有声明认证方式，且把并发的 WSL 启动都算成了模型发现。现按实际 ACP 与配额启动分别计数，仍要求只发现一次、准备子代理不再发现。答案只写在 `probe.txt` 内容中，不再通过文件名泄露。

**自动验收最终通过**（本机 `.acceptance/hydrogen-automation-final/report.json`，`classification: observed`）。首次修复后 Windows 临时目录仍被占用，总判定为失败；最终版只对临时目录删除做限时等待，不重试生成。此前残留的两个测试目录已按宿主进程和探针身份核对并清除。

| 安装版 OMP 19.4.1 + Hydrogen | 按需发现 | 启动发现 |
|---|---|---|
| ACP 启动 / 后台配额查询 | 2（发现、对话）/ 1 | 1（发现）/ 1 |
| 非 AGY 子代理准备，不生成、不重复发现 | 2 | 2 |
| 真实生成 | 1 次只读任务，1 次 `read` 交付，随机标记完全匹配，0 重建 | 无 |
| 清理回执、Linux 独立核验、Windows 临时目录删除 | 均通过 | 均通过 |
| 宿主退出码 | 0 | 0 |

`bun run check` 通过；`bun test test/cleanup-receipts.test.ts test/host-contract.test.ts` 11 通过、0 失败；`bun scripts/host-smoke.ts` 实测本地命令未调用模型。

按需运行 `bun scripts/activation-smoke.ts --model gemini-4-hydrogen`。只读生成只在按需发现路径执行，启动发现路径不生成。配额查询的启动次数不能证明配额数据准确；上述结果也不外推至其他模型或未实测的 CLI 版本。

## 自动适配与插件更新验收

**自动适配优先**：宿主按实际接口选路；新激活比对实时目录，变化时另开无工具探测，清理成功才重新注册。不会根据相似名称猜测模型、档位或上下文。相同版本、仅容量变化可通过 `/agy-discover` 重测。未知协议变化仍需修复，`/agy-doctor report` 用于提供去敏证据。插件更新独立于宿主、CLI 和依赖升级，默认仅低频提醒，安装须显式操作或选择 `auto`。

| 验证 | 实测结果与限制 |
|---|---|
| 类型与回归 | `bun run check` 通过；Bun 1.4.4 下列 18 个文件 **221 pass / 0 fail / 2847 expect**，本机记录 `.acceptance/auto-verified.log`。含版本变化后 600000 → 500000 的受控缩窗拒绝、选择歧义、无 widget 宿主、更新期间授权撤销与本地修改。不是全仓测试。 |
| 真实宿主 | `scripts/host-smoke.ts` 在 19.4.1 安装版和 19.6.0 发布包均确认 `/agy`、`/agy-update` 注册及本地状态与诊断，`agentInvoked: false`。`bun scripts/check-package.ts` 通过，33 个分发文件，独立核心无须 OMP。 |
| Windows ConPTY、隔离用户目录 | 19.4.1 显示 `OMP: 19.4.1`；`/agy-doctor report` 显示 `lastDiscovery: null`、`issue: null`。`/agy-update off` → `auto` → `off` 的通知和磁盘策略一致。启动检查记录 1 份。关闭后手动 `check` 返回 `No stable vX.Y.Z tags found.`，策略仍为 off；未更改个人策略。 |
| 发布与回退边界 | 临时 Git 仓库完成带注释标签快进、回退到旧提交、再升级；来源、标签与包版本不符，依赖变化，分叉、锁、未提交修改、忽略文件冲突、宿主检查失败均拒绝。用本地上游替代远端，安装和宿主阶段由受控测试替代；真实宿主另测。没有远端稳定标签，未执行线上安装，也未发布版本。 |
| Hydrogen 实机回归 | `.acceptance/auto-hydrogen/report.json`：19.4.1 按需路径 2 次 ACP、1 次配额，文件随机值匹配、1 次交付、0 重建；启动发现 1 次 ACP、1 次配额、无生成。两条路径回执、Linux 进程独立检查及临时目录清理通过，退出 0。实机并未替换 CLI 来模拟未来升级。 |

```sh
bun test test/{update,update-install,controller-startup,controller-selectors,controller-windows,thinking,entry,status,provider-lifecycle,provider,provider-compaction,controller-steering,controller-timer,boundary-steering,steering-quarantine,account-login,host-contract,agent}.test.ts --timeout 30000
```

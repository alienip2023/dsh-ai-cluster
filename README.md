# AI 集群控制

[English](README.en.md)

`dsh-ai-cluster` 0.5.1 是一个 DSH 插件。主机（hub）通过「AI 集群控制」面板查看节点并分配任务，副机（worker）在自己的工作区执行任务并回传结果。协议版本仍为 **1**。

**运行模式**：首次打开设置总览时选择，默认单机。两插件共用同一 DSH_HOME 下的选择。已有联盟角色、接入地址或配对记录的用户保留原配置。使用「切换运行模式」修改，等待在途任务与回执完成后重启 DSH 生效。

## 一、五分钟上手

在运行 DSH 的主机和副机上，安装同一版本的 `.tgz`：

```sh
dsh plugin install <tgz>
```

1. 在主机启用 hub，打开面板的「机器」页，展开「添加机器」，复制 `pair` 配置行。
2. 在副机启用 worker，填入配对码并配置本机允许访问的目录 `roots`。启用后回到主机的「机器」页，确认副机在线。
3. 在「任务」页选择节点和任务类型，填写任务内容。派发 agent 任务时可指定模型（`model`）。

**同步模型和降级链**：联盟模式下，主控和可信节点安装 Cluster-Bot ds-v4.14.10，并在两端启用 LLM Fallbacks 0.9.2-fork.2。在主控设置模型、降级链和时段即可。直连模型的凭据会通过加密连接写入节点凭据文件；不传角色提示词或工具权限。节点保留本地角色定义及团队偏好。节点校验运行中的配置、模型适配器与凭据后才免重启；撤销、超时或宿主不支持时仍走原有重启流程。

与 Cluster-Bot 联合部署时，主控和所有节点使用同一对发布包。升级前将两份包分发到每台机器并核对 SHA-256。待在途工作结束后，在维护窗口完整退出 Desktop 并停止所有节点的 Harness 服务。所有机器安装完同一对包后，再启动 Desktop 和节点服务。逐台核对包哈希、安装版本及回连后恢复派单。节点支持直连，单独停 Hub 不会停止节点之间的通信。

可使用 `bin/dsh-remote-setup.js`（命令名 `dsh-remote-setup`）生成配置，或用 `--doctor` 检查配置。Windows 可双击 `bin/setup.cmd` 打开向导。完整配置见[部署指南](profiles/README.md)。

## 二、配对与接入路径

- `dshra1://` 配对码包含连接凭证，请按口令保管。`roots` 不在配对码里，由副机配置。显式配置优先，例如 `hubUrl` 可覆盖码内地址。
- 用 DSH 原生 agent runner 的副机可声明 `inject: ['tools', 'agentLoop', 'sessions']`，使 agent 能使用 DSH 服务。缺少 `tools` 时，agent 没有对应的 DSH 工具。
- 副机校验主机身份。配对码可携带主机指纹，也可通过 `pinnedHubFingerprint` 显式指定。首次信任（TOFU）的记录保存在副机的 `hub-pin.json`。
- 直连和中继的降级链见[部署指南](profiles/README.md)。公网入口使用 `wss://` 和 TLS 反向代理，配置示例见[中继部署模板](deploy/relay-vps/)。开启 `relayE2E` 且成功协商时，中继只见密文（实现见 `lib/e2e.js`）。

## 三、面板与局域网发现

主机面板有「总览」「机器」「团队」「任务」四个页面：「总览」看拓扑、连接诊断、节点版本和未送达消息；「机器」管理节点，含「添加机器」，以及局域网发现（可开启或关闭，也可手动扫描附近节点）；「团队」管理各机器上的 Bot、模型目录和团队记忆；「任务」派发并管理任务。工具栏的「设置」抽屉里是本机角色、连接配置、环境体检，以及可靠通道的待送达队列。发现用于列出候选节点，正式接入仍需配对。建议只在可信局域网开启发现。

## 四、链路与传输

- 主机按节点累计传输字节。接收计数来自已接收的产物分块，发送计数来自成功发出的文件上传分块。
- 节点卡在直连链路有测量值时显示帧 RTT（往返时间）趋势。
- 副机会采集连通性。读到有效的 `frpc` 本地端口配置时，会对副机自己的 `127.0.0.1:<localPort>` 做 TCP 探测，检查监听是否可达。

## 五、派单与分配台账

主机可派发 `agent` 或 `exec` 任务。`exec` 与 `agent` 默认都自动派发（`approval:"auto"`，0.4.19 起）；需要人工把关时显式传 `approval:"manual"`，任务会挂起等面板批准，审批超时会拒绝该任务。

独立 hub 的分配台账默认保留最近 200 条任务结束记录，包含任务 ID、节点、状态和时间。配置状态目录后，台账落盘，可在重启和清理任务列表后查阅。通过 `GET /api/ai-cluster/ui/assignments` 可按节点筛选，旧前缀 `/api/remote-agent/ui/assignments` 同样可用。插件没有每日配额。

## 六、工具速查（共 26 个）

这里按主工具计数。用 `remote_nodes` 查看节点，用 `remote_task` / `remote_task_batch` 派单，用 `remote_status` 查看进度。结果摘要和产物可分别通过 `remote_handoff`、`remote_manifest` 和 `remote_pull` 读取。副机的 `roots` 和 `denyPaths` 限定文件操作范围。

## 七、一键修复

先预览，再确认写入。修复器处理能从配置判定的问题，例如角色和监听地址，并在写入前备份 DSH 配置。确认修改前，请检查预览中列出的变更。

## 八、外部工具检测

面板可以检查本机工具并提示缺项。**为什么不代下载？** 安装来源、版本和时机由操作者确认。

## 九、文件写入与进程诊断

写文件和终止进程会主动放宽边界。文件写入受 `roots` 和 `denyPaths` 限制，并要求 `confirm: "yes"`。`remote_ps` 和 `remote_port` 用于只读诊断。`remote_kill` 有三道护栏：显式确认、保护插件及其父进程、保护关键系统进程。

## 十、真实环境自检与派单前门禁

`remote_selfcheck` 检查副机工作区和运行能力。支持自检的节点在派单前可重新检查环境，阻断项会拦下任务。

## 十一、后台代理管理与会话级开关

用 `remote_agents` 查看后台代理，用 `remote_interrupt` 请求中断。启用会话门禁后，可在会话内用 `/remote-agent on` 或 `/remote-agent off` 控制远程工具入口。

## 十二、双向文件互传与桌面截图

`remote_file` 可在授权目录之间互传文件，单文件上限为 512MiB，按 256KiB 分块并做 SHA256 校验。上传需确认。副机有桌面捕获能力时，可用 `remote_screenshot` 请求截图。

Linux 副机的截图默认关闭。要启用，在副机进程的启动环境中设置 `DSH_REMOTE_X11_DISPLAY=:0`（把 `:0` 换成本机目标 X11 屏幕，也接受 `:0.1` 这样的屏幕编号），并提供支持 `x11grab` 的 `/usr/bin/ffmpeg`。副机服务用户须已有该屏幕的访问权限。会话使用非默认授权文件时，在同一启动环境中指定 `XAUTHORITY`。重启副机后，通过 `remote_selfcheck` 的 `purpose: gui` 检查实际能否捕获。Wayland 合成器的桌面捕获不受支持。

## 十三、协议帧与能力（与 ds-bot 对接）

协议版本仍为 **1**。下面是 ds-bot 与 AC 对接用到的帧；字段细节以 `lib/protocol.js`（线上）和 `src/wire/*`（源码副本，漂移测试保证两者一致）为准。

- **`bot/turn`**（主控 → 节点）：把一句话投进节点上已有的 Bot 会话。可带 `mode`：`steer`（并入正在跑的回合）或 `queue`（排队等下一回合），需要节点带能力 `bot-turn-mode/1`；旧节点忽略 `mode`。可带 `attachments` 清单（≤ 8 条，每条 `{ index, name, kind: 'image'|'file', mediaType?, bytes, sha256, chunks }`），点名同一 `exchangeId` 下先到的 `bot/attach` 分块；清单任何一条不合格则整个回合被拒（`bot-turn-attachments-invalid`），不会悄悄丢附件。
- **`bot/attach`**（主控 → 节点，能力 `bot-attach/1`）：把用户消息里的图片/文件按块送给节点 Bot，载荷 `{ nodeId, remoteBotId, exchangeId, index, chunk, chunks, data }`（`index` 0..7 是本回合第几个附件，`chunk` 从 0 起、`chunks` ≤ 40，`data` 是 base64、单块 ≤ 1,100,000 字符；单个附件 ≤ 20 MiB）。没有结果帧；主控先发完全部分块，再在**同一条链路**上发点名它们的 `bot/turn`，节点收到分块后在同一个 tick 内同步交给接收方 `remote-agent:bot-attach`，所以分块一定先于回合登记。带附件的 `bot/turn` 走主控链路（不走节点直连），与分块同一条连接以保证顺序；整帧加密，明文会被节点拒收。校验失败回 `error` 帧（`bot-attach-*`）。
- **`bot/turn-result`**（节点 → 主控）：回合的答案。链路断开时节点按退避重发约 30 分钟；主控侧该回合保持 `running` 并标 `linkLost`（面板轮询可见），晚到的结果照常结算，2 小时仍无结果才判失败并写审计。结果帧校验失败不会静默：主控记审计，认得出回合时回一个明确的失败结果。
- **`bot/action`**（主控 → 节点）与 **`bot/action-result`**：替用户对节点 Bot 的界面状态做操作，`action` 为 `card-answer`、`task-stop`、`task-send`、`task-start`；需要能力 `bot-action/1`，加密，回执校验失败会立刻以失败结算请求方。
- **`bot/trace`**（节点 → 主控，能力 `bot-trace/1`）：节点 Bot 一个回合里的思考过程与工具步骤，让主控页面像本地 Bot 一样显示「思考过程」和工具步骤。载荷 `{ nodeId, remoteBotId, exchangeId, seq, final?, items, omitted? }`：`items` 是追加式日志（`{ i, t:'a', think?, calls?, end? }` 一条助手消息、`{ i, t:'r', id, ok, out? }` 一个工具结果），主控按序号 `i` 去重、排序；回合进行中分批（节流）发出，回合结束时在 `bot/turn-result` 之前再发一帧 `final:true`，带全部步骤，用来修补丢掉的中间帧。文本字段有长度上限（超出在文末写「…[已截断 N 字]」），条数 / 字节超限丢弃的数量记在 `omitted` / `clipped`，不静默；整帧加密。节点只在 hub 的 welcome 里带了 `bot-trace/1` 后才发，旧 hub 一帧也收不到。
- **`roster/report`**（节点 → 主控）：节点 Bot 名册，附带每个 Bot 正在跑的任务摘要和等待人回答的**卡片**（`cards`，能力 `roster-cards/1`；每个 Bot 最多 8 张，正文 2000 字）。整帧不超过 512 KiB：超出时按「卡片正文 → 技能正文 → 最旧任务 → 卡片」裁，不丢 Bot，被裁的内容在 `trimmed` 里列出；内容未变的名册 30 秒内不重发。
- **能力**（节点 hello 的 `caps`）：`bot-turn-mode/1`、`bot-action/1`、`roster-cards/1`、`bot-trace/1`、`bot-attach/1`、`config-models/1`（只有节点上报，主控 welcome 不带；hello 另带 `acVersion`）；hub 在 welcome 的 `caps` 里带 `memory-sync/1`、`bot-trace/1`。ds-bot 在使用前读取这些能力（从节点 hello 的 `caps`）：缺能力的节点退回到它能做的事，并提示哪台节点需要升级到 0.4.21；能力未知（节点未连上或旧版 AC 不上报）按「能」处理，由节点自己的拒绝如实显示。
- **加密**：E2E 会话建立后，节点上行的会话/控制帧必须是密文，明文会被主控丢弃、审计并回 `e2e-required`（`hello`/`ping`/`pong`/`error`、握手帧和遥测除外）。

### ds-bot 与 AC 的配套版本

主控和每个节点都要装配套的两个插件。ds-bot 读取节点 hello 里的能力和 `acVersion`，AC 不够新的节点会在 Bot 列表里被标出「需要升级」，并说明缺什么。

| ds-bot | 需要的 AC（主控和节点） | 这一版新增的依赖 |
| --- | --- | --- |
| 0.3.10-fork.99～100 | 0.4.19 | 节点 Bot 与主控 Bot 一致所需的帧（`bot/action`、`bot/turn` 的 `mode`、名册卡片） |
| 0.3.10-fork.101～102 | 0.4.21 | `bot/trace`（思考过程与工具步骤） |
| 0.3.10-fork.103～106 | 0.4.26 | `bot/attach`（图片和文件）；0.4.26 起附件不加密不发、不被后面的回合反超、旧 ds-bot 不会悄悄丢附件 |
| 0.3.10-fork.107 | 0.4.27 | 节点模型能力落盘（节点上的模型能读图片）；节点没有主 Bot |
| 0.3.10-fork.108 | 0.4.30 | 节点上报 `acVersion` 和 `config-models/1`，主控据此精确判断哪台节点的 AC 不够新 |

进一步阅读：[部署指南](profiles/README.md)、[已知问题](KNOWN-ISSUES.md)、[安全说明](SECURITY.md)、[更新日志](CHANGELOG.md)和 [MIT 许可证](LICENSE)。

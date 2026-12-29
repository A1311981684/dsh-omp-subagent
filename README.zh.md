# dsh-omp-subagent

<p align="center"><img src="icon.svg" width="96" height="96" alt="dsh-omp-subagent 图标"></p>

[English](README.md) | 中文

这个插件把本机的 OMP（oh-my-pi CLI，命令 `omp`）接成 DSH 的子智能体。模型调用 `omp` 工具，把任务交给一个独立的 `omp-dev` 进程，拿回最终回答；同时在 DSH 里生成一个可打开、可查看的只读子会话，记录任务、推理、回答、工具调用和结束状态。

## 为什么用这个插件

- 继续把 DSH 当主工作区，把编码任务交给本机 OMP 执行并拿回结果，不用切终端，也不用复制粘贴 prompt；想换后端可以选 `dsh-pi-subagent` 或 `dsh-codex-subagent`，三者可以并存。
- 每次委派都是真正的 DSH 子会话：能看到 OMP 读了什么、改了什么、跑了什么，也能把返回的 session id 传回去继续同一个 OMP 会话。
- 默认安全边界偏保守：隔离 OMP agent 状态，只允许 `danger-full-access` 父会话，默认不读项目 `.omp` 配置、不注入 `AGENTS.md`/`CLAUDE.md`，不复制 OAuth 登录；确实需要当前目录项目说明时，再显式设 `projectInstructions: true`。

它从 `dsh-pi-subagent` v0.3.0 派生（MIT，同作者），保留 DSH 0.4 的 `sessionData` 子会话生命周期。区别是后端换成了 OMP：`dsh-pi-subagent` 调 Pi，`dsh-codex-subagent` 调 Codex CLI，本插件调 OMP，工具名是 `omp`，并且多了 OMP 专用隔离和宿主机权限闸门。

## 截图

![插件已安装](docs/screenshots/01-plugin-installed.png)

![子会话](docs/screenshots/02-child-session.png)

![续跑后的子会话](docs/screenshots/03-child-session-continued.png)

这三张图来自单独的演示 profile 和临时 `/tmp` 项目。图中是插件页和只读子会话的轨迹视图；侧栏、本机源码路径和其他 profile 数据都已裁掉。

## 先看风险：OMP 能碰宿主机

**OMP 继承当前用户的文件和进程权限，没有操作系统沙箱。** `cwd` 不是写入边界：OMP 可以读写当前用户能访问的任何文件，也可以启动本机进程。

所以本插件只允许父会话处于 `danger-full-access` 时启动 OMP。默认的 `workspace-write` 会话和 `read-only` 会话都会被拒绝。没有绕过开关，服务缺失、报错或返回非法模式也一律拒绝。每次调用都会重新检查，包括续跑。

默认 `--approval-mode` 是 `yolo`，因为无人值守跑编码任务时，需要让 OMP 直接改文件、跑命令。`yolo` 不会增加任何 OS 沙箱。`write` 会拦住 bash；`always-ask` 和 `always-ask-cached` 在无人值守时可能一直等输入。

## 插件做什么

插件注册一个 `omp` 工具。每次调用起一个 `omp-dev` 包装脚本，由它负责 OMP 的运行环境；插件自己负责 DSH 子会话和进程生命周期：

1. **跑任务**：校验参数、检查父会话权限和子会话归属，把任务说明写进临时目录，在独立进程组里启动 `omp-dev`，边收边解析 stdout 的 NDJSON，最后返回 OMP 的最终回答。
2. **实时投影**：先按 DSH 0.4 的流程建好子会话（`sessionData.create` → `sessions.prepare` → `data.flush` → `enter`/`announce`），追加开头事件和父会话的 `subagent/catalog` 行，再启动 OMP。之后把 OMP 的每条记录投影成 DSH 事件：每次 OMP turn 对应一个 step，助手内容映射成推理、文本和工具调用，`tool_execution_end` 映射成工具结果，最后补上 `turn/end`。

投影失败不会影响派活结果。DSH 服务缺失、append 被拒或输出不是合法 NDJSON 时，插件只记警告，任务照样跑完。插件不导入任何 `@deepseek-ai/*` 包，也不加运行时 npm 依赖，只用 `node:` 内置模块。

## 前置条件

- DSH `>=0.4.0-rc.1 <0.5.0-0`。
- Node.js `^22.19.0 || >=24.0.0`。
- 本机安装 OMP CLI，命令 `omp` 能跑（建议先试 `omp --version`）。插件不绑定 OMP 小版本；OMP 的事件格式可能随上游变化。
- 父会话必须是 `danger-full-access`。默认 `workspace-write` 会被拒绝，并提示切换到完全访问。

## 安装

这个包是 DSH bundle：`package.json` 里声明了 `dsh.bundle.patch = ./cordis.patch.yml`。装上包，插件就会挂载并注册 `omp` 工具。

```bash
# 从 npm 装
dsh plugin --profile web add dsh-omp-subagent

# 从 GitHub 装
dsh plugin --profile web add git+https://github.com/A1311981684/dsh-omp-subagent.git

# 从本地目录装
dsh plugin --profile web add file:/path/to/dsh-omp-subagent
```

也可以写进 profile 清单 `~/.dsh/profiles/<name>/package.json`：

```json
{
  "dependencies": {
    "dsh-omp-subagent": "git+https://github.com/A1311981684/dsh-omp-subagent.git"
  },
  "dsh": {
    "profile": {
      "bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "dsh-omp-subagent"]
    }
  }
}
```

装完重启 DSH（或等 HMR 重载），模型就会多出 `omp` 工具。

插件默认直接执行包内自带的 `bin/omp-dev`，不需要先在本机另外装包装脚本。包本身也声明了 `omp-dev` 命令；想在终端里直接用，可以全局安装，或者建一个可选的软链，例如 `~/.dsh/bin/omp-dev` 指向包里的 `bin/omp-dev`。插件启动不依赖这个软链。想换成自己的包装脚本，就在 profile 的 `cordis.patch.yml` 里改 `command`：

```yaml
- insert:
    - id: subagent-omp
      name: dsh-omp-subagent
      config:
        # command: /absolute/path/to/omp-dev
        # approvalMode: yolo
        # isolate: true
        # projectInstructions: false
        # projection: true
```

## OMP 怎么跑

### 默认隔离 agent 目录

默认 `isolate: true`，每次运行都新建一个私有临时目录：

- scratch 目录权限是 `700`，子进程的 `PI_CODING_AGENT_DIR` 指向里面的 `agent` 目录。
- 只从源 agent 目录复制 `config.yml` 和 `models.yml`（存在才复制）。`APPEND_SYSTEM.md`、`agent.db`、历史会话、缓存、插件目录和技能目录都不复制。
- 凭据先用源目录执行 `omp auth export`，再用本机 Node 过滤：只保留 `credential.type === "api_key"` 且不带 `refresh` 字段的条目，然后通过管道直接喂给隔离目录的 `omp auth import -`。`omp auth import` 会把选中的 API key 写进临时 agent 目录里的 OMP 凭据库 `agent.db`；该目录位于 `700` 的 scratch 中，插件会在进程组退出后删除整个 scratch（正常结束、出错、取消和 SIGKILL 兜底都包含）。凭据不会打印到 stdout、stderr、日志或记录文件。OAuth 和带 refresh 的条目会被丢掉，避免 OMP 刷新时把本机真实登录踢掉。
- `auth export` 的 stderr 会被屏蔽。导出或导入失败时，只打一行通用警告，任务继续跑；环境变量里已有的 key 仍然可用。如果源目录只有 OAuth 登录，默认隔离模式无法认证，需要给 provider 的 API key 环境变量，或者用 `--share-agent`。
- OMP 使用 `--untrusted-project`，所以项目里的 `.omp` 配置、项目规则、扩展、prompts 和 skills 都不会加载。默认情况下，包装脚本不读取也不注入 `$cwd/AGENTS.md` 和 `$cwd/CLAUDE.md`。只有显式设置 `projectInstructions: true`（包装脚本参数 `--project-instructions`）时，才读取当前目录的这两个文件（不递归；不存在就跳过），放进固定规矩之后、本次任务之前的“项目说明文件”段。开启后仓库内容会进入 `yolo` OMP 的 prompt，只应对可信仓库启用。隔离目录中没有全局 `APPEND_SYSTEM.md`，因此它也不会加载。
- 包装脚本在 state 目录写一个临时 overlay 配置，关闭 OMP 自动更新和 autolearn（`update.auto: false`、`autolearn.enabled: false`），并用第一个 `--config` 传给 OMP；用户自己传的 `--config` 文件排在后面，可以覆盖它。
- 包装脚本先取 `OMP_DEV_AGENT_DIR`（没有则取 `PI_CODING_AGENT_DIR`，再没有则 `$HOME/.omp/agent`）作为源目录，再 unset `OMP_PROFILE`、`PI_CODING_AGENT_SESSION_DIR` 和 `PI_CONFIG_DIR`，避免 profile 或宿主变量绕开所选目录。`DEEPSEEK_API_KEY` 等 provider key 会保留。本插件不支持 OMP profile；要指定源目录请用 `OMP_DEV_AGENT_DIR`。

包装脚本不改全局 `umask`，所以 OMP 往项目里写文件时仍按用户平时的权限来。日志和派活记录会明确设成 `600`，scratch 目录是 `700`，会话目录会创建或收紧为 `700`。OMP 自己写出的会话文件不保证是 `600`（可能是 `664`），所以靠 `700` 的目录阻止其他用户访问；不要为了改会话文件权限去设全局 umask。

`--share-agent`（配置里是 `isolate: false`）不建临时 agent 目录，也不设置 `PI_CODING_AGENT_DIR`，直接用调用者的真实 agent 目录。state 目录仍然存在，但只用来放临时 overlay，并在脚本退出时删除。好处是 OAuth 登录、用户配置和全局提示都能用；代价是也会加载用户全局 `APPEND_SYSTEM.md`，并且 OMP 可能更新真实的 agent 状态和凭据库。默认不要开。

### `omp-dev` 包装脚本契约

| 参数 | 含义 |
| --- | --- |
| `--brief <file\|->` | 必填。任务说明文件；传 `-` 从 stdin 读。包装脚本会把固定规矩拼在前面。 |
| `--cwd <dir>` | 必填。子进程的工作目录。 |
| `--model <model>` | 可选。传给 `omp --model`；不给就用 OMP 自己的配置。 |
| `--thinking <level>` | 可选。传给 `omp --thinking`。 |
| `--tools <list>` | 允许的内置工具。默认 `read,bash,edit,write,grep,glob,todo,wait`。 |
| `--mode text\|json` | `json` 让 stdout 输出 NDJSON，并给 OMP 传 `--mode json`；`text` 完全不传 `--mode`。 |
| `--log <file>` | 把 stdout 和 stderr 分别 tee 到同一个 `600` 文件，stdout 保持干净。 |
| `--session-id <id>` | 新建指定 id 的 OMP 会话。和 `--resume` 互斥。 |
| `--resume <id>` | 续跑指定 id 的 OMP 会话。和 `--session-id` 互斥。 |
| `--session-dir <dir>` | 会话目录。必须同时给 `--session-id` 或 `--resume`，默认 `$HOME/.dsh/omp-sessions`，权限保持 `700`。 |
| `--approval-mode <mode>` | `always-ask`、`always-ask-cached`、`write`、`yolo`，默认 `yolo`。 |
| `--project-instructions` | 显式 opt-in。读取 `$cwd/AGENTS.md` 和 `$cwd/CLAUDE.md`（只读当前目录，不递归），放进固定规矩之后、本次任务之前；默认关闭。`--untrusted-project` 始终传给 OMP。 |
| `--share-agent` | 不建隔离目录，直接用源 agent 目录。 |
| `--config <path>` | 可重复。OMP 配置 overlay 文件路径；排在包装脚本内置 overlay 之后，因此可以覆盖它。 |
| `--max-time <duration>` | 可选。传给 `omp --max-time`（例如 `5m`），没有默认时限；不能以 `-` 开头，不能含控制字符。 |
| `-h`、`--help` | 打印用法。投影开启时，插件每次运行前探测一次里面有没有 `--mode`。 |

不带任何 session 参数时，包装脚本给 OMP 传 `--no-session`；带 `--session-id` 时传 `--session-id <id> --session-dir <dir>`；带 `--resume` 时传 `--resume <id> --session-dir <dir>`。插件的新委派只用 `--session-id`，续跑只用 `--resume`。**续跑不能用 `--session-id`**：OMP 遇到不存在的 `--session-id` 可能静默新建，而 `--resume` 会明确报错。

OMP 命令参数顺序固定：

```text
omp -p --cwd <cwd> --untrusted-project <session args> --no-tools --tools <list> \
  --no-skills --no-rules --no-extensions --no-lsp \
  --approval-mode <mode> [--mode json] [--model ...] [--thinking ...] [--max-time ...] \
  [--config ...]...
```

第一个 `--config` 是包装脚本的临时 overlay；用户提供的 `--config` 路径排在它后面。包装脚本会设 `OMP_SKIP_SETUP=1` 和 `PI_SKIP_VERSION_CHECK=1`，并通过 overlay 关闭 OMP 自动更新和 autolearn。

| 环境变量 | 默认值 | 含义 |
| --- | --- | --- |
| `OMP_BIN` | `omp` | 要执行的 OMP 可执行文件。 |
| `OMP_DEV_RULES` | `<封装真实目录>/../rules/OMP-DEV-RULES.md` | 拼在任务说明前的固定规矩（先解析封装自己的软链）。 |
| `OMP_DEV_AGENT_DIR` | `${PI_CODING_AGENT_DIR:-$HOME/.omp/agent}` | 源 agent 目录，用来复制配置和导出 API key；在改子进程环境前先记下来。 |
| `OMP_DEV_SESSION_DIR` | `$HOME/.dsh/omp-sessions` | 没传 `--session-dir` 时的默认会话目录。 |
| `OMP_DEV_RECORD_DIR` | `$HOME/.dsh` | 派活记录目录，写 `omp-delegations.log`。 |
| `OMP_DEV_MODEL` | — | 可选默认模型；空表示用 OMP 自己的配置。 |
| `OMP_DEV_TOOLS` | `read,bash,edit,write,grep,glob,todo,wait` | 默认内置工具列表。 |
| `OMP_DEV_APPROVAL_MODE` | `yolo` | 默认审批模式。 |

每次运行走到包装脚本末尾时，会往 `${OMP_DEV_RECORD_DIR:-$HOME/.dsh}/omp-delegations.log` 追加一行：退出码、模型、cwd、起止时间和任务说明第一行的前 60 个字符。记录文件权限 `600`，不含凭据。

## 配置

所有字段都可选，bundle 默认不传任何配置。配置在挂载时校验，写错会在加载时直接报错，不会拖到第一次派活。

| 字段 | 默认值 | 说明与约束 |
| --- | --- | --- |
| `command` | 包内 `bin/omp-dev` | 要执行的包装脚本，必须是非空字符串。可以改成 `~/.dsh/bin/omp-dev` 或其他兼容封装。 |
| `args` | `[]` | 追加在插件参数后面的额外参数，必须是字符串数组。 |
| `model` | — | 设置后传 `--model`；不能以 `-` 开头，不能含控制字符。 |
| `thinking` | — | 设置后传 `--thinking`；不能以 `-` 开头，不能含控制字符。 |
| `maxTime` | — | 可选。传给 `--max-time`，用于限制重试和长任务耗时；省略时不设默认超时。不能以 `-` 开头，不能含控制字符。 |
| `tools` | `read,bash,edit,write,grep,glob,todo,wait` | 内置工具白名单。必须非空，不能含换行或 NUL。 |
| `projection` | `true` | `false` 时不建子会话、不探测 `--mode`、不传 `--mode json`；任务照常跑，宿主权限闸门照常检查。 |
| `approvalMode` | `yolo` | 只能是 `always-ask`、`always-ask-cached`、`write`、`yolo`，传给 `--approval-mode`。 |
| `isolate` | `true` | `false` 时给包装脚本传 `--share-agent`，直接用源 agent 目录。 |
| `projectInstructions` | `false` | `true` 时给包装脚本传 `--project-instructions`，读取并注入当前目录的 `AGENTS.md`/`CLAUDE.md` 到 `yolo` OMP prompt；只应对可信仓库开启。 |
| `labelPrefix` | `omp · ` | 新子会话标签的前缀。不能含控制字符；设为 `""` 可关闭。 |
| `logMode` | `summary` | `summary` 由插件写精简日志；`full` 把 `--log` 交给包装脚本，保留完整输出。 |
| `logDir` | `$HOME/.dsh/omp-logs` | 日志目录，创建时尽量设为 `700`。 |
| `sessionDir` | `$HOME/.dsh/omp-sessions` | OMP 会话目录，传 `--session-dir`，权限保持 `700`。 |
| `graceMs` | `5000` | 取消时 SIGTERM 到 SIGKILL 的宽限期，正有限数。 |
| `maxOutputBytes` | `262144` | 内存中每路输出保留的尾部上限，正有限数。 |
| `maxLineBytes` | `33554432`（32 MiB） | stdout 单行超过此长度时丢弃并记警告，正有限数。 |

没有 `approve` 配置，没有历史回填工具，也没有任何宿主机访问绕过开关。

## 工具参数和返回值

`omp` 工具的参数：

| 参数 | 必填 | 含义 |
| --- | --- | --- |
| `prompt` | 是 | 给 OMP 的完整任务。OMP 看不到当前 DSH 对话，除非通过 `session` 续跑上一次子会话。 |
| `cwd` | 否 | 绝对路径，目录必须存在。不传就用父会话的 cwd。续跑必须使用原目录；要换目录请新建委派。OMP 没有 OS 沙箱，所以 `cwd` 不是写入边界。 |
| `label` | 否 | 子会话短标签。不传就用 `prompt` 第一行非空文本；加前缀后最多 60 个字符。 |
| `session` | 否 | 之前由本插件返回的子会话 id。传了就把新任务追加为同一个子会话的下一轮，并让 OMP 续跑自己的会话。 |

工具返回对象：

| 字段 | 含义 |
| --- | --- |
| `output` | OMP 最后的助手文本；没有文本时为空字符串。 |
| `childSessionId` | DSH 子会话 id；没投影或投影失败时为空字符串。 |
| `session` | 和 `childSessionId` 相同，传回去即可续跑。 |
| `logPath` | 写出的日志路径；写失败时为空字符串。 |
| `stopReason` | `completed`、`error` 或 `aborted`。 |
| `diagnostic` | 出错时存在：退出码/启动错误、OMP 自报错误和 stderr 尾部，总长不超过 4096 字节。 |

工具渲染给模型的文本会带上最终回答、诊断、未完成时的状态、子会话 id 和续跑提示，以及完整输出路径。

## 会话投影和续跑

开启投影时，插件按 DSH 0.4 的顺序建子会话：

1. `sessionData.create(childId, { cwd, parentSession, origin: 'subagent', delegationDepth })`，深度是父会话深度加一；
2. `sessions.prepare(data, { mode: 'create' })`、`await data.flush()`、`sessions.enter`、`sessions.announce`；
3. 启动 OMP 前先追加 `turn/start`、`subagent/descriptor`（v3，`mode: 'one-shot'`，`provider: 'omp'`，label）、用户任务 `user/message`，再往父会话追加 `subagent/catalog`（v0），这样 OMP 还在跑时子会话就能在列表里看到；
4. OMP 每输出一条 JSON 记录，就实时转成 DSH 事件。

| OMP 记录 | DSH 投影 |
| --- | --- |
| `turn_start` | 打开一个 `step/start`（一次 OMP turn 对应一个 DSH step）。 |
| 助手 `message_end` | 写入 `assistant/message`，并从消息的 `stopReason`/`errorMessage` 更新最后状态。`thinking` 变 `reasoning`，`text` 保留，`toolCall` 变 `tool-call` 并额外写一条 `tool/call`。错误消息没有 content 时补一个 `OMP error: <errorMessage>` 文本块。 |
| `tool_execution_end` | 写入 `tool/result`，带工具文本或序列化后的结构化内容，原样保留 `isError`。缺少 `durationMs` 时用 `tool_execution_start` 的时间差补上；没有开始记录保持 0。 |
| `turn_end` | 关闭 `step/end`，并从重复的助手消息里再读一次 `stopReason`/`errorMessage`；还有未结算的工具调用时，先补一条错误结果，保证不留悬空调用。 |
| `agent_end` / `agent_settled` | 只作辅助。OMP 19.8.x 的 `agent_end` 没有 `aborted` 字段，不用它判断完成或取消。 |
| 进程退出或取消 | 最后写一条 `turn/end`，综合退出码、OMP 最后一条消息状态和取消信号，原因可以是 `completed`、`aborted` 或 `error`。 |

最终状态看 `message_end` 和 `turn_end` 里的 `message`，不看 `agent_end`。OMP 进程退出码是 0、但最后消息是 `stopReason: "error"` 时，工具仍返回 `error`，错误文案写入 `turn/end` 的 error 和 `diagnostic`，不会记成 completed；最后消息是 `aborted`、即使没有 `agent_end`，也仍返回 `aborted`。一次失败后 OMP 通过 `auto_retry_start` 重试并最终成功时，最终状态是 completed，之前的错误尝试仍可投影；最后一次仍是 error 则最终为 error。错误文案不会当成正常 `output`，只在空内容时补进子会话的 `OMP error: ...` 文本块。

用量映射：OMP 的 `input` → `inputTokens`，`output` → `outputTokens`，`cacheRead` → `cacheReadTokens`，`cacheWrite` → `cacheWriteTokens`；`reasoningTokens` 和旧字段 `reasoning` 都映射到 DSH 的 `reasoningTokens`，两个都有时用 `reasoningTokens`。空输出、不是 NDJSON 的输出、包装脚本不支持 `--mode` 时，只降级成纯文本投影，不会重跑任务。超过 `maxLineBytes`（默认 32 MiB）的单行会丢弃并记警告；诊断尾部最多 4096 字节；收集的输出尾部受 `maxOutputBytes` 限制。

续跑时传工具返回的 `session`。插件在同一个 DSH 子会话里追加新的 `turn/start` 和 `user/message`，不会再写 descriptor 或 catalog 行；同时把内存里保存的 OMP 会话 id 用 `--resume` 交给包装脚本，让 OMP 记住上一轮。**续跑不能换 cwd**：显式传入不同目录（按 `realpath` 比较）会在建子会话、起进程之前被拒绝；省略 `cwd` 继续用原目录。OMP 遇到不同 `--cwd` 会静默沿用旧目录，所以要换目录请新建委派。

插件还会校验 OMP 的 `session` 事件里的 id 和 cwd（按 `realpath` 比较）是否与预期一致；缺失或不匹配会让本次运行失败并写清期望值和实际值。每次运行（新委派和续跑）前，插件都会在 `sessionDir/.locks/<ompSessionId>.lock` 用原子方式（`wx`，权限 `600`，`.locks` 目录 `700`）加锁。锁里的 PID 仍存在时，在建子会话和起进程之前直接拒绝；PID 已不存在（`ESRCH`）或锁内容不可读/非法时，同样拒绝并保留锁文件。插件不会自动删除陈旧锁，因为并发回收可能让一个进程删掉另一个进程刚建的新锁，导致同一个 OMP 会话被双写。请先确认没有 OMP 正在使用该会话，再手工删除报错里指出的锁文件并重试。锁只在进程组退出后的 `finally` 里释放。续跑前还要求 `sessionDir` 下恰好有一个 `*_<ompSessionId>.jsonl`，零个或多个都拒绝并列出文件名。

以下情况也会直接拒绝：session 不存在、属于别的父会话、正在运行，或者插件已经卸载。**续跑只在当前 DSH 宿主进程内有效；重启 DSH 后不能续跑，但已经写入磁盘的子会话历史仍然能看。** 每次调用，包括续跑，都会重新检查父会话权限。

限制：

- 当前 UI 没有单独停止某个子会话的按钮。取消父会话里的工具调用会中止这次运行，并把子会话的 turn 标成 `aborted`；子会话本身是只读历史。
- 子会话会一直保留到插件卸载，这是为了之后还能追加下一轮。
- 取消后的子会话，要等旧进程组完全退出后才允许续跑。

## 日志和清理

- `logMode: "summary"`（默认）：插件自己写精简日志，包含任务首行、最终回答、每个工具一行、用量、停止原因和子会话 id，文件权限 `600`。
- `logMode: "full"`：把 `--log` 交给包装脚本。包装脚本把 stdout 和 stderr 分别 tee 到同一个 `600` 文件，stdout 仍保持纯净，方便 JSON 模式解析。完整日志包含原始事件流，可能很大。
- 日志里会有任务文本、命令、命令输出和 cwd，按敏感数据对待。
- OMP 会话目录（`sessionDir`）权限保持 `700`。会话文件本身由 OMP 写，不保证是 `600`，靠目录权限保护；不要用全局 umask 改文件权限。

`scripts/cleanup.mjs` 处理 `$HOME/.dsh` 下的默认目录：

```bash
# 列出将要清理的 omp-logs 旧日志（不删除）
node scripts/cleanup.mjs --days 14 --dry-run

# 删除超过 14 天的 omp-logs
node scripts/cleanup.mjs --days 14

# 另外列出 omp-sessions 下旧的 <时间戳>_<uuid>.jsonl（只列不删）
node scripts/cleanup.mjs --days 14 --sessions
```

`--sessions` 故意只列不删，且只匹配顶层 `*.jsonl` 会话文件，忽略 `.locks` 子目录；`cleanup.mjs` 也不会删除锁文件。如果中断的运行留下陈旧的 `.locks/<ompSessionId>.lock`，先确认没有 OMP 进程正在使用该会话，再只手工删除那个锁文件后重试。真要手动删会话文件，先停掉 DSH 和所有使用该目录的 OMP 进程。

## 失败、降级、取消和清理

- 参数错误、cwd 不合法、父会话权限不足、子会话归属不对、并发续跑、跨进程锁冲突、续跑缺失或重复的会话文件，都会在创建子会话和启动进程之前失败。
- OMP 非零退出时返回 `stopReason: "error"`，诊断里带退出状态和 stderr 尾部；启动失败也返回 `error`，不会抛未捕获异常。OMP 退出码为 0 但最后消息自报 error 时仍返回 `error`；自报 `aborted`（包括 `--max-time` 触发）即使没有 `agent_end` 也返回 `aborted`。重试后最终成功按 completed 算。`maxTime` 不设默认值，可按需限制重试和长任务耗时。
- POSIX 上取消时，先给整个进程组发 `SIGTERM`，等 `graceMs` 后还有活进程就发 `SIGKILL`。插件会等直接子进程关闭且进程组里没有活进程，才把 session 的 running 状态放开，避免旧的 sleep 还在跑，下一次续跑已经开始。Windows 退化为 `child.kill`。
- 取消只能保证插件启动的进程组：包装脚本、OMP，以及没有脱离进程组的后代。主动 `setsid` 或 daemon 化的后代不在保证范围内。正常结束时，插件不会杀掉 OMP 留下的无关后台进程。
- 插件每次运行创建一个 `700` 的 scratch，并把子进程的 `TMPDIR` 指过去。包装脚本的临时 agent 目录和临时 `agent.db` 都建在这个 `TMPDIR` 下。只有进程组退出后，插件才删除整个 scratch；即使包装脚本被 SIGKILL，来不及执行自己的 EXIT trap，残留的临时凭据和 OMP 临时文件也会被删掉。
- `sessions`/`sessionData` 缺失，或 `prepare`/`enter`/`announce`/`flush`/append 失败，只记警告；任务结果照常返回，只是没有子会话。

## 安全和隐私

完整说明见 [SECURITY.md](SECURITY.md)。要点：

- 插件本身不发网络请求，也没有遥测。OMP 子进程按用户的 OMP 配置访问模型供应商，以及它所用工具访问的网络服务。
- 隔离模式只复制 `config.yml`/`models.yml`，选中的 API key 由 OMP 写进 `700` scratch 内的临时 `agent.db`，随后整个 scratch 在进程组退出后被删除；凭据不出现在 stdout、stderr、日志或记录里，OAuth 和 refresh token 不导入。`--share-agent` 会使用真实 agent 目录并可能更新其状态，主动放弃这条隔离边界。
- 项目 `.omp` 配置、规则、扩展、prompts 和 skills 不加载（`--untrusted-project`）；`AGENTS.md`/`CLAUDE.md` 默认不读取、不注入，只有对可信仓库显式设置 `projectInstructions: true` 才注入。包装脚本还会清理可能覆盖目录的 profile/session 环境变量，并用 overlay 关闭自动更新和 autolearn。
- 只有 `danger-full-access` 父会话能启动 OMP。这是权限闸门，不是沙箱：OMP 仍然拥有宿主用户的全部文件权限。
- 日志、记录和会话文件可能含敏感任务内容，要妥善保管。

## 开发和测试

```bash
git clone <repo> && cd dsh-omp-subagent
node --check lib/index.js
bash -n bin/omp-dev
node --check scripts/cleanup.mjs
node --test test/
git diff --check

# 确认离线单测不依赖真实 OMP
OMP_BIN=/nonexistent node --test test/

# 手动真实检查（会调用模型；在 NODE_TEST_CONTEXT 下自动跳过）
node test/real-omp.mjs
node test/real-plugin.mjs
```

- `test/tool.test.js` 在假 DSH ctx 上挂载插件，用 `test/fake-omp-dev.mjs` 起真实子进程，覆盖注册契约、权限闸门、投影、降级、取消、进程组清理、scratch 清理、日志、续跑、父会话归属、OMP session 事件 id/cwd 校验、活/陈旧 PID 均 fail closed 的跨进程锁、重复会话文件拒绝、3 MiB 大行与 32 MiB 行上限、工具时长，以及按 `message_end`/`turn_end` 判断的错误/取消/重试状态。
- `test/omp-dev.test.js` 用假 OMP 检查包装脚本的参数顺序、会话目录、隔离、API key 过滤、`--share-agent`、`--untrusted-project`、默认关闭与显式 opt-in 的 `AGENTS.md`/`CLAUDE.md` 注入、overlay、环境变量清理、`--max-time`、日志、记录和参数校验。
- `test/cleanup.test.js` 检查 `omp-logs` 删除和 `omp-sessions` 只列不删，并确认忽略 `.locks` 目录。
- `test/real-omp.mjs` 手动跑三轮：写文件并执行命令；`--resume` 回答首轮记住的随机串；启动 `sleep` 后取消并再次 `--resume`。
- `test/real-plugin.mjs` 手动挂真实插件：观察到 bash 工具调用后中止父调用，确认 `stopReason: "aborted"`，扫描进程表确认随机串和会话 id 没残留，再用同一个子会话续跑并回答随机串。
- `test/index.js` 让 `node --test test/` 在各 Node 版本都能跑，只导入离线测试。
- `.github/workflows/test.yml` 在 Node 22 和 24 上跑语法检查和单测。

## 反馈问题

到 <https://github.com/A1311981684/dsh-omp-subagent/issues> 提 issue。写清 DSH 版本、Node 版本、`omp --version`、复现步骤和相关日志（先脱敏）。不要贴 API key、token、私有代码或任何凭据。

## 许可

[MIT](LICENSE) © 2026 Asta Zhao。

本项目从 `dsh-pi-subagent` v0.3.0 派生（MIT，同作者）。

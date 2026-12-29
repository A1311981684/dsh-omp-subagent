# dshopen 上架申请

状态：已提交，等待维护者审核。issue：https://github.com/polang233/dsh-plugin-index/issues/1413

## 标题

`[plugin-add] dsh-omp-subagent — OMP 子智能体（可查看、可续接）`

## 正文

### 插件地址 / Plugin link

- npm：`dsh-omp-subagent` — https://www.npmjs.com/package/dsh-omp-subagent
- 仓库：https://github.com/A1311981684/dsh-omp-subagent
- 首发版本：v0.1.0（GitHub Release：https://github.com/A1311981684/dsh-omp-subagent/releases/tag/v0.1.0）

### 简短说明 / Summary

**中文：** 把本机 OMP（oh-my-pi，命令 `omp`）接成 DSH 的可查看、可续接子智能体。插件注册 `omp` 工具；每次派活起一个 `omp` 子进程，把 OMP 的 JSON 事件流实时投影成 DSH 里可点开的只读子会话：任务原文、回复、思考、工具调用与结果、token 用量、真实耗时和结束状态都在里面。把上次返回的 session id 传回去，就能在同一个 OMP 会话里继续干。另带精简/完整日志、派活记录和清理脚本。默认不加载项目 `.omp` 配置，也不注入项目 `AGENTS.md`/`CLAUDE.md`；需要项目说明时必须显式开启 `projectInstructions`。

**English:** Run the local OMP (oh-my-pi, `omp`) as an inspectable, continuable DSH subagent. The plugin registers an `omp` tool, starts one `omp` process per delegation, and projects OMP's JSON event stream into a real read-only DSH child session: task, replies, reasoning, tool calls and their results, token usage, duration and end state. Pass the returned session id back to continue the same OMP session. Summary/full logs, a delegation record and a cleanup script are included. Project `.omp` configuration is not loaded, and project `AGENTS.md`/`CLAUDE.md` are not injected unless `projectInstructions` is explicitly enabled.

和已有插件的区别：

- `dsh-pi-subagent`、`dsh-codex-subagent` 是同一套子会话做法的另外两个后端（`pi`、`codex`）；本插件是 `omp`，三个工具名和子会话标签前缀（`pi · `、`codex · `、`omp · `）都不同，可以并存。
- 索引里的 `dsh-omp-search`（作者 jiwangyihao）借 OMP 的搜索实现提供 `search_fallback` 工具，不是子智能体；本插件不提供搜索工具，只把 OMP 作为编码子代理。
- 没有官方的 OMP 子智能体插件，不存在与官方插件二选一的问题。

### 插件实际效果 / Plugin screenshots

截图用独立 `DSH_HOME` 的临时演示 profile 和 `/tmp` 演示项目实拍；侧栏、本地源码路径和其他 profile 数据都裁掉了。

1. 装好后 DSH 插件页里的 OMP 子智能体（`omp` 工具，运行中）：
   ![plugin page](https://raw.githubusercontent.com/A1311981684/dsh-omp-subagent/main/docs/screenshots/01-plugin-installed.png)

2. 一次 OMP 委派的只读子会话轨迹视图：任务原文、OMP 的思考、文件读取/编辑、命令执行和结果、最终回答：
   ![child session trace](https://raw.githubusercontent.com/A1311981684/dsh-omp-subagent/main/docs/screenshots/02-child-session.png)

3. 同一个子会话续跑第二轮：把首轮返回的 session id 传回去，第二轮回答 `CONTINUE_OK`：
   ![continued child session](https://raw.githubusercontent.com/A1311981684/dsh-omp-subagent/main/docs/screenshots/03-child-session-continued.png)

Logo：https://raw.githubusercontent.com/A1311981684/dsh-omp-subagent/main/icon.svg

### 补充信息 / Additional details

- 许可证：MIT。仓库有 LICENSE，`package.json` 有 `license`、`repository`、`homepage`、`bugs`。
- npm：`dsh-omp-subagent@0.1.0`。`package.json` 声明了 `dsh.bundle.patch`（`./cordis.patch.yml`），补丁和 `bin/omp-dev` 都在发布包里；零运行时依赖，没有 install 脚本。
- 兼容范围：`engines.dsh` = `>=0.4.0-rc.1 <0.5.0-0`；`engines.node` = `^22.19.0 || >=24.0.0`。
- 实测：DSH `0.4.0-rc.1`、Node `24.24.0`、Linux（Ubuntu）、OMP `19.8.15`（`omp --version` 输出 `omp/19.8.15`）。OMP 上游：https://github.com/can1357/oh-my-pi 。需要本机先装好 `omp`。
- 测试：95 个离线单测全过（不启动真实 OMP、不调用外部模型）；另有真实 OMP 的 wrapper 四轮检查（建会话、续跑、取消、取消后续跑）和插件级取消续跑检查。真实脚本是手动入口，不进 CI。Actions：https://github.com/A1311981684/dsh-omp-subagent/actions
- 分类建议：`development`（和 codex 子智能体一致）；维护者觉得 `tools` 也行。

#### 权限、凭据和外部服务

- 插件本身不发网络请求，不注册 `webServer` 路由，不暴露本机接口。
- 只按配置的命令名启动 `omp`，参数固定拼接，不经过 shell；模型只能传 `prompt`、`cwd`、`label`、`session` 四个参数。
- **OMP 没有操作系统沙箱。** 子进程以宿主机用户身份运行，能读写这个用户能访问的文件、执行命令。所以父会话不是 `danger-full-access` 时一律拒绝，不提供绕过开关；在创建子会话、启动进程之前就返回说明。默认的 `workspace-write` 会话会看到拒绝原因，提示切到完全访问。每次启动（包括续跑）都重新检查当前父会话模式；父会话后来收紧就拒绝。
- 续跑必须保持原工作目录；插件会比较 `realpath` 并校验 OMP `session` 事件里的 id 和 cwd。跨父会话续跑、同一会话并发续跑、同一 OMP session id 跨进程并发都由父会话归属和 `sessionDir/.locks/<id>.lock` 拒绝。锁遇到活 PID 或陈旧 PID 都 fail closed，不自动删除陈旧锁；确认没有 OMP 进程后再手工删除锁文件重试，避免并发回收竞态导致同会话双写。
- 凭据：默认隔离模式每次运行用临时 OMP agent 目录，只把 `omp auth export` 里 `api_key` 类型的凭据交给子进程；OAuth 和带 `refresh` 的条目不导入，避免刷新时把本机登录踢掉。选中的 API key 会保存在 OMP 自己的临时 `agent.db` 里，位于 `700` 的 scratch 目录；插件在进程组退出后删除整个 scratch，SIGKILL 兜底也覆盖。凭据不会打印到 stdout、stderr、日志或记录文件。只有 OAuth 登录（没有 API key）时，默认隔离模式无法认证，需要 provider 的 API key 环境变量，或显式打开 `isolate: false`（包装脚本 `--share-agent`），此时使用真实 `~/.omp`，行为等同终端 `omp`。
- 网络：插件自身不联网；OMP 子进程按用户自己的 OMP 配置访问模型供应商。默认不加载扩展、技能、规则、LSP、MCP 和项目 `.omp` 配置；`--no-tools --tools <白名单>` 只加载列出的内置工具（不含网页搜索、MCP、记忆）。OMP 的 `--offline` 只是把辅助服务限制到模型供应商，不是网络防火墙，所以这里不写“完全不出网”。
- 项目上下文：OMP 始终以 `--untrusted-project` 运行；项目 `.omp`、项目 rules、extensions、prompts、skills 都不加载。`AGENTS.md` 和 `CLAUDE.md` **默认不读取、不注入**；只有显式配置 `projectInstructions: true`（包装脚本 `--project-instructions`）时，才读取当前目录的这两个文件（不递归）并放在固定规矩之后、任务之前。开启后仓库内容会进入 `yolo` OMP 的 prompt，只应对可信仓库启用。
- 日志：默认只写精简摘要，`logMode: "full"` 才保存完整输出；日志目录 0700、日志文件 0600；会话目录 0700（会话文件本身可能受 umask 影响不是 0600，靠目录保护）；日志含任务文本和命令输出，按敏感数据处理；`scripts/cleanup.mjs` 默认保留 14 天。派活记录写 `$HOME/.dsh/omp-delegations.log`。
- 信任边界：`command`、`args`、`model`、`thinking`、`logDir`、`sessionDir`、`projectInstructions`、`maxTime`、`maxLineBytes` 是 profile 管理员配置，模型不能改。插件用临时 overlay 关闭 OMP 的 auto-update 和 autolearn，并清掉 `OMP_PROFILE`、`PI_CODING_AGENT_SESSION_DIR`、`PI_CONFIG_DIR`。
- 限制：子会话是只读记录，没有单独的停止按钮，取消父会话里的派活会终止 OMP 进程组（只保证插件启动的进程组，主动 `setsid`/daemon 化的后代不在范围内）；插件不设默认超时，可配置 `maxTime` 或用 OMP 自己的超时；DSH 重启后旧 session 不能再续，会返回明确报错，不会悄悄新开一轮。

希望简介里写明：需要本机安装 `omp`（oh-my-pi）；OMP 不受 DSH 审批和沙箱约束，只在 `danger-full-access` 会话里放行。

## 提交前检查

- [x] npm 包 `dsh-omp-subagent@0.1.0` 已发布，tarball 200。
- [x] GitHub 仓库公开，main 已推送，LICENSE、README、SECURITY、CHANGELOG、截图齐全。
- [x] GitHub Release `v0.1.0` 已创建。
- [x] 三张 GitHub raw 截图返回 200 且 `content-type: image/png`。
- [x] npm 最新版本、`engines.dsh`、`repository`、`cordis.patch.yml` 一致。
- [x] issue 用能证明仓库归属的 GitHub 账号提交。
- [x] 提交后在 MARKET_SUBMISSION 记录链接；未收录前不写“已上架”。

## 脱敏记录

- 截图来自独立 `DSH_HOME=/tmp/...` 的临时演示 profile，不是当前个人 profile。
- 演示项目在 `/tmp/omp-demo-project`，内容为通用加减法小项目。
- 01 图裁掉了左侧会话栏和右侧“版本信息/代码来源”区域，避免出现本机源码路径。
- 02、03 图裁掉了左侧会话栏；轨迹里只有 `/tmp/omp-demo-project` 和通用代码。
- 截图、README、SECURITY、CHANGELOG、issue 正文均不含真实姓名、邮箱、内网地址、宿主机名、客户/项目名或凭据。
- 截图元数据：保存前用 ImageMagick 重新编码/裁剪；提交前再用 `exiftool` 或 `identify` 抽查。

## 提交后记录

- issue：https://github.com/polang233/dsh-plugin-index/issues/1413（OPEN，2026-12-29 提交）
- 审核状态：等待维护者审核；尚未出现在 dshopen.org 索引，不写“已上架”
- dshopen 页面：

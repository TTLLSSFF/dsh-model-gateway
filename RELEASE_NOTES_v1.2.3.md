# dsh-model-gateway v1.2.3 更新公告

**版本：** v1.2.3
**适配宿主：** DeepSeek Harness `0.2.2-rc.5`（桌面端，Node 24.21.0）

## 适配

- **`engines.dsh` / peer 范围新增 `^0.2.2-rc.5`**：`0.2.2-rc.5` 是带 prerelease 的版本，严格 semver 下旧的 `^0.2.0-rc.1` 不覆盖它；虽然 DSH 自己的兼容闸门用 `includePrerelease` 判定、实际能装，但声明里写明目标版本才不会让 pnpm 的 peer 检查与后续版本门槛含糊。
- **tool 结果消息跟随宿主的 role 模型**：0.2.2 的 `createToolResultMessage` 返回 `role: 'tool'`、content 是原始结果块；0.2.0 及更早挂在 user role 的 `tool-result` 块上。网关本来就只调用这个构造函数，运行时形状自动跟随宿主；回归测试不再把 `user` 写死，改成接受两代形状但校验 `toolCallId` 与文本。
- **`supportsVolatile` 探针的测试改为对照当前 schemastery**：0.2.2 带的是 schemastery 3.19，`.volatile()` 存在，探针因此为 true（0.1.5 的 3.18 为 false）。0.2.2 的 settings 服务仍是 entry-id 模型（没有 `register`/`installSection`），首选探针与兜底探针指向同一命名空间，行为不变。
- `compatibility.json` 的 `dshPluginApi.version` 同步到 `0.2.2-rc.5`（惰性元数据）。

## 开发

- 新增 `npm run link-host`：把当前安装的 DSH 的 `@deepseek-ai/*` 以 junction/符号链接接进 `node_modules`，让测试跑在真实宿主上；升级 DSH 后重跑一次即可跟着新版走。

## 验证

- 在本机 `0.2.2-rc.5` 桌面 profile 上安装并热加载：`include:dsh-model-gateway` 条目 active、Config schema 正常投影，设置页 `settings.section` 的 `model-relay` 占位 active。
- `GET /v1/models` 返回 200 与全部已注册 provider 的模型；`POST /v1/chat/completions` 经 `workbuddy_hy4flash-free` 返回 200 与标准 `chat.completion`。
- 测试：307 通过 / 3 失败，3 个均为既有的 Windows 基线（`/proc/net/route`、POSIX 0600 两条），与本次改动无关。

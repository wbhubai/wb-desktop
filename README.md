# wb-desktop · WorkBuddy 账号助手

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Release](https://img.shields.io/github/v/release/wbhubai/wb-desktop)](https://github.com/wbhubai/wb-desktop/releases/latest)
[![Downloads](https://img.shields.io/github/downloads/wbhubai/wb-desktop/total)](https://github.com/wbhubai/wb-desktop/releases)
[![Platform](https://img.shields.io/badge/platform-Windows%20x64-lightgrey)](https://github.com/wbhubai/wb-desktop/releases)
[![Electron](https://img.shields.io/badge/Electron-37-47848F?logo=electron&logoColor=white)](https://www.electronjs.org/)

A local account manager & AI model gateway for WorkBuddy / CodeBuddy, shipped as a single portable Windows executable.

一个免安装的单文件 Windows 工具：

| | |
|---|---|
| 🔑 **多账号管理** | WorkBuddy / CodeBuddy 双档位账号扫码登录、一键切换官方客户端登录态、Token 每 6 小时自动保活 |
| ✅ **自动化** | 每日自动签到（可设时间窗错峰）、猫猫旅行自动派猫/领取、成长任务——不用再每天手动打卡 |
| 🌉 **积分 → AI 网关** | 把账号积分变成 **OpenAI / Anthropic 兼容的本地 API**，ZCode、Claude Code 等工具填两个环境变量即可直接调用，积分计量与官方 App 完全一致；可选 **Kilo 免费池**备胎车道（零凭据零积分，一键拉取公共免费模型） |
| 📦 **单文件常驻** | 免安装、双击即用；关闭窗口缩到托盘，签到 / 保活 / 网关在后台持续运行 |

![主界面：账号库与自动签到](docs/screenshots/main.png)

> ⚠️ **本项目仅限个人自用账号，禁止批量小号分发额度、付费 API 共享池、二次打包或收费售卖。** 详见[使用声明（必读）](#使用声明必读)。
>
> 🟢 **单文件绿色版**：免安装、零依赖、不写注册表；数据全部集中在 `~/.wb-hub/`，卸载 = 删 exe + 删数据目录，零残留。

## ⚡ 30 秒上手

1. 从 [Releases](https://github.com/wbhubai/wb-desktop/releases/latest) 下载 `wb-desktop-0_3_2-portable.exe`（版本号随 Release 递增），双击运行
2. 「账号助手」页选择档位，扫码登录你的账号
3. （可选）把账号积分接入本机 AI 客户端——在「网关代理」页复制虚拟 Key，然后：

```bash
# Claude Code（命令行执行后再启动）
set ANTHROPIC_BASE_URL=http://127.0.0.1:3081/v1
set ANTHROPIC_API_KEY=<你的虚拟 Key>

# ZCode 等 OpenAI 兼容客户端，填：
# baseURL = http://127.0.0.1:3081/v1    apiKey = <你的虚拟 Key>
```

在 ZCode 中添加自定义供应商，填入 Base URL 与虚拟 Key 即可使用：

![在 ZCode 中配置 workbuddy 网关](docs/screenshots/zcode.png)

关闭窗口 = 缩到托盘继续运行；托盘右键「退出」才是真正退出。

![网关代理：Kilo 免费池首选、实测备注与模型清单](docs/screenshots/gateway.png)

## ✨ 功能一览

**账号助手**

- 双档位（国内 cn / 国际 ai）OAuth 扫码登录，多账号共存
- 一键切换账号：备份官方认证文件 → 原子写 + 写后校验 → 自动重启 WorkBuddy 客户端
- Token 每 6 小时自动保活刷新；积分余额 / 到期查询（7 天内到期高亮）

**自动化**

- 自动签到：勾选即生效，可设时间窗让多账号错峰；连续失败自动快速重试
- 猫猫旅行：自动派猫 / 自动领取（每 30 / 15 分钟）；国际版自动跳过
- 成长任务：活跃上报 / 连登档位兑换 / 抽奖，一键完成

**模型网关**（供本机及局域网 AI 客户端调用）

- OpenAI 格式 `POST /v1/chat/completions`（流式透传，支持 tools）
- Anthropic 格式 `POST /v1/messages`（协议转换，支持流式 / tools / thinking blocks）
- 模型清单 `GET /v1/models`：官方目录零成本拉取，可手动增删、探测刷新，**按倍率 / 上下文一键排序**（点「能力」「上下文/输出」表头正序 / 倒序）
- 可选第二上游 **Zai Coding**（智谱 GLM 包月）：配置 API Key 后，`zai/` 前缀模型（如 `zai/glm-5.3-flash`）由智谱套餐计费，不计 WorkBuddy 积分；套餐点数窗口（5 小时 / 每周）可在「查额度」实时查看
- 可选第三上游 **Kilo 免费池**（零凭据）：一键拉取 Kilo AI 公共网关的 `isFree` 免费模型，无 Key、无账号、不计积分；**「首选」自动推导**（排除自动路由抽奖后按上下文取最大，随每次拉取更新）+ 每日后台同步 + 单模型实测备注；⚠️ 上游声明 **prompt 可能被记录用于改进服务**，免费池仅建议非敏感内容，额度按出口 IP 计且上游可能随时限流/调整池子（模型组成随之漂移）
- 思考模式开关；上游 11128 通道拦截自动重发（推理前重试，不重复扣费）
- 虚拟 Key 鉴权，可随时重置；用量台账按模型 / 账号汇总，跨重启保留
- 可选内网监听（默认 9527）：仅开放 `/v1/*` 数据面，供局域网内其他设备接入

**桌面体验**

- 托盘常驻：关闭窗口不退出，后台签到 / 旅行 / 保活与网关持续运行
- 渲染进程被安全软件 / 加速工具误杀时自动恢复，不再白屏
- 无头模式：`WB_NO_OPEN=1` 启动不弹窗（自启 / 服务器场景）

## 📖 使用声明（必读）

**开发初衷只有一个：方便个人管理自己的 WorkBuddy / CodeBuddy 账号。** 本项目免费开源、按「原样」提供，包含对上游接口的自动化调用与部分逆向实现，这些机制可能随上游升级失效、也可能触碰平台风控——使用即表示理解并接受相应账号风险。完整声明（含反滥用立场与细则）见下方折叠：

<details>
<summary><b>📜 使用声明全文（点开展开）</b></summary>

本项目（wb-desktop）的开发初衷只有一个：**方便个人管理自己的 WorkBuddy / CodeBuddy 账号**——登录态管理、自动签到、猫猫旅行、成长任务，以及把自己的账号积分包装成本地模型网关供自己的 AI 工具使用。它是免费、开源、按「原样」提供的个人自用工具。

特别提示：本项目包含对上游接口的自动化调用与部分逆向实现（签到协议、成长任务事件上报、通道签名改写等）。这些机制可能随上游升级而失效，也可能触碰平台风控——**使用即表示理解并接受相应的账号风险**。

若发现以下滥用行为，我们表达最强烈的反对：

- 批量注册小号 / 收购账号，对外提供付费 API、共享池、代充等业务；
- 二次加壳、捆绑卡密（授权码）售卖，或以「公益服」「低价中转」等名义变相收费分发。

声明如下：

1. **一切商用 / 售卖行为与本项目及作者无关。** 本项目不授权、不支持、不参与任何面向公众的 API 售卖、账号池出租、卡密收费分发；行为人由此产生的一切后果自行承担。
2. **自动化操作与转售接口配额违反目标平台服务条款。** 批量注册账号、共享分发额度均违反 WorkBuddy / CodeBuddy 服务条款；由此导致的账号封禁、条款违约或法律风险由使用者自行承担，作者不对使用结果负责。
3. **请勿购买任何「收费版」「卡密版」「公益中转版」。** 本项目永远免费开源；任何加壳、加密、捆绑收费的「版本」都是他人篡改的产物，且 `~/.wb-hub/accounts.json` 保存的是明文 token，无法审计的分发存在窃取凭证的风险。
4. **关于开源协议的诚实说明。** 本项目基于 MIT 协议开源——MIT 赋予的是代码层面的自由，**不赋予**以本项目名义宣传、售卖、捆绑分发，或要求作者提供支持与背书的权利。
5. **第三方免费渠道的数据边界。** 可选的 Kilo 免费池由 Kilo AI 公共网关提供，上游声明 prompt 可能被记录用于改进服务——请勿经该车道发送密码、密钥、个人身份信息等敏感内容；免费额度可能随时限流、收费或下线。
6. **作者保留止损的权利。** 若滥用行为持续或上游环境变化，作者可能随时停止维护、删除仓库，且不另行通知。

</details>

## 🚀 快速开始

### 方式一：下载便携版（推荐）

从 [Releases](https://github.com/wbhubai/wb-desktop/releases/latest) 下载 `wb-desktop-portable.exe`，双击即运行；可复制到任何 Windows x64 机器独立使用。

### 方式二：从源码构建

```bash
git clone https://github.com/wbhubai/wb-desktop.git
cd wb-desktop
pnpm install      # 首次
pnpm run dist     # 产出 release/wb-desktop-portable.exe
```

环境要求：Node.js ≥ 20、pnpm ≥ 10（`corepack enable`）；打包目标为 Windows x64。

## 🛠 开发

```bash
pnpm install
pnpm start        # 构建 + 打开 Electron 窗口
pnpm run serve    # 无头服务模式（不开打包、不弹窗）
pnpm run serve:watch
pnpm test         # vitest（核心协议与业务逻辑单测）
pnpm run icon     # 重新生成应用图标 build/icon.ico
```

环境变量：`WB_PORT`（默认 3081）、`WB_NO_OPEN=1`（不弹窗）、`WB_LAN_PORT`（内网监听端口，默认 9527，设为 0 关闭）。

架构一览：

```
src/
├── main.ts      # 无头/开发入口（tsx 直接运行）
├── server.ts    # HTTP 服务：控制面（UI + 管理 API，仅 127.0.0.1）+ 内网网关监听
├── gateway.ts   # 模型网关：OpenAI/Anthropic 双协议、流式、用量台账
├── app.ts       # 业务层：账号/签到/旅行/保活等
├── store.ts     # ~/.wb-hub 数据目录读写
├── ui.html      # 控制台单页 UI（构建时内联）
└── core/        # WorkBuddy/CodeBuddy 协议与业务核心（零外部依赖，含单测）
```

## 📁 数据目录

`~/.wb-hub/`（accounts、configs、logs、auth-backups）。

> ⚠️ 账号 token 以明文保存在 `~/.wb-hub/accounts.json`，请勿纳入同步 / 备份到不受信任的位置，切勿提交 git。

## 🔒 安全与网络

- 控制面（UI + 管理 API）仅绑定 `127.0.0.1`，**无鉴权**——只在本机可信环境使用，不要将 3081 端口转发 / 暴露
- 局域网数据面默认 `:9527`，仅开放 `/v1/*` 推理端点且强制虚拟 Key 鉴权；`WB_LAN_PORT=0` 可关闭
- 运行日志与调用台账只记录模型 / 账号名 / token 数 / 积分，不含任何 token 或 Key 明文
- 网关虚拟 Key 泄露后可在「网关代理」页一键重置

## 🤝 贡献

欢迎 Issue 与 PR，见 [CONTRIBUTING.md](CONTRIBUTING.md)。安全漏洞请勿公开发布，见 [SECURITY.md](SECURITY.md)。

## 📄 License

[MIT](LICENSE)

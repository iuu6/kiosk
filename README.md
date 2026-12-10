# 展台管理面板

面向展厅 / 展台的 Electron 应用：

- 公共展台窗口加载服务器页面；未配置时显示本地时钟待机页；
- 右下角隐藏手势 + PIN 打开本地打包的管理面板；
- 危险能力（重启 / 关机 / 改本机网络）只存在于管理窗口的 preload；
- 默认按**正式系统**运行：系统动作真实执行；本地开发可用 `--safe-mode` 模拟；
- 支持每个安装包自定义图标、界面 Logo、品牌名与配置目录；
- 已实现 Linux / Windows / macOS 的构建配置，Linux 网络使用 `nmcli`，Windows 使用 `netsh`。

> **默认维护 PIN：`246810`。首次进入后请立即到「安全」页修改。**

---

## 快速开始

前置：Node ≥ 18 或 Bun（推荐），以及 Electron。

```bash
bun install           # 会自动执行 Electron 的二进制下载
bun run start         # 窗口模式 + 安全模式（本地开发推荐）
bun run start:kiosk   # 全屏 kiosk + 安全模式
bun run start:prod    # 全屏 kiosk + 标准模式（真实执行）
```

Windows 下同样使用 `bun install` / `bun run start`。

### NixOS

npm 版 Electron 二进制依赖 FHS 库，通常无法在 NixOS 直接运行。已验证的方式：

```bash
# 跳过 npm 版 Electron 二进制下载（它在 NixOS 上无法运行）
ELECTRON_SKIP_BINARY_DOWNLOAD=1 bun install

bun run start:nix           # 窗口 + 安全模式
bun run start:nix:kiosk     # 全屏 kiosk + 安全模式
bun run start:nix:prod      # 全屏 kiosk + 标准模式
```

在 GNOME/KDE 的 Wayland 会话里，窗口管理器仍可能响应拖拽/缩放手势；代码会在 1 秒内强制恢复全屏。要彻底杜绝，生产环境建议使用 `cage` 单应用会话（没有窗口管理器，窗口本身无法被拖动或缩放）。

### 进入维护面板

1. 公共页右下角 **3 秒内连续点击 5 次**；
2. 输入 PIN（默认 `246810`）；
3. 在面板中切换服务器地址、修改网络、重启/关机、查看审计日志；
4. 「返回展台」关闭面板；5 分钟无操作也会自动关闭。

正常退出只走管理面板「退出应用」（PIN 会话 + 3 秒确认）。紧急退出快捷键默认关闭；确需调试时设置 `KIOSK_ALLOW_EMERGENCY_EXIT=1`。

---

## 标准模式与安全模式

正式安装包默认是**标准模式**，系统动作真实执行：

| 平台 | 网络读取 | 修改网络 | 重启 / 关机 |
| --- | --- | --- | --- |
| Linux | `ip route`、`nmcli`、`/etc/resolv.conf` | `nmcli connection modify/up` | `systemctl reboot` / `systemctl poweroff` |
| Windows | `route print`、`powershell Get-NetIPAddress`、`netsh interface ipv4 show config` | `netsh interface ipv4 set address/dnsservers` | `shutdown /r /t 5` / `shutdown /s /t 5` |

本地开发或演练时使用安全模式（只模拟，不修改系统）：

```bash
bun run start --safe-mode
# 或
KIOSK_SAFE_MODE=1 bun run start
```

也可以在 `kiosk.json` 中显式关闭：

```json
{
  "system": { "allowSystemActions": false }
}
```

所有系统命令均通过 `execFile` 参数数组执行，**不经过 shell**，参数来自严格校验后的配置。

### Linux 权限最小化示例

```sudoers
# /etc/sudoers.d/kiosk-admin
kiosk ALL=(root) NOPASSWD: /usr/bin/systemctl reboot, /usr/bin/systemctl poweroff
kiosk ALL=(root) NOPASSWD: /usr/bin/nmcli connection modify *, /usr/bin/nmcli connection up *
```

更推荐用 polkit 规则限定到具体连接名与属性。实际部署时按发行版调整路径。

### Windows 权限

- `shutdown` 普通用户通常可用；
- 修改 `netsh` 网络配置和 HKLM 边缘手势策略需要管理员权限；
- 部署脚本现在让**主程序以标准用户运行**，另建高权限计划任务 `KioskAdminPrivileged`：
  主程序把请求写到 `<数据目录>\privileged\request.json`，助手执行 netsh/注册表后写回
  `response.json`。这样远程页面始终跑在非提权上下文里。助手脚本由
  `setup-kiosk.ps1` 复制到 `%ProgramData%\KioskAdmin\privileged-helper.ps1`。

---

## 数据与配置

配置**永远不会写入安装目录**（Program Files / 只读包通常不可写）。默认写入当前用户的可写目录：

| 平台 | 默认配置目录 |
| --- | --- |
| Linux | `~/.config/kiosk-admin/` |
| Windows | `%APPDATA%\kiosk-admin\` |
| macOS | `~/Library/Application Support/kiosk-admin/` |

目录内：

- `kiosk.json`：服务器地址、PIN 哈希、锁定状态、网络最后一次应用记录；
- `audit.log`：JSON Lines 审计日志（自动截断，PIN 从不写入）。

### 自定义配置目录

优先级从高到低：

1. `--data-dir=/path/to/dir` 启动参数；
2. `KIOSK_DATA_DIR` 环境变量；
3. `KIOSK_CONFIG_DIR` 环境变量；
4. 构建配置中的 `dataDir`（写入 `src/main/branding.json`）；
5. Electron `userData` 目录（由安装包的 `configDirName` 决定）；
6. `~/.<configDirName>`；
7. 系统临时目录。

每一级都会做写入探测。**显式指定**的目录（前 4 级）如果不可写，程序会直接启动失败并提示原因，不会静默改用其它目录——避免 D 盘掉线时看起来像配置和 PIN 被重置了。只有全部使用默认目录时才逐级回退；如果最终落到系统临时目录，管理面板会标注「临时目录，重启可能丢失」。当前实际目录显示在管理面板「状态 → 运行环境 → 配置目录」。

> 注意：该目录保存的是 `kiosk.json`、`audit.log`、运行时 `branding.json` / Logo 等应用数据。Electron 自身的 Cookie、localStorage 和 Chromium 磁盘缓存仍位于系统用户数据目录（由 `configDirName` 决定），kiosk 模式下磁盘缓存已限制为 50 MB。

### 迁移旧配置

旧版本使用 `kiosk-admin-demo` 目录和 `demo` 字段。新版会自动：

- 忽略旧 `demo` 字段，并使用 `system.allowSystemActions = true`；
- 如仍想保留旧数据，可把旧目录里的 `kiosk.json` / `audit.log` 复制到新目录。

---

## 打包与自定义品牌

每个安装包都支持独立的产品名、应用图标、界面 Logo、品牌文案和配置目录。

> **安装图标、产品名、appId 属于安装器元数据，必须编译期决定**；界面 Logo、品牌名、公共页文字和配置目录支持运行时覆盖，不需要为每个现场重新打包。

### 默认图标与 Logo

- 安装图标：`build/icon.png`（1024×1024 PNG，可替换为任意 PNG）；
- 图标源文件：`build/icon.svg`；
- 界面默认使用字母标 `K`；未配置 Logo 时不加载图片。

### 构建配置

复制示例并按客户修改：

```bash
cp kiosk.build.example.json kiosk.build.json
```

```json
{
  "productName": "Acme Exhibition Kiosk",
  "appId": "com.acme.exhibition.kiosk",
  "brandName": "Acme 展台",
  "brandLetter": "A",
  "publicLabel": "ACME EXHIBITION",
  "windowTitle": "Acme 成就展",
  "adminTitle": "Acme 展台维护",
  "configDirName": "acme-kiosk",
  "dataDir": "",
  "icon": "build/icon.png",
  "logo": "assets/acme-logo.svg"
}
```

字段说明：

| 字段 | 作用 |
| --- | --- |
| `productName` | 安装包/可执行文件名称 |
| `appId` | 安装包唯一标识（反向域名） |
| `brandName` | 管理面板与锁屏显示的品牌名 |
| `brandLetter` | 未提供 Logo 时显示的字母标 |
| `publicLabel` | 公共待机页左上角的品牌文字 |
| `windowTitle` / `adminTitle` | 主窗口 / 管理窗口标题 |
| `configDirName` | 默认配置目录名，用于隔离不同客户的数据 |
| `dataDir` | 安装包默认数据目录（绝对路径；留空用用户目录） |
| `icon` | 安装图标 PNG（建议 1024×1024） |
| `logo` | 界面 Logo（PNG / SVG / JPG / WebP，内嵌进安装包） |

也可以用环境变量覆盖：

```bash
KIOSK_BRAND_NAME="Acme 展台" \
KIOSK_ICON="assets/acme-icon.png" \
KIOSK_LOGO="assets/acme-logo.svg" \
KIOSK_CONFIG_DIR_NAME="acme-kiosk" \
bun run dist:win
```

### 构建命令

构建机需要 Node ≥ 18（`electron-builder` CLI）；日常运行仍然可以用 Bun。

> NixOS 本地构建 deb 时，electron-builder 下载的 `fpm` 是 FHS 二进制，可能报 `fpm ... ENOENT`。建议在 Ubuntu/Debian 或 GitHub Actions 中构建 deb；AppImage 可在本地正常生成。

```bash
bun run dist:linux    # AppImage + deb（Linux 上执行）
bun run dist:win      # NSIS 安装包（建议 Windows 上执行）
bun run dist:mac      # dmg（macOS 上执行）
bun run pack          # 仅生成未打包目录，便于检查
KIOSK_BUILD_PROFILE=clients/acme.json bun run dist:custom
```

构建脚本 `scripts/build.js` 会：

1. 把 Logo 以 data URL 写入 `src/renderer/branding.js`；
2. 把品牌与默认数据目录写入 `src/main/branding.json`；
3. 用临时 config 调用 `electron-builder`（不修改 `package.json`）；
4. 构建结束后恢复两个品牌文件，避免污染源码。

> `dataDir` 只作为**默认值**。现场仍可用 `--data-dir=` / `KIOSK_DATA_DIR` 覆盖。

### 运行时品牌覆盖（无需重新打包）

把 `branding.json` 或 `logo.svg / logo.png / logo.webp / logo.jpg` 放到**当前配置目录**（管理面板「状态 → 配置目录」可以看到路径），重启应用后生效：

```json
{
  "brandName": "Acme 展台",
  "brandLetter": "A",
  "publicLabel": "ACME",
  "windowTitle": "Acme 成就展",
  "adminTitle": "Acme 展台维护",
  "logo": "logo.svg"
}
```

- 只放 `logo.svg` 等图片、不写 `branding.json` 也可以，程序会自动识别；
- `logo` 也可以写成绝对路径或 data URL；
- 优先级：环境变量 > 数据目录 `branding.json` > 打包时的品牌；
- 可用环境变量：`KIOSK_BRAND_NAME`、`KIOSK_BRAND_LETTER`、`KIOSK_PUBLIC_LABEL`、`KIOSK_WINDOW_TITLE`、`KIOSK_ADMIN_TITLE`、`KIOSK_LOGO`；
- 只影响界面，不会改变安装包图标/可执行文件名称。

---

## 自动构建（GitHub Actions）

`.github/workflows/build.yml` 会在以下时机运行：

- push 到 `main`：跑测试并构建三平台产物（作为 Actions Artifact）；
- push `v*` 标签：额外创建 GitHub Release，附带安装包；
- 手动 `workflow_dispatch`。

发布新版本：

```bash
git tag v0.1.0
git push origin main --tags
```

CI 使用 `bun install --frozen-lockfile`，测试通过后并行构建 Windows / Linux / macOS。

---

## 稳定性与自恢复

运行时会主动兜底，尽量不让展台停在异常状态：

| 场景 | 处理 |
| --- | --- |
| 主进程未捕获异常 / Promise 拒绝 | 记录日志与审计，进程继续运行 |
| 渲染进程崩溃 | 指数退避重载；连续 4 次失败则重建整个窗口 |
| 页面长时间无响应 | 观察 10 秒后强制重启渲染进程 |
| 服务器页面加载超时 | 25 秒后停止导航并回到本地待机页，后台继续重连 |
| 远程页 `beforeunload` 阻止刷新 | 主进程忽略该拦截，保证可恢复 |
| GPU 子进程崩溃 | 自动重新加载页面 |
| 显示器分辨率/数量变化 | 重新铺满 kiosk 窗口 |
| 窗口被最小化/隐藏/失焦 | 每秒恢复置顶与焦点 |
| 主窗口被销毁 | kiosk 下自动重建，不退出应用 |
| 非管理入口的退出请求 | kiosk 下拦截 `before-quit`，只允许管理面板退出 |
| 后台节流 | 关闭 Chromium 后台定时器/渲染节流，长时间运行不掉帧 |

可选环境变量：

```bash
KIOSK_DISABLE_GPU=1              # 老显卡/驱动花屏时强制软件渲染
KIOSK_DEVTOOLS=1                # 允许开发者工具（仅调试）
KIOSK_DAILY_RESTART_HOUR=3      # 每天 03:00 自动重启一次（默认关闭）
KIOSK_DAILY_RESTART_MINUTE=30   # 配合上一项使用
KIOSK_AUDIT_MAX_BYTES=2097152   # 审计日志上限（默认 2 MB）
KIOSK_PRIVILEGED_HELPER_TASK=KioskAdminPrivileged  # 临时覆盖 Windows 提权任务名
```

展台窗口在 kiosk 模式下会启动 `powerSaveBlocker` 阻止显示器休眠，并把 Chromium 磁盘缓存限制在 50 MB；长时间运行建议再配合上面的每日重启。

外部兜底仍然建议配置：Windows 计划任务 `RestartCount`，或 Linux `systemd Restart=always`（见 `deploy/linux/kiosk-admin.service`）。

---

## 功能清单

| 区域 | 实现 |
| --- | --- |
| 隐藏入口 | 右下角 5 连击（preload 注入，远程页无需改造）+ 6 位 PIN |
| PIN 安全 | scrypt 哈希 + 随机盐；连续错误 5 次锁定 10 分钟；锁定状态持久化，重启仍有效；**默认 PIN 未修改前禁止使用其它维护功能** |
| 会话 | 登录后 5 分钟有效，有操作自动续期；超时自动关闭管理窗口 |
| 状态 | 服务器地址、HTTP 可达性/延迟、本机 IP/前缀/网关/DNS、主机名、版本、配置目录、最近操作 |
| 页面 | 测试连接、切换服务器地址（只允许 http/https、禁止内嵌凭据）、恢复时钟页；加载与重载全自动；页面只能停留在配置站点内，被站外跳转时看门狗自动拉回 |
| 输入 | 管理面板内置触屏软键盘（数字 / 字母 / 符号），IP、DNS、服务器地址无需系统键盘 |
| 网络 | DHCP / 静态 IP；私有网段、网关同网段、网络/广播地址等校验；60 秒确认窗口，超时自动回滚 |
| 电源 | 重启、关机；二次确认弹窗 + 5 秒倒计时 |
| 系统 | Windows 屏幕边缘手势启用/禁用（等价于 `Disable_screen_edge_Swipe_for_all_users.reg`，写入 HKLM，重启生效） |
| 品牌 | 安装图标/产品名编译期；界面 Logo、品牌名、公共页文字、配置目录支持运行时覆盖 |
| 安全 | 修改 PIN、查看最近 100 条审计记录（参数自动脱敏） |
| 可用性 | 每 30 秒探测服务器；失联时自动回落到时钟待机页，每 8 秒自动重连，恢复后自动加载 |
| 展台保持 | kiosk 下窗口置顶（screen-saver 层级）、拦截最小化/Alt+F4，失焦后自动抢回前台 |

---

## 安全边界

| 要求 | 实现 |
| --- | --- |
| 远程公共页拿不到危险 API | 公共页 preload 仅暴露 `kiosk.openAdmin` / `kiosk.retry` |
| 管理 API 只在本地管理窗口 | 管理窗口独立 preload；主进程校验 `event.sender.id` + 有效会话 |
| 管理接口不暴露局域网 | 不使用 HTTP 管理端口，全部走 Electron IPC |
| PIN 不明文 | scrypt + 随机盐；审计参数中的 `pin/password/secret/token` 等字段统一脱敏 |
| 命令注入 | 固定命令白名单 + `execFile` 数组参数，禁止 `shell: true`；IP/前缀/网关/URL 全部校验 |
| 改 IP 失联 | 60 秒自动回滚 + 确认机制；无法可靠读取旧配置时直接拒绝修改 |
| 展台退出后乱操作 | 禁用新窗口、webview、页面权限、下载；页面导航限制在配置站点同源；拦截 F5 / Alt+左右 / 管理窗口导航；退出快捷键默认关闭 |
| 默认 PIN | 首次登录强制修改；未修改前主进程拒绝网络、电源、页面、审计等维护类 IPC |
| Windows 提权 | 主程序以标准用户运行，网络/注册表写操作通过按需运行的高权限计划任务 `KioskAdminPrivileged` 完成 |
| 审计 | 记录时间、动作、参数摘要、结果、来源；PIN 不落日志 |

---

## 部署

### Windows 展台机

安装后在目标机器上，以**展台实际登录账户**（UAC 提权）运行：

```powershell
powershell -ExecutionPolicy Bypass -File .\deploy\windows\setup-kiosk.ps1 `
  -ServerUrl "https://exhibition.example.com" `
  -DataDir "D:\KioskData"
```

脚本会：

1. 写 `D:\KioskData\kiosk.json`（不指定 `-DataDir` 时用 `%APPDATA%\kiosk-admin`）；
2. 注册登录自启计划任务 `KioskAdmin`，以**标准用户**运行 `KioskAdmin.exe --kiosk [--safe-mode] [--data-dir=...]`；
3. 安装高权限助手任务 `KioskAdminPrivileged`（按需运行，仅处理网络/注册表写入）；
4. 写 `HKLM\SOFTWARE\Policies\Microsoft\Windows\EdgeUI\AllowEdgeSwipe = 0`。

常用参数：`-SafeMode` 模拟模式；`-DataDir` 自定义配置目录；`-NoAutoStart` 不自启；`-KeepEdgeSwipe` 不改手势；`-HardenHotkeys` 额外禁用 Win 键热键。

安装后也可以直接在管理面板「系统 → 屏幕边缘手势」里启用/禁用，无需再手工双击 `.reg` 文件（需要应用以管理员权限运行，重启或重新登录后生效）。

触屏机型再运行 `deploy/windows/touch-lockdown.ps1` 关闭通知中心、小组件、Windows Ink 等滑出面板；`deploy/windows/harden-kiosk.ps1` 可关闭任务管理器、锁屏、快速用户切换与 Win 热键。

### Linux 展台机

```bash
mkdir -p ~/.config/systemd/user
cp deploy/linux/kiosk-admin.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now kiosk-admin.service
```

按实际路径修改 `WorkingDirectory` / `ExecStart`。生产环境建议搭配 `cage` 单应用会话：

```bash
cage -- electron /path/to/kiosk --kiosk --ozone-platform=x11
```

系统级加固：禁用 VT 切换（`setxkbmap -option srvrkeys:none`）、`systemctl mask ctrl-alt-del.target`、`kernel.sysrq=0`，并关闭其它 getty / SSH 等维护通道。

X11 下建议再关闭系统级屏保/DPMS（应用内 `powerSaveBlocker` 之外的双保险）：

```bash
xset s off -dpms
```

### 退出路径

| 入口 | 处理 |
| --- | --- |
| 关闭按钮 / Alt+F4 | kiosk 下拦截 `close` 事件；Windows 上 `setClosable(false)` |
| Ctrl+W/Q/R、F11/F12、Ctrl+Shift+I/J/C | `before-input-event` 拦截 |
| 菜单 / F11 全屏切换 | 移除窗口菜单 |
| 任务栏 / 最小化 | `setSkipTaskbar(true)`；拦截最小化并自动恢复 |
| 窗口拖拽/缩放 | 禁止缩放/最大化，每秒强制恢复整屏 |
| 主窗口被销毁 | kiosk 下自动重建，不退出应用 |
| 退出应用 | 仅管理面板「退出应用」：PIN 会话 + 3 秒二次确认 |
| Ctrl+Shift+Q | 默认关闭；设置 `KIOSK_ALLOW_EMERGENCY_EXIT=1` 才注册 |

系统级入口（Alt+Tab、Super、Ctrl+Alt+Del、Ctrl+Alt+F*、任务管理器、直接 kill 进程）应用无法完全拦截，需配合上面的 Windows/Linux 系统加固。

---

## 测试

```bash
bun test            # Bun 直接跑 node:test 用例
bun run test:node   # 无 Bun 时用 Node 内置测试运行器
```

覆盖：URL 校验、IPv4/前缀/私有网段/同网段、静态网络配置、PIN 哈希与限流、配置持久化/合并/旧字段迁移、审计脱敏、HTTP 可达性探测。

---

## 目录结构

```
src/
  main/
    main.js              # 窗口、会话、IPC、看门狗、稳定性兜底
    branding.json        # 构建时写入的品牌/默认数据目录
    lib/
      validate.js        # URL / IPv4 / 网络配置校验
      pin.js             # scrypt 哈希 + PinGuard 限流
      config-store.js    # kiosk.json 原子读写、默认值合并、旧配置迁移
      audit.js           # JSONL 审计 + 脱敏 + 截断
      reachability.js    # HEAD 可达性探测
      branding.js        # 构建期/运行时品牌合并与 Logo 内嵌
    system/
      network.js         # Linux nmcli / Windows netsh（或提权助手）
      power.js           # systemctl / shutdown
      edge-swipe.js      # Windows 边缘手势策略
      privileged-helper.js # Windows 高权限计划任务客户端
  preload/
    public.js            # 仅 openAdmin / retry + 隐藏手势
    admin.js             # 管理 API（仅在管理窗口加载）
  renderer/
    branding.js          # 构建时注入的品牌/Logo（默认空）
    public/              # 本地时钟待机页
    error/               # 服务器不可达错误页
    admin/               # PIN 锁屏 + 管理面板
build/
  icon.svg / icon.png    # 默认安装图标
scripts/
  build.js               # 按品牌配置打包
deploy/
  windows/               # 展台部署与系统加固脚本
    privileged-helper.ps1  # 高权限助手（netsh / 注册表）
  linux/                 # systemd / autostart 示例
  branding.example.json  # 运行时品牌覆盖示例
test/                    # 单元测试
.github/workflows/       # 自动测试与三平台构建
```

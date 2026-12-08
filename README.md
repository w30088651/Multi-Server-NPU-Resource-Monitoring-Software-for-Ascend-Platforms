# 算力资源看板

一个运行在 Windows 本机的 Ascend NPU 只读监控与服务器信息管理工具。通过每节点独立工作线程和 SSH 长连接周期执行 `npu-smi info`，集中展示 NPU 占用、计算进程、利用率、温度、功耗、健康状态、显存和 HBM 使用情况。

## 功能

- 每台已启用服务器使用独立工作线程，单节点异常不阻塞其他节点。
- 展示机器和 NPU 占用比例、PID、进程名、NPU Util(%)、Temp(C)、Power(W)、Health、显存及 HBM。
- 支持服务器新增、编辑、删除、启停、搜索、筛选和 Markdown 表格导入。
- 使用本地 JSON 保存非敏感配置，密码通过当前 Windows 用户的 DPAPI 加密。
- 严格核验 SSH 主机密钥，支持单台及批量人工核验；批量模式支持“全选待核验”。
- 系统参数持久化：监听端口、最多监控服务器数量、SSH 窗口状态和 `npu-smi` 查询间隔。
- 便携控制台可启动、停止服务；关闭控制台窗口也会释放本实例资源。

> 本项目只执行只读监控，不创建、停止或释放远端计算进程，不自动修改服务器配置。

## 使用便携版

普通使用者不需要安装开发环境。前往 GitHub 仓库的 **Releases** 页面：

1. 下载 `Compute-Dashboard-v2-Windows-Portable.zip`。
2. 完整解压到可写目录，不要在 ZIP 内直接运行。
3. 在 64 位 Windows 10／11 上双击 `启动看板.exe`。
4. 点击“启动服务”，然后进入“服务器信息管理”添加或导入服务器。
5. 应用配置后，按页面提示逐台核验 SSH 主机密钥。

便携版已包含 Node.js、Python、Paramiko 和图形化控制台，无需另行安装。

## 从源码运行

### 环境要求

- 64 位 Windows 10／11。
- Node.js 18 或更高版本。
- Python 3.12，以及 Paramiko。
- 可通过 SSH 访问且已安装 `npu-smi` 的 Ascend NPU 服务器。

### 安装与启动

在项目根目录执行：

```powershell
py -3.12 -m venv ssh-manager-run\.venv
.\ssh-manager-run\.venv\Scripts\python.exe -m pip install paramiko
cd app-v2
npm run dev
```

运行代码不依赖第三方 npm 包，无需执行 `npm install`。默认访问：

```text
http://localhost:7100/
```

指定其他监听端口：

```powershell
npm run dev -- --host 127.0.0.1 --port 7102
```

没有 `app-v2/data/servers.json` 和根目录 `service_info.txt` 时，应用会以空服务器列表启动。直接在网页中添加服务器即可，不需要先创建真实配置文件。

## 导入文件示例

复制根目录的 `service_info.example.txt` 为 `service_info.txt`，替换其中的文档地址、账号和占位密码，然后在“服务器信息管理”页面导入。

```text
| 服务器名称 | IPv4 地址 | SSH 账号 | SSH 密码 |
| 服务器1 | 192.0.2.10 | root | <导入前替换为实际密码> |
| 服务器2 | 192.0.2.11 | root | <导入前替换为实际密码> |
```

`service_info.txt` 已被 `.gitignore` 排除。**不要提交真实服务器地址、账号、密码或凭据文件。**

## 系统参数

运行后，参数保存在本机 `app-v2/data/settings.json`，该文件不会纳入版本控制。

| 参数 | 默认值 | 说明 |
|---|---:|---|
| `lastPort` | 7100 | 便携控制台上次使用的监听端口 |
| `maxMonitorServers` | 8 | 同时启用监控的最大服务器数量，范围 1～128 |
| `sshDaemonWindow` | minimized | SSH 守护进程窗口状态 |
| `npuPollIntervalSeconds` | 2 | 正常节点远端查询间隔，范围 1～3600 秒 |

查询间隔在运行中保存后可动态生效；断线重试仍固定为 5 秒，网页读取本地快照仍保持每 2 秒一次。

## 目录结构

```text
.
├── app-v2/                    # 网页、Node.js 后端和本地 Python 组件
│   ├── server.mjs             # HTTP 服务、API 和退出清理
│   ├── npu-service.mjs        # 工作线程管理、缓存和 NPU 输出解析
│   ├── npu-worker.mjs         # 单节点周期检测
│   ├── server-store.mjs       # 服务器配置、导入和原子持久化
│   ├── settings-store.mjs     # 系统参数持久化
│   ├── host-key-service.mjs   # 单台及批量主机密钥核验
│   └── ReadMe.md              # 更完整的应用说明
├── ssh-manager-run/
│   └── ssh_manager/           # Paramiko SSH 长连接管理组件
├── launcher/
│   ├── DashboardLauncher.cs   # Windows 图形化控制台源码
│   ├── build_launcher.py      # 编译控制台到已装配的便携目录
│   ├── build_portable_zip.py  # 清理并打包便携目录
│   └── verify_distribution.py # ZIP 解压后的启动与关闭验证
├── service_info.example.txt   # 脱敏导入示例
└── RELEASE.md                 # 可复制到 GitHub Release 的发布说明
```

## 构建与发布便携版

源码仓库不包含 Node.js／Python 便携运行时、编译后的 EXE 或 ZIP。`launcher/` 中的脚本面向发布维护者，并要求先在 `deliverables/Compute-Dashboard-v2-Portable/` 中装配好应用源码及对应运行时。

当前便携运行时的自动装配步骤未包含在仓库中；普通使用者应直接下载 Release 中已验证的 ZIP，而不是从源码重新组装运行时。

装配完成后：

```powershell
python launcher\build_launcher.py
python launcher\build_portable_zip.py
python launcher\verify_distribution.py
```

打包脚本会排除真实服务器配置、密码密文、主机密钥、SSH 实例状态和日志，写入空配置及默认系统参数，并扫描源配置中的敏感值是否意外进入 ZIP。

发布时将 ZIP 作为 **GitHub Release Asset** 上传，不要把 ZIP 提交到 Git 历史。`RELEASE.md` 提供了发布正文和当前版本的 SHA256。

## 安全说明

- 默认仅监听 `127.0.0.1`，不要直接暴露到不受信任的网络。
- 密码不会写入 `servers.json`，不会通过管理 API 返回，也不作为命令行参数或日志内容。
- DPAPI 密文通常只能由同一 Windows 用户在同一台机器上解密，不能作为跨机器密码备份。
- 不自动信任未知或变化的 SSH 主机密钥。批量“全选待核验”也只选择未知密钥，仍需人工总确认。
- 不自动解除账号锁定，不修改 PAM、SSHD、防火墙或服务器安全策略。
- `daemon.json` 包含本机接口令牌，不能展示、提交或外发。
- 当前适合受信任的单机运维环境，不提供多用户权限体系。

## 许可证与第三方组件

本项目目前未默认选择开源许可证。公开仓库前，请项目所有者添加适当的 `LICENSE` 文件；没有许可证并不意味着他人默认拥有复制、修改或再分发权限。

便携版包含 Node.js、Python、Paramiko 及其依赖。发布和再分发时请保留各自随附的许可证及版权通知。

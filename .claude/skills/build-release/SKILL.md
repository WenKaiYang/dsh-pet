---
name: build-release
description: 为项目构建打包桌面/可执行程序，并发布到 GitHub Release 作为下载资源包。当用户要求「打包」「构建程序」「发布下载包」「发版」「上传 Release 附件」或需要把构建产物部署到指定目录并发布 GitHub Release 时使用。
---

# 构建打包并发布下载资源包

把一个项目从当前源码构建成可分发的绿色包/安装包，放到指定目录，并（可选）推送到 GitHub Release 作为下载附件。

## 工作流程

### 1. 先摸清项目的构建与发布约定

不要直接猜测命令，先读：

- `package.json` 的 `scripts`（`build` / `bundle` / `dist` / `prepublishOnly` / `prepack` 等）
- 打包配置：`electron-builder.yml`、`forge.config.*`、`tauri.conf.json`、`pyproject.toml`、`Cargo.toml` 等
- `.github/workflows/*`（尤其是 release 工作流）：它定义了产物命名、压缩格式、目录结构和 tag 规则，**优先对齐它**
- `README.md` / `INSTALL.md` 中的下载与运行说明
- 仓库根目录结构，注意真正的包根可能在子目录（如 `dsh-pet/`）

需要确认的约定：

| 项目 | 从哪里看 |
| --- | --- |
| 产物输出目录 | 打包脚本/配置，如 `dist-app/win-unpacked` |
| Release 附件名 | release workflow，如 `dsh-pet-win-x64.zip` |
| 压缩包内顶层目录名 | workflow，如 `dsh-pet-<version>-win-x64/` |
| 版本号来源 | `package.json` 的 `version` |
| tag 规则 | workflow 校验逻辑，通常 `v<version>` |

### 2. 构建前检查

```bash
git status --short
git log --oneline -5
```

- 确认当前分支、是否有未提交改动（构建前应干净，除非用户允许）
- 读 `package.json` 版本号；如果 tag/version 不一致，先和用户确认是否升版本
- 检查依赖是否已安装（`node_modules` 等）
- 检查构建所需的本地运行时缓存（例如 Electron 需要本机解压目录）；有 `ensure:*` 脚本就先跑它
- 如果当前有未合并的远程更新或用户刚合并，先确认测试结果

### 3. 构建与打包

按项目脚本顺序执行，失败就停下并展示错误：

```bash
# 先构建库/产物（一般会包含 typecheck 或单独跑）
npm run build

# 再打可分发目录（桌面应用常见为 electron-builder dir 目标）
npm run dist
```

通用注意事项：

- 用项目自己的脚本，不要手工拼打包命令
- `npm run build` 可能会改写 `package.json` 的 `files` 等字段，完成后用 `git status` 确认
- 打包前可跑 `npm run typecheck` / `npm test` 验证集成
- 产物目录可能不干净，优先让脚本自行清理；不要用 `rm -rf` 通配删除（会被安全机制拦截且危险）
- 目标部署目录（如 `D:\dsh-pet`）若已有旧版本：
  - 先确认目标内容就是旧构建产物
  - 优先 `cp -a <new-output>/. <target>/` 覆盖；结构不同或有残留风险时先和用户确认删除或重命名备份
  - 复制后用 `cmp` / 哈希校验关键产物（如 `resources/app.asar`）一致

### 4. 制作下载资源压缩包

严格按照 release workflow 的命名和结构：

- 附件名固定（常见：`<name>-win-x64.zip`、`<name>-linux-x64.tar.gz`、`<name>-mac-arm64.zip`）
- zip 内部顶层目录为 `<name>-<version>-<platform>-<arch>/`
- Linux 用 `tar.gz` 保留可执行权限；macOS 用 `ditto`
- 检查压缩包体积是否合理（例如 < 50 MB 可能说明缺素材/缺主程序）

Windows 上无 `zip` 命令时，用 PowerShell 的 .NET 接口（比 `Compress-Archive` 快）：

```bash
STAGE="/d/release-stage/<name>-<version>-win-x64"
rm -rf /d/release-stage
mkdir -p "$STAGE"
cp -a <output-dir>/. "$STAGE/"
powershell -NoProfile -Command "Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::CreateFromDirectory('D:\\release-stage\\<name>-<version>-win-x64','D:\\release-stage\\<name>-win-x64.zip',[System.IO.Compression.CompressionLevel]::Optimal,\$true)"
```

> 注意：如果 `rm -rf` 被安全机制拦截，改用覆盖复制，或请用户手动清理临时目录。

### 5. 提交、推送、打 tag

```bash
git status --short
git push origin <branch>
```

- 有未提交改动：先按仓库风格提交，再推送
- 如需新版本 tag：确认 tag 不存在或被允许移动，然后
  ```bash
  git tag -f v<version> <commit>
  git push origin v<version>
  ```
- fork 仓库中同名 tag 可能与上游冲突：发布前向用户确认 tag 命名（例如是否沿用 `v<version>`）；如果只在 fork 上创建，`gh release create --target <branch>` 也可自动在远端建 tag，随后把本地 tag 对齐到远端

### 6. 发布 GitHub Release

先检查登录与现有 Release：

```bash
gh auth status
gh release list -R <owner/repo> -L 10
```

查看上游同版本资产命名作为参考（fork 场景）：

```bash
gh release view v<version> -R <upstream-owner/repo> --json assets --jq '.assets[].name'
```

创建 Release（target 用分支名，传短 sha 可能报 `target_commitish is invalid`）：

```bash
gh release create v<version> <asset-path> -R <owner/repo> \
  --target main \
  --title "<name> v<version>" \
  --notes "$(cat <<'EOF'
# <name> v<version>

## 📦 下载
- <平台说明与解压运行方式>

## ✨ 更新内容
- ...
EOF
)"
```

已有 Release 时补充/覆盖资产：

```bash
gh release upload v<version> <asset-path> -R <owner/repo> --clobber
```

### 7. 验证并汇报

```bash
gh release view v<version> -R <owner/repo> \
  --json tagName,name,assets,publishedAt \
  --jq '{tag:.tagName,name:.name,assets:[.assets[]|{name,size}],publishedAt}'
git status -sb | head -2
```

汇报时说明：

- 构建/部署到了哪里，是否做了产物校验
- 推送的提交与 tag
- Release 链接、附件名与大小
- 只发布了哪些平台；其他平台可通过 workflow_dispatch 或 CI 补发
- 任何未能清理的临时目录或未做步骤

## 常见坑

- **先读 release workflow**：附件名和包内目录结构以它为准，不要自创
- **工作区脏树**：构建前确认 `git status`，避免把未提交内容打进包或弄丢本地改动
- **版本号一致**：`package.json` 版本与 tag 必须一致；发布前查一下该版本是否已存在
- **Electron 本地缓存缺失**：先跑项目里的 `ensure:electron` 类脚本，再执行 `dist`；不要把 `github.com` 当默认下载源（国内环境常用 npmmirror）
- **覆盖部署目录**：优先覆盖复制并校验；避免未确认就清空用户目录
- **安全机制拦截 `rm -rf`**：报告未执行的删除，不要绕过；可以改用覆盖复制或让用户手动清理
- **Windows 下无 zip**：用 PowerShell .NET `ZipFile`，并确认压缩包大小与内容
- **不要静默改 tag**：发现本地 tag 指向旧提交或远端已存在同名 tag 时，先确认再移动

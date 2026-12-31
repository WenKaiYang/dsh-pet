---
name: publish-dsh-pet
description: dsh-pet fork（WenKaiYang/dsh-pet）发版全流程：升版本号、校验构建、更新本机 D:\dsh-pet 程序、推送 main 与 tag、发布 GitHub Release（Windows 包本地传，Linux/macOS 由 CI 补）。当用户说「发版」「发布新版本」「打包更新本地程序并发布到线上」「发布 Release」时使用。
---

# dsh-pet 发版（fork：WenKaiYang/dsh-pet）

本技能固化 2026-12-31 v0.4.16 实际发布验证过的流程。

## 固定约定

| 项目 | 值 |
| --- | --- |
| 仓库根 | `D:\project\dsh-pet`（包根在子目录 `dsh-pet/`） |
| 包根 | `D:\project\dsh-pet\dsh-pet` |
| 发布仓库 | `WenKaiYang/dsh-pet`（origin 是 SSH，网络不稳时改用 HTTPS 推送，见下文） |
| 上游仓库 | `PC2005-cloud/dsh-pet`（upstream） |
| 本机部署目录 | `D:\dsh-pet`（覆盖 `dist-app\win-unpacked\` 的内容，配置数据在 `~/.dsh/dsh-pet`，不要动） |
| 版本号文件 | `dsh-pet/package.json` 的 `version` + 根目录 `openapi.yaml` 的 `info.version`（两处必须一致） |
| tag | `v<version>`（轻量 tag，指向发版提交） |
| 资产名 | `dsh-pet-win-x64.zip` / `dsh-pet-linux-x64.tar.gz` / `dsh-pet-mac-arm64.zip` |
| zip 内顶层目录 | `dsh-pet-<version>-win-x64/` |
| Release 工作流 | `.github/workflows/release-app.yml`（构建并挂载资产，不创建 Release、不改正文） |

> 每次 Bash 调用的工作目录可能被重置；命令前显式 `cd /d/project/dsh-pet` 或 `cd /d/project/dsh-pet/dsh-pet`。

## 1. 发布前检查

```bash
cd /d/project/dsh-pet
git status --short && git branch --show-current && git log --oneline -3
node -p "require('./dsh-pet/package.json').version"
git tag --list "v<新版本>"   # 必须为空
```

- 工作区有未提交改动：先按仓库风格提交（前缀 `feat(...)` / `fix(...)` / `docs(...)`）。
- 需要合并上游时先 `git fetch upstream && git merge upstream/main`，再发版。
- 新版本号默认当前版本 +1（patch）；用户指定则按用户。

## 2. 升版本号并提交

两处一起改：
- `dsh-pet/package.json`: `"version": "x.y.z"`
- `openapi.yaml`: `info.version: x.y.z`

```bash
git add <功能改动文件> && git commit -F - <<'EOF'
feat(...): 摘要

- 要点
EOF
git add dsh-pet/package.json openapi.yaml && git commit -F - <<'EOF'
chore(release): 版本号升至 x.y.z
EOF
```

（提交信息末尾可按需带 `Co-Authored-By`；合并到 main 用 `git checkout main && git merge --ff-only <branch>`。）

## 3. 校验 + 构建

```bash
cd /d/project/dsh-pet/dsh-pet
npm run prepack      # build + typecheck + lint + check:cycles + check:runtime + format:check + prepack-check + check:openapi
npm run dist         # 输出 dist-app/win-unpacked（需本机 Electron 在 ~/.dsh/electron；缺了先 npm run ensure:electron）
```

确认产物已含新版本与新功能：

```bash
node -e 'const b=require("fs").readFileSync("dist-app/win-unpacked/resources/app.asar"); console.log(b.indexOf(Buffer.from("\"version\": \"x.y.z\"")))'
# 输出应 >= 0
```

## 4. 更新本机程序（D:\dsh-pet）

旧程序若在运行会锁住 `resources/app.asar`，先停掉（`taskkill //PID` 会被托盘拦截不退出，需强制）：

```bash
powershell -NoProfile -Command "Get-Process dsh-pet -ErrorAction SilentlyContinue | Select-Object Id"
taskkill //F //T //PID <主进程PID>
cp -a /d/project/dsh-pet/dsh-pet/dist-app/win-unpacked/. /d/dsh-pet/
sha256sum dist-app/win-unpacked/resources/app.asar /d/dsh-pet/resources/app.asar \
          dist-app/win-unpacked/dsh-pet.exe /d/dsh-pet/dsh-pet.exe   # 两两一致
powershell -NoProfile -Command "Start-Process -FilePath 'D:\dsh-pet\dsh-pet.exe'"
```

启动后确认进程存在，可看 `~/.dsh/dsh-pet/logs.txt`。只停 `dsh-pet.exe`，不要动 DeepSeek Harness。

## 5. 制作 Windows 下载压缩包

按 release 工作流命名：资产 `dsh-pet-win-x64.zip`，顶层目录 `dsh-pet-<version>-win-x64/`。

```bash
STAGE="/d/release-stage/dsh-pet-<version>-win-x64"
mkdir -p "$STAGE" && cp -a /d/project/dsh-pet/dsh-pet/dist-app/win-unpacked/. "$STAGE/"
mkdir -p /d/release-stage/v<version>
powershell -NoProfile -Command "Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::CreateFromDirectory('D:\\release-stage\\dsh-pet-<version>-win-x64','D:\\release-stage\\v<version>\\dsh-pet-win-x64.zip',[System.IO.Compression.CompressionLevel]::Optimal,\$true)"
```

校验（.NET 在 Windows 上条目分隔符是反斜杠，属正常）：

```bash
powershell -NoProfile -Command "Add-Type -AssemblyName System.IO.Compression.FileSystem; \$z=[System.IO.Compression.ZipFile]::OpenRead('D:\\release-stage\\v<version>\\dsh-pet-win-x64.zip'); \$z.Entries | Select-Object -First 3 -ExpandProperty FullName; \$z.Dispose()"
# 首条应为 dsh-pet-<version>-win-x64\dsh-pet.exe
```

体积合理值约 200–230 MB（< 50 MB 说明缺素材，停止）。

## 6. 推送 main 与 tag

origin 是 SSH，本机 `~/.ssh/config` 的代理（connect.exe → 127.0.0.1:7897）不稳会报 400 / Connection closed；用 HTTPS + gh 凭据直接推（直连 HTTPS 偶尔 reset，重试一次即可）：

```bash
cd /d/project/dsh-pet
git checkout main && git merge --ff-only <feature-branch>
git tag v<version> HEAD
git -c credential.helper= -c credential.helper='!gh auth git-credential' \
    push https://github.com/WenKaiYang/dsh-pet.git main:main
git -c credential.helper= -c credential.helper='!gh auth git-credential' \
    push https://github.com/WenKaiYang/dsh-pet.git v<version>
```

推送后可在本地执行 `git remote set-url origin https://github.com/WenKaiYang/dsh-pet.git`（可选，非必需）。

## 7. 创建 GitHub Release（挂 Windows 包）

**推完 tag 立刻创建**：`release-app` 工作流会在 60 秒内轮询等待 Release 存在。

```bash
gh release create v<version> /d/release-stage/v<version>/dsh-pet-win-x64.zip \
  -R WenKaiYang/dsh-pet --title "dsh-pet v<version>" --notes "$(cat <<'EOF'
# dsh-pet v<version>

## 📦 下载
- Windows x64：`dsh-pet-win-x64.zip`（解压后双击 `dsh-pet.exe`）

## ✨ 更新内容
- 本次新增 / 修复的内容（中文要点）
- 合并上游 x.y.z 的更新（若有）
EOF
)"
```

用中文写更新说明；格式沿用 fork 往期 Release：`# dsh-pet v<x>` → `## 📦 下载` → `## ✨ 更新内容`。

## 8. 用 CI 补齐 Linux / macOS 资产

实测 fork 推 tag 不一定自动触发工作流（Actions 运行数为 0），手动派发：

```bash
gh workflow run release-app -R WenKaiYang/dsh-pet -f tag=v<version>
gh run list -R WenKaiYang/dsh-pet -L 3
gh run view <run-id> -R WenKaiYang/dsh-pet --json status,conclusion,jobs \
  --jq '{status,conclusion,jobs:[.jobs[]|{name,status,conclusion}]}'
```

- 工作流会检出该 tag，构建 win / linux / mac 三平台并用 `gh release upload --clobber` 覆盖同名 Windows 资产、补上 `dsh-pet-linux-x64.tar.gz` 与 `dsh-pet-mac-arm64.zip`。
- Windows / Linux 通常几分钟内完成；macOS runner 可能长时间 `queued`，不必干等，向用户说明其仍在排队即可。

## 9. 验证并汇报

```bash
gh release view v<version> -R WenKaiYang/dsh-pet \
  --json tagName,name,assets,publishedAt,url \
  --jq '{tag:.tagName,name:.name,url,publishedAt,assets:[.assets[]|{name,size}]}'
git status -sb | head -2
```

汇报内容：新版本号、提交与 tag、本机部署与校验结果、Release 链接、已上传与仍缺的平台资产、CI 运行链接。

## 常见坑

- `npm run prepack` / `npm run dist` 必须在 `dsh-pet/` 子目录执行，在仓库根会 ENOENT。
- 版本号两处（`package.json` + `openapi.yaml`）必须同步，否则 `check:openapi` / 工作流版本校验失败。
- 本地 `D:\dsh-pet` 程序运行中直接覆盖会失败；`taskkill //PID` 会被托盘吞掉，用 `//F //T`。
- zip 顶层目录不能少版本号，否则与工作流约定不一致。
- 推 tag 后要尽快创建 Release，否则 `release-app` 等待 Release 超时失败。
- 目前只维护 Windows 本地构建；Linux/macOS 由 CI 产物提供，本机不交叉打包。
- 不要把 `~/.dsh/dsh-pet` 的用户配置/数据目录当构建产物覆盖。

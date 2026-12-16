# Web 与桌面渲染器回归

在源码仓根目录运行。Linux 环境需要 Chromium、Fontconfig、中文字体、锁定的 Node 与 pnpm 依赖。默认使用 `/usr/bin/chromium`，可通过 `VERIQ_TEST_BROWSER` 指定浏览器路径。每次检查使用新目录，保留差异以便定位问题。

## Web

```sh
pnpm --filter @veriq/web build
mkdir -p work
tests/visual/web-pair.sh "$(mktemp -d work/ui.XXXXXX)/web"
```

脚本用同一份生产构建和独立浏览器进程采集两轮，核对 52 个状态。场景取自[页面清单](../e2e/WEB-PAGES.md)，使用模拟的 Rust API 响应、固定时钟、UTC 和软件渲染。检查包括中英文、深浅主题、键盘焦点、设备操作和缩放。两轮一致表明当前构建可重复渲染。跨版本界面变化仍需审查。

## Tauri 并发面板

```sh
pnpm --filter @veriq/desktop build:renderer
mkdir -p work
capture="$(mktemp -d work/ui.XXXXXX)/panel"
node tests/visual/capture.mjs panel . "$capture"
node tests/visual/compare.mjs panel "$capture"
```

[面板场景](desktop/scenarios/panel.mjs)在 Chromium 中模拟 Tauri 命令，检查槽位复用、取消、降额、只读权限和焦点返回。与[当前面板清单](desktop/concurrency/inventory.json)中的 17 个状态逐项匹配。原生 WebView、IPC 权限及真实执行结果另行验收。

## 定位差异

先比较两边 `inventory.json` 的浏览器、字体、时区和场景名，再检查对应的 PNG 和包含元素位置、焦点与可访问性树的 TXT。核对[并发功能影响范围](regions.json)，保留失败记录。运行输出放在忽略目录，禁止用失败截图覆盖面板参考文件。

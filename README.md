# NexStage macOS Edition（仿 macOS 台前调度魔改版）

基于开源 GNOME Shell 扩展 [NexVar/NexStage](https://github.com/NexVar/NexStage)（v1.0.0，GPL-3.0-or-later）深度改造与汉化的 **仿 macOS 台前调度（Stage Manager）** 版本，针对 **GNOME 46–50（重点适配 Ubuntu 26.04 / GNOME 50 Wayland 高刷屏）** 与常见桌面扩展共存场景做了系统级打磨。

## 核心特性与改进

相比原版 NexStage v1.0.0（`2,295` 行），本分支重构并新增了超过 `2,400` 行核心代码，主要包括：

### 1. 视觉与 3D 物理引擎
- **零 FBO 硬件 GPU 3D 透视（`StagePerspectiveController`）**：使用 `Graphene.Matrix` 射影透视矩阵取代 2D 歪斜与 `Clutter.DeformEffect`，文字锐利、零缓存闪烁，应用图标与角标保持 100% 平正直立。
- **抗锯齿圆角卡片画布（`St.DrawingArea`）**：16px 透明留白 + HiDPI Cairo 多层柔和投影与不透明底衬（适配明暗双色主题），彻底消除 3D 斜边锯齿及 `Blur my Shell` 半透明背景穿帮。
- **120Hz 苹果阻尼弹簧动画 & 0ms 零空窗交接**：采用 CoreAnimation 临界阻尼弹簧曲线（`ω = 7.2`）配合复合 3D 飞行矩阵，并在 `completed_minimize` 同一帧同步切换正式卡片，彻底告别缩回闪黑与尺寸回弹。
- **极小窗口 macOS 式缩放上限 & 多窗口微缩场景**：计算器/小弹窗按屏幕比例限制最大放大倍率（保留可点击下限）；同组多窗口静息态按桌面真实相对位置与大小呈 0° 微缩排布，悬停 `350ms` 扇形展开后支持逐卡精准高亮、独立标题提示与单窗直选/关闭；后台关闭或拆组时其余卡片以 120Hz `EASE_OUT_QUART` 丝滑补位重排。

### 2. macOS 台前调度核心工作流
- **只显示后台分组（`hide-active-group`）**：侧栏仅呈现待切换的后台组，最大化窗口正常占满全屏，鼠标轻推屏幕边缘即可丝滑呼出。
- **MRU 顶入排序（`mru-ordering`）**：退回侧栏的旧应用固定飞入顶部第 1 槽位（Slot 0），其余卡片按精确居中步长平滑下移让位。
- **纯临时跨应用合组与防误触拆组**：
  - 支持 **`Shift + 点击`** 侧栏卡片，或**直接从侧栏拖卡片到主屏**（带实时缩略图跟手预览）将应用拉入当前舞台；
  - 当当前舞台包含 `≥ 2` 个合组应用时，拖动其中一个窗口到左侧栏区域会出现蓝光毛玻璃 **「松手移回侧栏」** 提示框，松手即拆回侧栏顶部，且自动避让 `tiling-assistant` 左半屏分屏。
- **单击空白桌面收起 / 恢复（`click-desktop-to-reveal` & `desktop-reveal-sidebar-mode`）**：兼容 Ubuntu `ding@rastersoft.com`（Wayland 桌面窗）与 `hanabi-extension` 动态壁纸，过滤右键与框选拖拽，支持双击「主目录」等桌面图标防误触；露出桌面时可选侧栏**保持显示 / 向边缘半退让 / 滑走隐藏**三种模式及对应丝滑动画。
- **新开普通窗口一次性温和避让（`nudge-new-windows`）**：未最大化新窗口若压到侧栏，首次出现时自动居中挪到右侧剩余区，不阻拦后续拖动或最大化。

### 3. 系统入口智能分流与多扩展共存
- **神灯动画智能分流（`intercept-system-switch`）**：
  - 点侧栏卡片、点 Dock 切后台台前组、`Alt+Tab` 跨组切换、新开独立应用、以及 `Super+E` 等单实例快捷键（拦截 `window-demands-attention`）→ 统一走台前调度 3D 切换，绕过底部神灯；
  - 点标题栏 `-` 最小化按钮或从 Dock 收起/恢复手动最小化窗 → **继续保留 `compiz-alike-magic-lamp-effect` 底部神灯**，且侧栏卡片采用左侧抽屉平滑滑入/滑出，彻底杜绝卡片框内重播缩小版神灯。
- **Wayland 全屏直出防闪烁**：用零像素 `Meta.Barrier + PressureBarrier` 替代常驻透明边缘控件，配合 `disable_unredirect` 成对管理与渲染签名差量更新。
- **精准兼容其他扩展与弹窗**：
  - 兼容 `rounded-window-corners@fxgn`（修复最小化窗口阴影残留幽灵框线）；
  - 过滤 `xdg-desktop-portal-gnome`、`polkit` 及所有模态弹窗（浏览器 `Ctrl+O` 选文件不踢走主窗口）；
  - 修复 GNOME 50 无参 `Meta.Window.unmaximize()` 与 `grabOp & ~1024` 掩码兼容。
- **顶部控制中心一键总开关（`stage-manager-enabled` / `show-quick-settings-toggle`）**：仿 macOS Control Center 在 GNOME 右上角快捷设置内提供「台前调度」开关（并支持全局快捷键 `keybinding-toggle-stage-manager`）；暂停时自动无神灯平滑放回驻留窗口、收起侧栏并释放边缘触发与 unredirect，重新开启即自动收拢后台窗。
- **应用排除名单（`excluded-apps`）**：在设置页或侧栏右键菜单一键排除指定应用（按应用 ID / `WM_CLASS`），置顶画中画窗口自动排除，名单内应用永远留在主舞台、不进侧栏。
- **二级与联动窗口同台（`keep-secondary-windows-on-stage` / `companion-rules`）**：内置放行文件管理器空格预览（GNOME Sushi / `org.gnome.NautilusPreviewer`）不踢走主窗、不进侧栏；同进程二级窗与扩展偏好设置窗自动与当前主窗临时合组同台，并支持自定义 `主应用 -> 联动应用` 定向规则或通用伴随应用。
- **侧栏卡片右键菜单与合组自动防重叠（`auto-arrange-merged`）**：自适应明暗双色主题、防屏幕边缘溢出、`Esc` 快速关闭，支持一键「加入当前舞台（合组）」「拆散合组」「移至工作区 / 所有工作区」「排除应用」「台前调度设置…」；可选开启合组防重叠，在两扇未最大化合组窗重叠 ≥ 65% 时自动在侧栏右侧温和并排或错位。
- **完整简体中文化**：设置页 4 个标签页、控制中心开关、右键菜单与新增行为配置全量汉化，所有新增特性均可在设置页独立调整。

---

## 安装与使用

### 安装到本机 GNOME Shell
```bash
git clone https://github.com/better-than-coca/nexstage-macos.git
cd nexstage-macos
./install.sh
```

如果需要一并应用推荐的仿 macOS 配置预设（左侧竖排、无底板、只显示后台组、透视强度 8、不阻拦最大化等）：
```bash
./install.sh --apply-macos-preset
```

> **提示**：Wayland 下 GNOME Shell 会缓存扩展 ESM 模块，安装或更新后请**注销并重新登录**生效。另外建议不要在 GNOME 扩展管理器里点击上游自动更新，以免覆盖本魔改版。

### 日常二次开发回同步
如果直接修改了 `~/.local/share/gnome-shell/extensions/nexstage@nexvar/` 下的代码，可以运行：
```bash
./install.sh --sync-from-local
git diff
```
即可把本机运行中的最新代码同步回仓库做 Git 版本管理。

---

## 许可与致谢

- 上游原项目：[NexVar/NexStage](https://github.com/NexVar/NexStage)（作者：NexVar）
- 本衍生项目继续遵循 **[GNU General Public License v3.0 or later (GPL-3.0-or-later)](LICENSE)** 开源发布。

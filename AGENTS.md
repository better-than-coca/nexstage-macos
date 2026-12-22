# NexStage macOS Edition — 长期维护指南

本仓库是 `nexstage@nexvar`（基于上游 [NexVar/NexStage](https://github.com/NexVar/NexStage) v1.0.0，GPL-3.0-or-later）的深度魔改长期维护工作区，目标是在 **GNOME 46–50 Wayland 高刷屏** 环境下提供贴近原生 macOS 的台前调度（Stage Manager）体验，并与主流第三方扩展无冲突共存。

## 1. 仓库与运行态文件布局

| 路径 | 职责 |
| :--- | :--- |
| `extension.js` | 核心扩展逻辑（~4,600 行）：3D 透视矩阵、抗锯齿卡片、120Hz 弹簧飞行动画、状态机与多扩展兼容 |
| `prefs.js` | GTK4/Libadwaita 4 标签页全中文设置界面（布局、行为、动画、快捷键） |
| `schemas/org.gnome.shell.extensions.nexstage.gschema.xml` | GSettings 配置 schema（含 5 个自研 macOS 行为开关） |
| `metadata.json` | 扩展元数据（UUID 保持 `nexstage@nexvar`，勿在 GNOME 扩展商店点上游自动更新） |
| `install.sh` | 本地安装、编译 Schema、应用 macOS 预设、以及从运行目录回同步 |
| `docs/ARCHITECTURE.md` | 核心状态机、渲染管线、神灯分流与多扩展排雷详细架构文档 |

- **运行态安装目录**：`~/.local/share/gnome-shell/extensions/nexstage@nexvar/`
- **上游基线提交**：`d6080dd`（随时可用 `git diff d6080dd..HEAD --stat` 对比所有自研改造）

## 2. 标准开发、校验与发布流程

1. **优先在本仓库修改**，修改完成后先跑语法与 Schema 校验：
   ```bash
   node --input-type=module --check < extension.js
   node --input-type=module --check < prefs.js
   python3 -m json.tool metadata.json > /dev/null
   bash -n install.sh
   glib-compile-schemas --dry-run schemas
   ```
2. **安装到本机 GNOME Shell**：
   ```bash
   ./install.sh
   # 首次部署或重置仿 macOS 推荐参数时：
   ./install.sh --apply-macos-preset
   ```
3. **如曾直接热改运行目录，先回同步再提交**：
   ```bash
   ./install.sh --sync-from-local
   git diff
   ```
4. **Wayland 下验证生效**：GNOME Shell Wayland 会缓存扩展 ESM 模块，改动后需**注销并重新登录**生效；报错排查命令：
   ```bash
   journalctl --user -b /usr/bin/gnome-shell --no-pager -n 120 | grep -iE 'nexstage|stage-arc|error|exception'
   ```
5. **安全边界**：绝不修改系统级 `/usr/lib/` 或其他扩展源码；所有兼容修复必须收敛在本扩展内完成。

## 3. 绝不可退化的技术红线（历史踩坑汇总）

修改 `extension.js` 时务必守住以下 8 条约束，避免踩回已经逐帧修复过的历史问题：

1. **Wayland 全屏直出防闪烁**：
   - 隐藏态边缘触发必须继续使用零像素 `Meta.Barrier + PressureBarrier`（`_setupEdgeTrigger` / `_syncEdgeBarrier`），**禁止**在隐藏态放常驻透明边缘 `St.Widget`（会触发 Mutter 全屏 unredirect 反复切换导致整屏闪烁）。
   - `disable_unredirect` / `restore_unredirect`（`_disableUnredirect` / `_restoreUnredirect`）必须严格成对管理，并在 `disable()` 中彻底释放。
2. **零 FBO GPU 3D 透视与抗锯齿卡片**：
   - 侧栏倾斜统一由 `StagePerspectiveController`（`Graphene.Matrix` 射影变换）驱动，**不要**退回 `Clutter.DeformEffect`（离屏 FBO 会糊字且易闪烁）或整卡 2D 压扁；应用图标与角标保持平正直立。
   - 卡片外框使用 `St.DrawingArea` + **16px 透明留白** HiDPI Cairo 绘制阴影与不透明底衬（适配明暗双态），同时消除 3D 斜边锯齿和 `Blur my Shell` 半透明穿帮。
3. **0ms 零空窗交接与防闪黑**：
   - 窗口缩回侧栏（`_animateWindowToSidebar`）必须在 `_wmMinAfterSig` 触发 `completed_minimize` 的**同一帧**调用 `_pendingMinimizeFinalizers.get(win).finalize()` 完成正式卡片无缝切换，绝不能提前隐藏或延迟重建导致黑闪/跳变。
4. **`rounded-window-corners@fxgn` 防幽灵阴影框线**：
   - 所有新增/修改的隐藏、最小化、取消最小化路径，必须同步维护窗口 actor 及其阴影可见状态，避免窗口已最小化后桌面上残留一层透明阴影外框。
5. **神灯动画智能分流（`compiz-alike-magic-lamp-effect`）**：
   - `_stageParkedWins` 是区分“台前调度驻留”与“用户手动最小化”的**唯一真相源**。
   - 路径 A（侧栏/合组/桌面恢复）与路径 B（Dock/`Alt+Tab`/新应用/`Super+E` 唤起台前驻留窗）必须剥离神灯（`_stripUnminimizeMagicLamp` / `effect.timerId?.stop()` + `effect.destroy()`）；
   - 路径 C（标题栏 `-` 按钮或 Dock 手动最小化/还原）**必须放行底部神灯**，且在手动最小化期间挂钩 `MagicLampEffect.timerId` 冻结侧栏、手动还原瞬间立刻隐藏对应 `clone` 并抽屉滑出，防止卡片内重播缩微神灯。
6. **多扩展与弹窗共存保护**：
   - 所有自动切组入口必须经过 `_isStageManageableWindow()` 与 `_isPortalOrDialogWindow()`，严禁把 `xdg-desktop-portal-gnome`（如 `Ctrl+O` 文件选择框）、`polkit`、模态弹窗或 `transient_for` 子窗误判为独立应用踢走主舞台。
   - 单击空白桌面（`_installDesktopClick` / `_onDesktopFocused`）必须兼容 `ding@rastersoft.com`（Wayland `Meta.WindowType.DESKTOP`）和 `hanabi-extension`，保留 `< 6px` 位移过滤框选与 `180ms` 双击桌面图标保护。
   - 主屏拖回侧栏拆组（`_installDragUnmerge`）仅在当前舞台存在 `≥ 2` 个合组应用时激活，且必须避让 `tiling-assistant` 左半屏分屏。
7. **GNOME 49/50 API 兼容**：
   - `Meta.Window.unmaximize()` 在 GNOME 49+/50+ 为无参调用，需保留兼容写法（无参优先，旧版回退 `Meta.MaximizeFlags.BOTH`）。
   - `grab-op-begin` / `grab-op-end` 必须按位清除修饰掩码（如 `grabOp & ~1024`）后再与 `Meta.GrabOp.MOVING` 比较。
8. **重入与生命周期清理**：
   - 跨组自动切换期间必须以 `_externalSwitchGuard` / `_isSwitching` / `_manualFadeGuard` 防止 `notify::focus-window` ↔ `minimize` ↔ `unminimize` 循环重入。
   - `disable()` 必须完整清理所有定时器、信号、`Meta.Barrier`、`_stageParkedWins`、`_runtimeMergeMap`、`_mruKeys` 与动画，保证禁用/重登零泄漏。

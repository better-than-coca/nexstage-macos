# NexStage macOS Edition 技术架构说明

本文档说明本衍生分支相对于上游 `NexVar/NexStage v1.0.0`（基线提交 `d6080dd`）的核心架构设计、状态机模型与模块划分，便于长期演进与排障。

## 1. 模块分层总览

核心代码集中在 `extension.js`（约 4,600 行）与 `prefs.js`（约 390 行），按职责可分为五层：

1. **视觉与 3D 物理层**：
   - `StagePerspectiveController`：基于 `Graphene.Matrix` 的零 FBO 硬件射影透视控制器，支持平滑插值（`animateTo`）且保持图标与角标平直。
   - `appleSpring()` + `drawRoundedRectPath()`：CoreAnimation 临界阻尼弹簧曲线（`ω = 7.2`）与 HiDPI Cairo 圆角阴影/底衬绘制。
   - `_buildGrid()` / `_computeCardSize()` / `_positionStack()` / `_positionFan()`：单窗极小窗口最大缩放上限、多窗静息微缩桌面排布与悬停 `350ms` 扇形展开。
2. **布局与常驻控制层**：
   - `_computeGeo()` / `_computeVerticalMetrics()` / `_redrawVertical()` / `_redraw()`：竖排与弧形布局几何计算与渲染签名差量更新（`_computeRenderSig()`）。
   - `_setupEdgeTrigger()` / `_syncEdgeBarrier()` / `_disableUnredirect()` / `_restoreUnredirect()`：基于 `Meta.Barrier + PressureBarrier` 的 Wayland 零闪烁边缘呼出与常驻检测（`_checkPersistence()`）。
3. **窗口飞行与 0ms 交接引擎**：
   - `_buildFlightParams()` / `_applyFlightTransform()` / `_animateWindowToSidebar()` / `_animateWindowFromSidebar()`：主舞台 ↔ 侧栏槽位的复合 3D 矩阵飞行。
   - `_getSlotRestingTargetRect()` / `_shiftExistingCardsForTopInsert()`：MRU 顶入时精确计算 Slot 0 落点并同步驱动上方卡片下移让位。
4. **状态机与系统入口分流层**：
   - `_installWmBypass()`：拦截 `global.window_manager` 的 `minimize` / `unminimize` 信号，按三路径分流台前调度与底部神灯动画。
   - `notify::focus-window` / `window-created` / `_handleWindowDemandsAttention()`：联动 Dock、`Alt+Tab`、新开应用与 `Super+E` 单实例唤醒。
5. **macOS 工作流交互层**：
   - 纯临时合组与拆组：`_mergeIntoActive()`、`_installDragUnmerge()`、`_showUnmergeDropIndicator()`、`_unmergeAndParkApp()`。
   - 桌面交互与空间避让：`_installDesktopClick()`、`_handleEmptyDesktopClick()`、`_maybeNudgeNewWindow()`。

---

## 2. 核心状态机与运行时数据结构

为了彻底解耦“台前调度侧栏驻留”与“用户手动最小化到 Dock”，并阻断信号重入，`StageArc` 维护了 6 个核心运行时状态：

```mermaid
stateDiagram-v2
    [*] --> OnStage: 打开或切入主舞台
    OnStage --> StageParked: 侧栏切换 / Dock切他组 / Alt+Tab / 新开应用 / 单击桌面
    OnStage --> ManualMinimized: 标题栏最小化 / Dock收起当前窗 (保留神灯)
    StageParked --> OnStage: 侧栏点击 / Shift合组 / Dock切回 / Alt+Tab / 再点桌面 (3D飞入, 绕过神灯)
    ManualMinimized --> OnStage: Dock或Alt+Tab恢复 (保留神灯 + 侧栏抽屉滑出)
    StageParked --> [*]: 窗口关闭
    OnStage --> [*]: 窗口关闭
```

| 状态字段 | 类型 | 职责与生命周期 |
| :--- | :--- | :--- |
| `_stageParkedWins` | `Set<Meta.Window>` | **唯一真相源**：记录由台前调度收进侧栏的窗口；窗口关闭或回到主舞台时移除 |
| `_runtimeMergeMap` | `Map<appId, groupKey>` | 纯内存临时跨应用合组表（不写入 GSettings）；`_purgeRuntimeMerges()` 自动清理失效成员并在剩余 ≤1 个应用时解散 |
| `_mruKeys` | `string[]` | 最近使用分组 key 列表，索引 `0` 为最新退回侧栏的组（`_promoteMruKey()`） |
| `_desktopRevealWins` | `Set<Meta.Window> \| null` | 记录“单击空白桌面”收起的窗口集合供二次点击恢复；发生其他切组/新开窗时立即清空 |
| `_nudgedWins` | `WeakSet<Meta.Window>` | 记录已完成“一次性温和右移避让侧栏”的新普通窗，确保全生命周期最多处理一次 |
| `_externalSwitchGuard` / `_isSwitching` / `_manualFadeGuard` | `boolean` | 防止 `focus`、`minimize`、`unminimize` 及神灯回调互相重入的并发守卫 |

---

## 3. 最小化 / 取消最小化三路径分流（`_installWmBypass`）

### 3.1 `unminimize` 三路径
- **Path A（台前调度显式唤起）**：命中 `_suppressedUnminimize`（侧栏点击、`Shift+点击` 合组、拖拽合组、空白桌面恢复）→ 移出 `_stageParkedWins`，剥离神灯，从卡片 `srcRect + startTilt` 执行 3D 飞入。
- **Path B（外部入口唤起台前驻留窗）**：开启 `intercept-system-switch` 且处于 `focus` 模式，窗口在 `_stageParkedWins` 中（Dock 点击后台组、`Alt+Tab`、`Super+E`）→ 剥离神灯，从对应侧栏卡片 3D 飞入，并将同组伙伴一并唤起、原前台组收进 Slot 0。
- **Path C（用户手动最小化恢复）**：不在 `_stageParkedWins` → 放行底部神灯，同时立刻隐藏侧栏对应卡片的 `clone` 防止重播缩微神灯，将干净卡片抽屉滑出并重新居中其余卡片。

### 3.2 `minimize` 双路径
- **台前调度收起**：命中 `_suppressedMinimize` → 剥离神灯或直接 `completed_minimize`，在同一帧执行 `_pendingMinimizeFinalizers` 的 `finalize()`，实现 0ms 无闪黑无缝切换。
- **用户手动最小化**：未命中 `_suppressedMinimize` → 放行底部神灯；设置 `_manualFadeGuard` 并监听 `minimize-magic-lamp-effect` 的 `timerId`（`completed` / `stopped` + `650ms` 兜底），待神灯结束后再让卡片从边缘平滑滑入侧栏。

---

## 4. 新增配置项（GSettings Schema）

除继承上游基础配置外，在 `org.gnome.shell.extensions.nexstage` 中新增 13 个行为与快捷键配置项（可在 `prefs.js`「行为」与「快捷键」页独立调整）：

| Key | 作用 |
| :--- | :--- |
| `stage-manager-enabled` | 台前调度总开关（与顶部控制中心 `QuickToggle` 双向绑定，暂停时平滑放回驻留窗口并释放边缘触发） |
| `show-quick-settings-toggle` | 是否在 GNOME 控制中心显示「台前调度」快捷开关 |
| `hide-active-group` | 侧栏仅显示后台分组（隐藏当前主舞台应用） |
| `intercept-system-switch` | 系统切换智能分流（Dock / `Alt+Tab` / 新开应用 / `Super+E` 联动，手动最小化保留神灯） |
| `click-desktop-to-reveal` | 单击空白桌面收起当前舞台，再次单击恢复（兼容 DING / Hanabi 与双击图标保护） |
| `desktop-reveal-sidebar-mode` | 露出桌面时的侧栏样式：`keep`（保持显示）、`peek`（向边缘半退让，移入滑出）、`hide`（整条滑走隐藏，碰边缘临时呼出） |
| `nudge-new-windows` | 新开非最大化普通窗若压到侧栏，首次出现时温和居中到右侧剩余区 |
| `mru-ordering` | 按最近使用顺序将刚退出的组置顶到 Slot 0，其余卡片平滑下移 |
| `auto-arrange-merged` | 合组时若两扇未最大化窗口重叠率 ≥ 65%，自动在侧栏右侧温和左右并排或错位 |
| `excluded-apps` | 排除应用列表（`app_id` / `WM_CLASS`），名单内应用及置顶画中画窗始终留在主舞台、永不进侧栏 |
| `keep-secondary-windows-on-stage` | 二级与联动窗口保持同台总开关（放行 Nautilus 空格预览 Sushi，同进程二级窗与扩展设置窗自动临时合组不踢主窗） |
| `companion-rules` | 自定义联动规则列表，支持 `主应用 -> 联动应用`（定向同台）或单写 `联动应用`（任意主窗前临时合组同台） |
| `keybinding-toggle-stage-manager` | 全局一键开启/暂停台前调度的快捷键 |

---

## 5. 上游基线对比与维护约定

- 仓库保留了清晰的两段起始历史：`d6080dd`（原版 NexStage v1.0.0 基线）→ `24157ca`（仿 macOS 深度改造首版）。
- 后续功能迭代或 Bug 修复建议采用小颗粒度 Conventional Commits（`fix:` / `feat:` / `refactor:` / `docs:`），每次修改后运行语法校验并用 `./install.sh` 同步到本机测试。

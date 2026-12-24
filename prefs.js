import Adw from 'gi://Adw';
import Gtk from 'gi://Gtk';
import Gdk from 'gi://Gdk';
import GLib from 'gi://GLib';
import { ExtensionPreferences } from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

export default class StageArcPreferences extends ExtensionPreferences {

    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        this._settings = settings;
        this._window   = window;

        window.set_default_size(620, 780);

        this._buildLayoutPage(window, settings);
        this._buildBehaviorPage(window, settings);
        this._buildAnimationPage(window, settings);
        this._buildShortcutsPage(window, settings);
    }

    // ── Page: Layout ─────────────────────────────────────────────────────────

    _buildLayoutPage(window, settings) {
        const page = new Adw.PreferencesPage({
            title: '布局',
            icon_name: 'view-grid-symbolic',
        });
        window.add(page);

        // ── Appearance ──
        const appearGroup = new Adw.PreferencesGroup({
            title: '外观与位置',
            description: '侧栏布局方式、位置与卡片尺寸',
        });
        page.add(appearGroup);

        // Layout mode
        const modeRow = new Adw.ComboRow({
            title: '布局模式',
            subtitle: '弧形轮盘或仿 macOS 竖排列表',
            model: new Gtk.StringList({ strings: ['弧形轮盘', '竖排列表'] }),
        });
        const modeValues = ['arc', 'vertical'];
        modeRow.selected = modeValues.indexOf(settings.get_string('layout-mode'));
        modeRow.connect('notify::selected', () =>
            settings.set_string('layout-mode', modeValues[modeRow.selected])
        );
        appearGroup.add(modeRow);

        // Position
        const posRow = new Adw.ComboRow({
            title: '侧栏位置',
            subtitle: '台前调度侧栏贴靠的屏幕边缘',
            model: new Gtk.StringList({ strings: ['左侧', '右侧', '底部'] }),
        });
        const posValues = ['left', 'right', 'bottom'];
        posRow.selected = posValues.indexOf(settings.get_string('panel-position'));
        posRow.connect('notify::selected', () =>
            settings.set_string('panel-position', posValues[posRow.selected])
        );
        appearGroup.add(posRow);

        // Thumbnail size
        appearGroup.add(this._spinRow(settings, 'thumbnail-size',
            '缩略图大小', '相对基础尺寸的百分比（100 为默认）',
            60, 150, 5));

        // Panel margin
        appearGroup.add(this._spinRow(settings, 'panel-margin',
            '边缘间距', '侧栏卡片与屏幕边缘的距离（像素）',
            0, 24, 2));

        // Angle (arc only)
        appearGroup.add(this._spinRow(settings, 'angle-step',
            '卡片夹角', '仅弧形模式生效，越小可同时显示越多卡片',
            8, 30, 1));

        // Vertical spacing
        appearGroup.add(this._spinRow(settings, 'vert-spacing',
            '纵向间距', '竖排模式下缩略图之间的间隔（像素）',
            0, 40, 2));

        // ── Visual Elements ──
        const visualGroup = new Adw.PreferencesGroup({
            title: '视觉元素',
            description: '按需开关卡片与侧栏上的视觉细节',
        });
        page.add(visualGroup);

        visualGroup.add(this._switchRow(settings, 'show-panel-background',
            '侧栏背景底板', '在侧栏后方显示半透明深色圆角背景'));

        visualGroup.add(this._switchRow(settings, 'show-app-label',
            '应用名称标签', '在每组缩略图下方显示应用名称'));

        visualGroup.add(this._switchRow(settings, 'highlight-active',
            '高亮当前应用', '为当前聚焦的应用卡片添加蓝色边框'));

        visualGroup.add(this._switchRow(settings, 'show-window-count',
            '窗口数量角标', '多窗口分组在缩略图上显示数量角标'));

        visualGroup.add(this._switchRow(settings, 'show-tooltip',
            '悬停标题提示', '鼠标悬停在缩略图上时显示窗口标题'));

        // ── Close Button ──
        const closeGroup = new Adw.PreferencesGroup({
            title: '关闭按钮',
        });
        page.add(closeGroup);

        closeGroup.add(this._switchRow(settings, 'show-close-button',
            '显示关闭按钮', '鼠标悬停在卡片上时显示关闭按钮'));

        const closePosRow = new Adw.ComboRow({
            title: '按钮位置',
            subtitle: '关闭按钮位于卡片的哪一角',
            model: new Gtk.StringList({ strings: ['右上角', '左上角'] }),
        });
        const closePosValues = ['right', 'left'];
        closePosRow.selected = closePosValues.indexOf(settings.get_string('close-button-position'));
        closePosRow.connect('notify::selected', () =>
            settings.set_string('close-button-position', closePosValues[closePosRow.selected])
        );
        closeGroup.add(closePosRow);
    }

    // ── Page: Behavior ───────────────────────────────────────────────────────

    _buildBehaviorPage(window, settings) {
        const page = new Adw.PreferencesPage({
            title: '行为',
            icon_name: 'preferences-system-symbolic',
        });
        window.add(page);

        // ── Window Switching ──
        const switchGroup = new Adw.PreferencesGroup({
            title: '窗口切换',
            description: '点击侧栏缩略图时的调度方式',
        });
        page.add(switchGroup);

        const activateRow = new Adw.ComboRow({
            title: '切换模式',
            subtitle: '点击缩略图时是否收起其他窗口到侧栏',
            model: new Gtk.StringList({ strings: [
                '仅置顶 — 仅抬高目标窗口，保留其他窗口',
                '聚焦（仿 macOS）— 切入目标并收起其他窗口至侧栏',
            ]}),
        });
        const activateValues = ['raise', 'focus'];
        activateRow.selected = activateValues.indexOf(settings.get_string('activate-mode'));
        activateRow.connect('notify::selected', () =>
            settings.set_string('activate-mode', activateValues[activateRow.selected])
        );
        switchGroup.add(activateRow);

        switchGroup.add(this._switchRow(settings, 'hide-active-group',
            '只显示后台分组（仿 macOS）', '侧栏隐藏当前正在使用的应用组，仅展示待切换的后台分组'));

        switchGroup.add(this._switchRow(settings, 'intercept-system-switch',
            '联动 Dock / Alt+Tab / 新开应用', '切换后台组或启动新应用时自动走台前调度（标题栏最小化与 Dock 收起仍保留神灯）'));

        switchGroup.add(this._switchRow(settings, 'click-desktop-to-reveal',
            '单击空白桌面收起舞台', '点击桌面空白区域将当前窗口组退回侧栏，再次单击空白桌面恢复'));

        const desktopSidebarRow = new Adw.ComboRow({
            title: '露出桌面时侧栏样式',
            subtitle: '单击空白桌面收起窗口后，侧栏保持显示、向边缘半退让或滑走隐藏',
            model: new Gtk.StringList({ strings: [
                '保持显示 — 留在屏幕边缘方便随时切回',
                '向边缘半退让 — 退回半截，鼠标移入丝滑滑出',
                '滑走隐藏 — 整条滑出屏幕，碰边缘或再点桌面回来',
            ]}),
        });
        const desktopSidebarValues = ['keep', 'peek', 'hide'];
        const curDesktopMode = settings.get_string('desktop-reveal-sidebar-mode');
        desktopSidebarRow.selected = Math.max(0, desktopSidebarValues.indexOf(curDesktopMode));
        desktopSidebarRow.sensitive = settings.get_boolean('click-desktop-to-reveal');
        desktopSidebarRow.connect('notify::selected', () =>
            settings.set_string('desktop-reveal-sidebar-mode', desktopSidebarValues[desktopSidebarRow.selected])
        );
        const desktopRevealSigId = settings.connect('changed::click-desktop-to-reveal', () => {
            desktopSidebarRow.sensitive = settings.get_boolean('click-desktop-to-reveal');
        });
        window.connect('close-request', () => {
            try { settings.disconnect(desktopRevealSigId); } catch (_) {}
            return false;
        });
        switchGroup.add(desktopSidebarRow);

        switchGroup.add(this._switchRow(settings, 'nudge-new-windows',
            '新开普通窗口自动避让侧栏', '首次打开未最大化窗口若压到侧栏，自动温和居中到右侧剩余区（不阻拦最大化）'));

        switchGroup.add(this._switchRow(settings, 'mru-ordering',
            '按最近使用置顶排序（MRU）', '退回侧栏的旧应用固定飞入顶部第 1 槽位，其余卡片平滑下移'));

        switchGroup.add(this._switchRow(settings, 'auto-arrange-merged',
            '合组时自动防重叠并排', '将后台应用合入当前舞台时，若两窗口高度重叠，自动在侧栏右侧温和左右并排或错位'));

        // ── Panel Behavior ──
        const panelGroup = new Adw.PreferencesGroup({
            title: '侧栏与控制中心',
        });
        page.add(panelGroup);

        panelGroup.add(this._switchRow(settings, 'stage-manager-enabled',
            '启用台前调度', '总开关：关闭后平滑放回所有驻留窗口并暂停侧栏（与控制中心开关同步）'));

        panelGroup.add(this._switchRow(settings, 'show-quick-settings-toggle',
            '在顶部控制中心显示快捷开关', '在 GNOME 右上角快捷设置面板中添加「台前调度」一键开关'));

        panelGroup.add(this._switchRow(settings, 'persistent-mode',
            '常驻显示', '边缘没有窗口遮挡时保持侧栏可见'));

        panelGroup.add(this._switchRow(settings, 'reserve-screen-space',
            '预留屏幕空间', '最大化窗口不遮挡台前调度侧栏（仿 macOS）'));

        panelGroup.add(this._spinRow(settings, 'hide-delay',
            '隐藏延迟', '鼠标离开后多少毫秒隐藏侧栏',
            100, 2000, 50));

        panelGroup.add(this._spinRow(settings, 'scroll-speed',
            '滚动速度', '1 为最慢，20 为最快',
            1, 20, 1));

        panelGroup.add(this._spinRow(settings, 'max-recent-groups',
            '最大分组数量', '侧栏最多显示的最近应用分组数',
            3, 12, 1));

        // ── Secondary / Linked Companion Windows ──
        const companionGroup = new Adw.PreferencesGroup({
            title: '二级与联动窗口（打开时不踢走主窗）',
            description: '默认放行文件管理器空格预览（Sushi）、同进程子窗及扩展设置窗；下方可按需追加自定义规则（切去别的应用时会随主窗一起收纳，关闭后自动解绑）',
        });
        page.add(companionGroup);

        companionGroup.add(this._switchRow(settings, 'keep-secondary-windows-on-stage',
            '二级 / 联动窗口保持与主窗同台', '开启后，预览浮层与联动二级窗口打开时不会把当前主窗口推入侧栏'));

        const addRuleRow = new Adw.EntryRow({
            title: '输入「主应用 -> 子应用」或单个「子应用 ID」（如 org.gnome.Nautilus -> org.gnome.Loupe）',
            show_apply_button: true,
        });
        addRuleRow.sensitive = settings.get_boolean('keep-secondary-windows-on-stage');
        const addRuleEntry = () => {
            const raw = addRuleRow.get_text().trim();
            if (!raw) return;
            const cur = settings.get_strv('companion-rules') ?? [];
            if (!cur.some(x => x.trim().toLowerCase() === raw.toLowerCase())) {
                settings.set_strv('companion-rules', [...cur, raw]);
            }
            addRuleRow.set_text('');
        };
        addRuleRow.connect('apply', addRuleEntry);
        addRuleRow.connect('entry-activated', addRuleEntry);
        companionGroup.add(addRuleRow);

        let companionRows = [];
        const rebuildCompanionRows = () => {
            companionRows.forEach(r => {
                try { companionGroup.remove(r); } catch (_) {}
            });
            companionRows = [];
            const enabled = settings.get_boolean('keep-secondary-windows-on-stage');
            const list = settings.get_strv('companion-rules') ?? [];
            if (list.length === 0) {
                const emptyRow = new Adw.ActionRow({
                    title: '暂无自定义联动规则（已启用内置智能识别）',
                    subtitle: '内置已自动覆盖文件管理器空格预览（Sushi）、同进程二级窗与扩展设置窗',
                });
                emptyRow.set_sensitive(false);
                companionGroup.add(emptyRow);
                companionRows.push(emptyRow);
                return;
            }
            list.forEach(ruleText => {
                const isPair = /(?:->|=>|→)/.test(ruleText);
                const row = new Adw.ActionRow({
                    title: ruleText,
                    subtitle: isPair
                        ? '定向联动：仅在左侧主应用位于舞台时打开右侧应用自动同台'
                        : '通用伴随：在任意主应用前打开时自动临时合组同台',
                });
                row.set_sensitive(enabled);
                const rmBtn = new Gtk.Button({
                    icon_name: 'user-trash-symbolic',
                    tooltip_text: '删除规则',
                    valign: Gtk.Align.CENTER,
                    css_classes: ['flat', 'destructive-action'],
                });
                rmBtn.connect('clicked', () => {
                    const cur = settings.get_strv('companion-rules') ?? [];
                    settings.set_strv('companion-rules', cur.filter(x => x !== ruleText));
                });
                row.add_suffix(rmBtn);
                companionGroup.add(row);
                companionRows.push(row);
            });
        };
        rebuildCompanionRows();
        const companionRulesSigId = settings.connect('changed::companion-rules', rebuildCompanionRows);
        const keepSecSigId = settings.connect('changed::keep-secondary-windows-on-stage', () => {
            addRuleRow.sensitive = settings.get_boolean('keep-secondary-windows-on-stage');
            rebuildCompanionRows();
        });
        window.connect('close-request', () => {
            try { settings.disconnect(companionRulesSigId); } catch (_) {}
            try { settings.disconnect(keepSecSigId); } catch (_) {}
            return false;
        });

        // ── Excluded Applications ──
        const excludeGroup = new Adw.PreferencesGroup({
            title: '排除应用（始终留在舞台）',
            description: '名单中的应用永不收进侧栏，切组时保持留在舞台（置顶画中画窗口默认自动排除，也可在侧栏右键菜单一键添加）',
        });
        page.add(excludeGroup);

        const addRow = new Adw.EntryRow({
            title: '输入应用 ID 或 WM_CLASS（如 mpv 或 org.gnome.Calculator.desktop）',
            show_apply_button: true,
        });
        const addEntry = () => {
            const raw = addRow.get_text().trim();
            if (!raw) return;
            const cur = settings.get_strv('excluded-apps') ?? [];
            if (!cur.some(x => x.trim().toLowerCase() === raw.toLowerCase())) {
                settings.set_strv('excluded-apps', [...cur, raw]);
            }
            addRow.set_text('');
        };
        addRow.connect('apply', addEntry);
        addRow.connect('entry-activated', addEntry);
        excludeGroup.add(addRow);

        let excludedRows = [];
        const rebuildExcludedRows = () => {
            excludedRows.forEach(r => {
                try { excludeGroup.remove(r); } catch (_) {}
            });
            excludedRows = [];
            const list = settings.get_strv('excluded-apps') ?? [];
            if (list.length === 0) {
                const emptyRow = new Adw.ActionRow({
                    title: '暂无手动排除的应用',
                    subtitle: '可在上方输入应用 ID，或在台前调度侧栏右键卡片选择「排除此应用」',
                });
                emptyRow.set_sensitive(false);
                excludeGroup.add(emptyRow);
                excludedRows.push(emptyRow);
                return;
            }
            list.forEach(appKey => {
                const row = new Adw.ActionRow({ title: appKey });
                const rmBtn = new Gtk.Button({
                    icon_name: 'user-trash-symbolic',
                    tooltip_text: '移出排除名单',
                    valign: Gtk.Align.CENTER,
                    css_classes: ['flat', 'destructive-action'],
                });
                rmBtn.connect('clicked', () => {
                    const cur = settings.get_strv('excluded-apps') ?? [];
                    settings.set_strv('excluded-apps', cur.filter(x => x !== appKey));
                });
                row.add_suffix(rmBtn);
                excludeGroup.add(row);
                excludedRows.push(row);
            });
        };
        rebuildExcludedRows();
        const excludedSigId = settings.connect('changed::excluded-apps', rebuildExcludedRows);
        window.connect('close-request', () => {
            try { settings.disconnect(excludedSigId); } catch (_) {}
            return false;
        });

        // ── Multi-Monitor ──
        const monitorGroup = new Adw.PreferencesGroup({
            title: '多显示器',
            description: '连接多个屏幕时的显示策略',
        });
        page.add(monitorGroup);

        const multiMonRow = new Adw.ComboRow({
            title: '显示器模式',
            subtitle: '单一侧栏管理所有屏幕，或每块屏幕独立显示',
            model: new Gtk.StringList({ strings: [
                '单侧栏 — 在主屏统一管理所有屏幕',
                '独立侧栏 — 每个屏幕只显示自身窗口',
            ]}),
        });
        const multiMonValues = ['single', 'separate'];
        multiMonRow.selected = multiMonValues.indexOf(settings.get_string('multi-monitor-mode'));
        multiMonRow.connect('notify::selected', () =>
            settings.set_string('multi-monitor-mode', multiMonValues[multiMonRow.selected])
        );
        monitorGroup.add(multiMonRow);
    }

    // ── Page: Animation ──────────────────────────────────────────────────────

    _buildAnimationPage(window, settings) {
        const page = new Adw.PreferencesPage({
            title: '动画',
            icon_name: 'media-playback-start-symbolic',
        });
        window.add(page);

        const animGroup = new Adw.PreferencesGroup({
            title: '动画与透视',
            description: '调整切换动画时长与未激活卡片的 3D 透视外观',
        });
        page.add(animGroup);

        animGroup.add(this._spinRow(settings, 'animation-speed',
            '动画时长倍率', '50 为最快，100 为标准，200 为最慢',
            50, 200, 10));

        animGroup.add(this._spinRow(settings, 'inactive-tilt',
            '未激活卡片透视强度', '本地 3D 梯形透视收窄程度（0 平正，8 仿 macOS，15 最强）',
            0, 15, 1));

        animGroup.add(this._spinRow(settings, 'inactive-scale',
            '未激活卡片缩放', '非当前卡片的缩放百分比（100 为不缩小）',
            70, 100, 1));
    }

    // ── Page: Shortcuts ──────────────────────────────────────────────────────

    _buildShortcutsPage(window, settings) {
        const page = new Adw.PreferencesPage({
            title: '快捷键',
            icon_name: 'input-keyboard-symbolic',
        });
        window.add(page);

        const keysGroup = new Adw.PreferencesGroup({
            title: '键盘快捷键',
            description: '点击「设置」录制快捷键，点击「清除」禁用。',
        });
        page.add(keysGroup);

        [
            { key: 'keybinding-toggle-stage-manager', title: '开启/暂停台前调度', subtitle: '全局一键切换台前调度总开关（与控制中心按钮同步）' },
            { key: 'keybinding-toggle',   title: '显示/隐藏侧栏',   subtitle: '展开或收起台前调度侧栏' },
            { key: 'keybinding-next',      title: '下一个分组',      subtitle: '向后切换轮盘/列表中的分组' },
            { key: 'keybinding-prev',      title: '上一个分组',      subtitle: '向前切换轮盘/列表中的分组' },
            { key: 'keybinding-activate',  title: '激活当前项',      subtitle: '切换到当前选中的居中应用' },
            { key: 'keybinding-close',     title: '关闭当前窗口',    subtitle: '关闭当前居中分组的首个窗口' },
        ].forEach(({ key, title, subtitle }) =>
            keysGroup.add(this._makeKeybindingRow(key, title, subtitle))
        );
    }

    // ── Helpers ───────────────────────────────────────────────────────────────

    _switchRow(settings, key, title, subtitle) {
        const row = new Adw.SwitchRow({ title, subtitle });
        row.active = settings.get_boolean(key);
        row.connect('notify::active', () => settings.set_boolean(key, row.active));
        return row;
    }

    _spinRow(settings, key, title, subtitle, lower, upper, step) {
        const row = new Adw.SpinRow({
            title, subtitle,
            adjustment: new Gtk.Adjustment({
                lower, upper, step_increment: step,
                value: settings.get_int(key),
            }),
        });
        row.connect('notify::value', () => settings.set_int(key, row.value));
        return row;
    }

    _makeKeybindingRow(settingKey, title, subtitle) {
        const row = new Adw.ActionRow({ title, subtitle });

        const accelLabel = new Gtk.ShortcutLabel({
            valign: Gtk.Align.CENTER,
            disabled_text: '未设置',
        });
        const current = this._settings.get_strv(settingKey)[0] ?? '';
        accelLabel.set_accelerator(current);

        const setBtn = new Gtk.Button({
            label: '设置',
            valign: Gtk.Align.CENTER,
            css_classes: ['flat'],
        });

        const clearBtn = new Gtk.Button({
            label: '清除',
            valign: Gtk.Align.CENTER,
            css_classes: ['flat', 'destructive-action'],
        });

        this._settings.connect(`changed::${settingKey}`, () => {
            const val = this._settings.get_strv(settingKey)[0] ?? '';
            accelLabel.set_accelerator(val);
        });

        clearBtn.connect('clicked', () => {
            this._settings.set_strv(settingKey, ['']);
            accelLabel.set_accelerator('');
        });

        setBtn.connect('clicked', () => this._captureKeybinding(settingKey, accelLabel));

        row.add_suffix(accelLabel);
        row.add_suffix(setBtn);
        row.add_suffix(clearBtn);

        return row;
    }

    _captureKeybinding(settingKey, accelLabel) {
        const dialog = new Adw.MessageDialog({
            heading: '设置快捷键',
            body: '请按下要绑定的组合键。\n按 Esc 取消。',
            transient_for: this._window,
            modal: true,
        });
        dialog.add_response('cancel', '取消');

        const hint = new Gtk.Label({
            label: '<span size="large">等待按键\u2026</span>',
            use_markup: true,
            margin_top: 8, margin_bottom: 4,
        });
        dialog.set_extra_child(hint);

        const controller = new Gtk.EventControllerKey();
        dialog.add_controller(controller);

        controller.connect('key-pressed', (_ctrl, keyval, _keycode, state) => {
            if (keyval === Gdk.KEY_Escape) {
                dialog.close();
                return Gdk.EVENT_STOP;
            }

            const modOnly = [
                Gdk.KEY_Control_L, Gdk.KEY_Control_R,
                Gdk.KEY_Shift_L,   Gdk.KEY_Shift_R,
                Gdk.KEY_Alt_L,     Gdk.KEY_Alt_R,
                Gdk.KEY_Super_L,   Gdk.KEY_Super_R,
                Gdk.KEY_Meta_L,    Gdk.KEY_Meta_R,
                Gdk.KEY_Hyper_L,   Gdk.KEY_Hyper_R,
            ];
            if (modOnly.includes(keyval)) return Gdk.EVENT_PROPAGATE;

            const mask  = state & Gtk.accelerator_get_default_mod_mask();
            const accel = Gtk.accelerator_name(keyval, mask);

            if (accel) {
                this._settings.set_strv(settingKey, [accel]);
                accelLabel.set_accelerator(accel);
                hint.set_label(`<span size="large"><b>${accel}</b></span>`);
            }

            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 400, () => {
                dialog.close();
                return GLib.SOURCE_REMOVE;
            });

            return Gdk.EVENT_STOP;
        });

        dialog.present();
    }
}

window.__ModuleLoader__.load({
  id: 'dsh-ego-panel',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useId, useRef, useState, useSyncExternalStore } = React

    const TAB_ID = 'dsh-ego-panel'
    const KIND = 'dsh-ego-panel'
    const PATHS = {
      events: '/dsh-ego-panel/events',
      action: '/dsh-ego-panel/action',
      toolUse: '/dsh-ego-panel/tool-use',
    }

    const TEXT = {
      tabTitle: 'ego 浏览器',
      guideTitle: 'ego 浏览器',
      guideDescription: '助手使用浏览器时，网页会显示在这里。',
      'status.live': '已连接',
      'status.starting': '正在连接',
      'status.connecting': '正在连接',
      'status.reconnecting': '正在重新连接',
      'status.error': '未连接',
      'status.idle': '',
      'status.agent': '助手正在操作',
      unused: '助手使用浏览器时，网页会显示在这里',
      closedTitle: '网页已关闭',
      closedText: '助手再次使用浏览器时，这里会自动显示',
      userTitle: '网页已交给您',
      userText: '可以在这里操作，也可以到 ego 窗口操作，完成后告诉助手继续',
      userAction: '在这里操作',
      takenOverBanner: '完成后告诉助手继续',
      missingTitle: '没有找到 ego lite',
      missingText: '请先安装：https://lite.ego.app/',
      onboardingTitle: 'ego 还没完成首次设置',
      onboardingText: '请在弹出的 ego 窗口里走完引导，再点重新连接',
      adminText: '请关闭本程序后正常双击打开，不要用管理员身份运行',
      otherTitle: '连不上 ego',
      detail: '详情',
      retry: '重新连接',
      reconnecting: '正在重新连接',
      reload: '刷新页面',
      helpButton: '键盘快捷键',
      helpTitle: '键盘快捷键',
      helpClose: '关闭快捷键说明',
      back: '后退',
      forward: '前进',
      addressLabel: '地址栏',
      addressPlaceholder: '输入网址',
      addressGo: '打开网址',
      tabsAria: '网页标签页',
      tabNew: '新建标签页',
      tabClose: '关闭标签页',
      tabCloseAria: '关闭标签页 {title}',
      tabUntitled: '未命名',
      keyboardLabel: '输入到网页的键盘输入',
      frameAlt: '网页实时画面',
      frameAria: '网页实时画面，可点击和输入',
      loading: '正在打开网页…',
      loadingNavigate: '正在打开网页…',
      loadingHistory: '正在跳转…',
      loadingTab: '正在切换标签页…',
      dialogTitle: '网页提示',
      dialogAria: '网页弹出的对话框',
      dialogAccept: '确定',
      dialogCancel: '取消',
      errorNavigate: '打开网址失败',
      errorTab: '标签页操作失败',
      errorDialog: '对话框操作失败',
      errorReload: '刷新失败',
      errorReconnect: '重新连接失败',
      errorTakeOver: '接回网页失败',
      helpAddress: '聚焦地址栏',
      helpReload: '刷新页面',
      helpHistory: '后退 / 前进',
      helpPaste: '粘贴文本到网页',
      helpPageTab: '网页内焦点',
      frameStale: '画面正在更新',
      inputUnresponsive: '网页暂时没有回应',
      inputTargetGone: '刚才的输入可能没有全部送到，请看一下网页',
    }

    // 地址栏提示和快捷键说明都从这里出，只写 Windows 客户端上真实键盘能用的。
    // Ctrl+W、Ctrl+T 会先被客户端外壳拿走（关掉整个侧栏、打开外壳自带的浏览器），所以不写。
    const SHORTCUTS = [
      ['address', 'Ctrl / Cmd + L', TEXT.helpAddress],
      ['reload', 'Ctrl / Cmd + R · F5', TEXT.helpReload],
      ['history', 'Alt + ← / →', TEXT.helpHistory],
      ['paste', 'Ctrl / Cmd + V', TEXT.helpPaste],
      ['pageTab', 'Tab', TEXT.helpPageTab],
    ]
    const SHORTCUTS_TIP = SHORTCUTS.map(([, keys, label]) => `${keys} ${label}`).join('；')
    const NO_TAB_INFO = () => null

    function fill(template, values) {
      return String(template).replace(/\{(\w+)\}/g, (_, key) => String(values[key] ?? ''))
    }

    function apiPath(relative) {
      const clean = String(relative).replace(/^\/+/, '')
      if (typeof document === 'undefined') return `/${clean}`
      try { return new URL(clean, document.baseURI).pathname } catch { return `/${clean}` }
    }

    function messageOf(error) {
      if (!error) return ''
      if (typeof error === 'string') return error
      return error.message || error.name || String(error)
    }

    function keyInputPlacement(rect, clientX, clientY) {
      if (!rect || !(rect.width > 0) || !(rect.height > 0)) return null
      const left = Math.min(Math.max(0, rect.width - 1), Math.max(0, clientX - rect.left))
      const top = Math.min(Math.max(0, rect.height - 1), Math.max(0, clientY - rect.top))
      return { left, top }
    }

    function placeKeyInput(input, body, clientX, clientY, composing) {
      if (!input || composing) return null
      const position = keyInputPlacement(body?.getBoundingClientRect?.(), clientX, clientY)
      if (!position || !input.style) return null
      input.style.left = `${position.left}px`
      input.style.top = `${position.top}px`
      return position
    }

    function EgoMark(props) {
      const size = props.size ?? 24
      return h('svg', {
        width: size, height: size, viewBox: '0 0 36 36', fill: 'none',
        'aria-hidden': true, focusable: false, className: props.className, style: props.style,
      },
        h('rect', { x: 4.5, y: 6.5, width: 27, height: 23, rx: 5.5, fill: 'var(--dsw-alias-brand-primary, #3367f5)' }),
        h('path', { d: 'M4.5 12.2C4.5 9.06 7.05 6.5 10.2 6.5h15.6c3.15 0 5.7 2.56 5.7 5.7v1.55H4.5V12.2Z', fill: 'color-mix(in srgb, var(--dsw-alias-brand-primary, #3367f5) 72%, black)' }),
        h('rect', { x: 7.7, y: 16.1, width: 20.6, height: 10.4, rx: 2.2, fill: 'var(--dsw-alias-bg-base, #ffffff)' }),
        h('path', { d: 'M13.5 18.2 23.1 22l-4.3 1.15-1.8 4.05-3.5-8.99Z', fill: 'color-mix(in srgb, var(--dsw-alias-brand-primary, #3367f5) 72%, black)' }))
    }

    function ReloadIcon() {
      return h('svg', { width: 15, height: 15, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true },
        h('path', { d: 'M13.2 6.2A5.4 5.4 0 1 0 13.4 9.4', stroke: 'currentColor', strokeWidth: 1.35, strokeLinecap: 'round' }),
        h('path', { d: 'M13.3 2.9v3.4H9.9', stroke: 'currentColor', strokeWidth: 1.35, strokeLinecap: 'round', strokeLinejoin: 'round' }))
    }

    function ReconnectIcon() {
      return h('svg', { width: 15, height: 15, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true },
        h('path', { d: 'M6.5 3.6 4.3 5.8a3.1 3.1 0 0 0 0 4.4l1.1 1.1', stroke: 'currentColor', strokeWidth: 1.35, strokeLinecap: 'round' }),
        h('path', { d: 'M9.5 12.4l2.2-2.2a3.1 3.1 0 0 0 0-4.4L10.6 4.7', stroke: 'currentColor', strokeWidth: 1.35, strokeLinecap: 'round' }),
        h('path', { d: 'M6.1 9.9h3.8', stroke: 'currentColor', strokeWidth: 1.35, strokeLinecap: 'round' }))
    }

    function KeyboardIcon() {
      return h('svg', { width: 16, height: 16, viewBox: '0 0 18 18', fill: 'none', 'aria-hidden': true },
        h('rect', { x: 1.5, y: 4, width: 15, height: 10, rx: 2.5, stroke: 'currentColor', strokeWidth: 1.3 }),
        h('path', { d: 'M5 7.2h.01M8 7.2h.01M11 7.2h.01M13.3 7.2h.01M5.5 10.5h7', stroke: 'currentColor', strokeWidth: 1.55, strokeLinecap: 'round' }))
    }

    function BackIcon() {
      return h('svg', { width: 15, height: 15, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true },
        h('path', { d: 'M9.7 3.2 4.9 8l4.8 4.8', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round' }))
    }

    function ForwardIcon() {
      return h('svg', { width: 15, height: 15, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true },
        h('path', { d: 'M6.3 3.2 11.1 8l-4.8 4.8', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round' }))
    }

    function GoIcon() {
      return h('svg', { width: 15, height: 15, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true },
        h('path', { d: 'M3.2 8h8.6M8.2 3.8 12.5 8l-4.3 4.2', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round' }))
    }

    const CSS = `
.gdep-root {
  --gdep-accent: var(--dsw-alias-brand-primary, #3367f5);
  --gdep-ink: var(--dsw-alias-label-primary);
  --gdep-dim: var(--dsw-alias-label-secondary);
  --gdep-tertiary: var(--dsw-alias-label-tertiary);
  --gdep-line: var(--dsw-alias-border-l3, var(--dsw-alias-border-l2, rgba(128,128,128,.28)));
  --gdep-line-soft: var(--dsw-alias-border-l2, rgba(128,128,128,.22));
  --gdep-surface: var(--dsw-alias-bg-layer-1);
  --gdep-hover: var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-2, rgba(128,128,128,.16)));
  position: relative; display: flex; flex: 1 1 auto; flex-direction: column; height: 100%; min-height: 0; min-width: 0; overflow: hidden;
  color: var(--gdep-ink); background: var(--dsw-alias-bg-base);
  font: var(--dsw-font-xxs-12, 12px/1.4 system-ui, sans-serif);
  container-type: inline-size;
}
.gdep-chrome {
  flex: 0 0 auto; display: flex; flex-direction: column; min-width: 0;
  border-bottom: 0.5px solid var(--gdep-line); background: var(--dsw-alias-bg-base);
}
.gdep-row { display: flex; align-items: center; gap: 4px; box-sizing: border-box; height: 38px; min-width: 0; padding: 5px 6px; }
.gdep-row + .gdep-row { border-top: 0.5px solid color-mix(in srgb, var(--gdep-line) 70%, transparent); }
.gdep-brand { display: inline-flex; align-items: center; gap: 6px; flex: 0 0 auto; min-width: 0; font-weight: 600; color: var(--gdep-ink); }
.gdep-brand-name { white-space: nowrap; }
.gdep-spacer { flex: 1 1 auto; min-width: 0; }
.gdep-pagetitle { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--gdep-tertiary); font: var(--dsw-font-xxxs-11, 11px/1.4 system-ui, sans-serif); }
.gdep-status {
  display: inline-flex; align-items: center; gap: 5px; flex: 0 1 auto; min-width: 0; max-width: 100%;
  height: 22px; padding: 0 8px; box-sizing: border-box; border-radius: 999px;
  color: var(--gdep-dim); background: var(--dsw-alias-bg-layer-1); border: 0.5px solid var(--gdep-line);
  font: var(--dsw-font-xxxs-11, 11px/1.4 system-ui, sans-serif);
}
.gdep-status-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.gdep-status.is-agent {
  color: var(--gdep-accent); border-color: color-mix(in srgb, var(--gdep-accent) 38%, transparent);
  background: color-mix(in srgb, var(--gdep-accent) 10%, transparent);
}
.gdep-dot { display: block; flex: 0 0 auto; width: 7px; height: 7px; border-radius: 50%; background: var(--dsw-alias-state-idle-primary, #9aa3ad); }
.gdep-dot.is-live { background: var(--dsw-alias-state-success-primary, #2f9e58); }
.gdep-dot.is-error { background: var(--dsw-alias-state-error-primary, #d93025); }
.gdep-dot.is-starting { background: var(--dsw-alias-state-warn-primary, #d99a1e); }
.gdep-status.is-agent .gdep-dot { background: var(--gdep-accent); }
.gdep-tool {
  display: inline-flex; align-items: center; justify-content: center; flex: 0 0 auto;
  width: 28px; height: 28px; padding: 0; color: var(--gdep-dim); background: transparent;
  border: 0; border-radius: var(--dsw-radius-sm, 6px); cursor: pointer;
}
.gdep-tool:hover:not(:disabled) { color: var(--gdep-ink); background: var(--gdep-hover); }
.gdep-tool:disabled { color: var(--dsw-alias-label-tertiary, var(--gdep-tertiary)); cursor: default; opacity: 0.6; }
.gdep-tool:focus-visible { outline: 1.5px solid var(--gdep-accent); outline-offset: -1px; }
.gdep-nav { display: inline-flex; align-items: center; flex: 0 0 auto; gap: 1px; }
.gdep-address-form { display: flex; align-items: center; flex: 1 1 auto; min-width: 40px; margin: 0; }
.gdep-address {
  display: block; width: 100%; min-width: 0; height: 28px; box-sizing: border-box; padding: 0 9px;
  color: var(--gdep-ink); font: var(--dsw-font-xxs-12, 12px/1.4 system-ui, sans-serif);
  background: var(--dsw-alias-bg-layer-1); border: 0.5px solid var(--gdep-line-soft);
  border-radius: var(--dsw-radius-sm, 6px); outline: none; text-overflow: ellipsis;
}
.gdep-address::placeholder { color: var(--gdep-tertiary); }
.gdep-address:focus { outline: 1px solid var(--dsw-alias-state-business-primary, var(--gdep-accent)); outline-offset: -1px; }
.gdep-address:disabled { opacity: 0.55; }
.gdep-go { background: var(--gdep-accent); color: var(--dsw-alias-bg-base, #fff); }
.gdep-go:hover:not(:disabled) { background: var(--gdep-accent); color: var(--dsw-alias-bg-base, #fff); filter: brightness(1.08); }
.gdep-tabstrip {
  display: flex; align-items: center; gap: 3px; flex: 0 1 auto; min-width: 0; max-width: 46%;
  overflow-x: auto; overflow-y: hidden; scrollbar-width: none;
}
.gdep-tabstrip::-webkit-scrollbar { display: none; }
.gdep-tabitem {
  display: inline-flex; align-items: center; flex: 0 1 auto; min-width: 0; max-width: 168px; height: 26px;
  border-radius: var(--dsw-radius-sm, 6px); color: var(--gdep-dim); border: 0.5px solid transparent;
}
.gdep-tabitem:hover { color: var(--gdep-ink); background: color-mix(in srgb, var(--gdep-hover) 70%, transparent); }
.gdep-tabitem.is-active { color: var(--gdep-ink); background: var(--gdep-surface); border-color: var(--gdep-line); }
.gdep-tab-select {
  display: inline-flex; align-items: center; gap: 5px; flex: 0 1 auto; min-width: 0; height: 25px;
  padding: 0 4px; border: 0; background: transparent; color: inherit; cursor: pointer;
  font: var(--dsw-font-xxxs-11, 11px/1.4 system-ui, sans-serif);
}
.gdep-tab-select:disabled { opacity: 0.55; cursor: default; }
.gdep-tab-label {
  display: inline-flex; align-items: center; justify-content: center; flex: 0 0 auto; min-width: 20px; height: 16px; padding: 0 4px;
  border-radius: 4px; background: color-mix(in srgb, var(--gdep-dim) 12%, transparent); color: var(--gdep-dim);
  font: 10px/1 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}
.gdep-tabitem.is-active .gdep-tab-label { background: color-mix(in srgb, var(--gdep-accent) 14%, transparent); color: var(--gdep-accent); }
.gdep-tab-title { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.gdep-tab-close {
  display: inline-flex; align-items: center; justify-content: center; flex: 0 0 auto; width: 18px; height: 18px; margin: 0 3px 1px 0; padding: 0;
  border: 0; border-radius: 5px; background: transparent; color: var(--gdep-dim); font: 13px/1 system-ui, sans-serif; cursor: pointer;
}
.gdep-tab-close:hover:not(:disabled) { color: var(--gdep-ink); background: var(--gdep-hover); }
.gdep-tab-add {
  display: inline-flex; align-items: center; justify-content: center; flex: 0 0 auto; width: 26px; height: 26px; padding: 0 0 1px;
  border: 0; border-radius: var(--dsw-radius-sm, 6px); background: transparent; color: var(--gdep-dim);
  font: 17px/1 system-ui, sans-serif; cursor: pointer;
}
.gdep-tab-add:hover:not(:disabled) { color: var(--gdep-ink); background: var(--gdep-hover); }
.gdep-tab-add:disabled { opacity: 0.4; cursor: default; }
.gdep-banner {
  flex: 0 0 auto; padding: 5px 10px; color: var(--gdep-ink);
  background: color-mix(in srgb, var(--gdep-accent) 9%, var(--dsw-alias-bg-base));
  border-bottom: 0.5px solid color-mix(in srgb, var(--gdep-accent) 26%, var(--gdep-line));
  font: var(--dsw-font-xxxs-11, 11px/1.45 system-ui, sans-serif);
}
.gdep-alert {
  display: flex; align-items: flex-start; gap: 6px; flex: 0 0 auto; padding: 6px 10px;
  color: var(--dsw-alias-state-error-primary, #d93025);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #d93025) 8%, var(--dsw-alias-bg-base));
  border-bottom: 0.5px solid color-mix(in srgb, var(--dsw-alias-state-error-primary, #d93025) 26%, var(--gdep-line));
  font: var(--dsw-font-xxxs-11, 11px/1.45 system-ui, sans-serif); overflow-wrap: anywhere;
}
.gdep-alert-dot { flex: 0 0 auto; width: 6px; height: 6px; margin-top: 4px; border-radius: 50%; background: currentColor; }
.gdep-stage {
  position: relative; display: flex; flex: 1 1 auto; flex-direction: column; min-height: 0; min-width: 0;
}
.gdep-body {
  position: relative; display: flex; flex: 1 1 auto; align-items: center; justify-content: center;
  min-height: 0; min-width: 0; overflow: hidden; background: var(--dsw-alias-bg-layer-1);
}
.gdep-body.is-interactive { touch-action: none; user-select: none; cursor: default; background: var(--dsw-alias-bg-base); }
.gdep-body:focus-visible { outline: 1.5px solid var(--gdep-accent); outline-offset: -2px; }
.gdep-frame {
  display: block; width: 100%; height: 100%; max-width: 100%; max-height: 100%;
  object-fit: contain; object-position: center top; user-select: none; -webkit-user-drag: none;
  background: var(--dsw-alias-bg-base);
}
.gdep-key-input {
  position: absolute; left: 0; top: 0; width: 1px; height: 1px; padding: 0; margin: 0;
  opacity: 0; border: 0; resize: none; overflow: hidden; pointer-events: none;
}
.gdep-empty {
  display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 10px;
  box-sizing: border-box; width: 100%; max-width: 100%; padding: 24px; text-align: center; overflow-y: auto;
}
.gdep-empty-mark { display: flex; align-items: center; justify-content: center; color: var(--gdep-tertiary); }
.gdep-empty-title { margin: 0; max-width: 100%; color: var(--gdep-ink); font: var(--dsw-font-xs-13, 13px/1.5 system-ui, sans-serif); font-weight: 500; overflow-wrap: anywhere; }
.gdep-empty-text { margin: 0; max-width: 100%; color: var(--gdep-tertiary); font: var(--dsw-font-xxs-12, 12px/1.55 system-ui, sans-serif); overflow-wrap: anywhere; }
.gdep-empty button.gdep-primary {
  display: inline-flex; align-items: center; gap: 6px; height: 30px; padding: 0 12px; border: 0;
  border-radius: var(--dsw-radius-sm, 6px); background: var(--gdep-accent); color: var(--dsw-alias-bg-base, #fff);
  font: var(--dsw-font-xxs-12, 12px/1.4 system-ui, sans-serif); cursor: pointer;
}
.gdep-empty button.gdep-primary:disabled { opacity: 0.6; cursor: default; }
.gdep-empty button.gdep-retry {
  display: inline-flex; align-items: center; gap: 6px; height: 28px; padding: 0 10px; border: 0.5px solid var(--gdep-line);
  border-radius: var(--dsw-radius-sm, 6px); background: var(--dsw-alias-bg-layer-1); color: var(--gdep-ink);
  font: var(--dsw-font-xxs-12, 12px/1.4 system-ui, sans-serif); cursor: pointer;
}
.gdep-empty button.gdep-retry:hover:not(:disabled) { background: var(--gdep-hover); }
.gdep-empty details { width: 100%; max-width: 100%; text-align: left; }
.gdep-empty summary { cursor: pointer; color: var(--gdep-tertiary); font-size: 11px; }
.gdep-error-detail {
  margin: 6px 0 0; padding: 8px; max-height: 180px; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere;
  color: var(--gdep-dim); background: var(--dsw-alias-bg-layer-1); border: 0.5px solid var(--gdep-line);
  border-radius: var(--dsw-radius-sm, 6px); font: 11px/1.5 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}
.gdep-overlay {
  position: absolute; top: 10px; left: 50%; transform: translateX(-50%); z-index: 12; pointer-events: none;
  display: inline-flex; align-items: center; gap: 6px; max-width: calc(100% - 24px); padding: 4px 11px;
  color: var(--gdep-ink); background: var(--dsw-alias-bg-overlay, var(--dsw-alias-bg-layer-2)); border: 0.5px solid var(--gdep-line);
  border-radius: 999px; font: var(--dsw-font-xxxs-11, 11px/1.4 system-ui, sans-serif);
}
.gdep-spinner {
  display: inline-block; box-sizing: border-box; width: 12px; height: 12px; border-radius: 50%;
  border: 1.5px solid currentColor; border-right-color: transparent; animation: gdep-spin .8s linear infinite;
}
@keyframes gdep-spin { to { transform: rotate(360deg); } }
.gdep-dialog-backdrop {
  position: absolute; inset: 0; z-index: 20; display: flex; align-items: center; justify-content: center; padding: 16px;
  background: color-mix(in srgb, var(--dsw-alias-bg-base) 62%, transparent);
}
.gdep-dialog {
  box-sizing: border-box; display: flex; flex-direction: column; gap: 10px; width: min(360px, 100%); max-height: 100%;
  padding: 16px; overflow: auto; color: var(--gdep-ink); background: var(--dsw-alias-bg-base);
  border: 0.5px solid var(--gdep-line); border-radius: 10px; box-shadow: 0 8px 28px -12px rgba(0,0,0,.45);
}
.gdep-dialog-title { margin: 0; font: var(--dsw-font-xs-13, 13px/1.5 system-ui, sans-serif); font-weight: 600; }
.gdep-dialog-message { margin: 0; color: var(--gdep-dim); font: var(--dsw-font-xxs-12, 12px/1.6 system-ui, sans-serif); white-space: pre-wrap; overflow-wrap: anywhere; }
.gdep-dialog-input {
  width: 100%; height: 30px; box-sizing: border-box; padding: 0 8px; color: var(--gdep-ink);
  background: var(--dsw-alias-bg-layer-1); border: 0.5px solid var(--gdep-line-soft);
  border-radius: var(--dsw-radius-sm, 6px); font: var(--dsw-font-xxs-12, 12px/1.4 system-ui, sans-serif); outline: none;
}
.gdep-dialog-input:focus { outline: 1px solid var(--gdep-accent); outline-offset: -1px; }
.gdep-dialog-actions { display: flex; justify-content: flex-end; gap: 8px; }
.gdep-dialog-button {
  height: 28px; padding: 0 12px; border: 0.5px solid var(--gdep-line); border-radius: var(--dsw-radius-sm, 6px);
  background: var(--dsw-alias-bg-layer-1); color: var(--gdep-ink); font: var(--dsw-font-xxs-12, 12px/1.4 system-ui, sans-serif); cursor: pointer;
}
.gdep-dialog-button.is-primary { border-color: transparent; background: var(--gdep-accent); color: var(--dsw-alias-bg-base, #fff); }
.gdep-dialog-button:disabled { opacity: .55; cursor: default; }
.gdep-help-layer { position: absolute; inset: 0; z-index: 25; display: flex; align-items: center; justify-content: center; padding: 16px; }
.gdep-help-backdrop { position: absolute; inset: 0; background: color-mix(in srgb, var(--dsw-alias-bg-base) 55%, transparent); }
.gdep-help {
  position: relative; box-sizing: border-box; width: min(360px, 100%); max-height: 100%; overflow: auto; padding: 14px 16px;
  color: var(--gdep-ink); background: var(--dsw-alias-bg-base); border: 0.5px solid var(--gdep-line);
  border-radius: 10px; box-shadow: 0 8px 28px -12px rgba(0,0,0,.45);
}
.gdep-help-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 8px; }
.gdep-help-title { margin: 0; font: var(--dsw-font-xs-13, 13px/1.5 system-ui, sans-serif); font-weight: 600; }
.gdep-help-close { width: 26px; height: 26px; border: 0; border-radius: 6px; background: transparent; color: var(--gdep-dim); font-size: 16px; cursor: pointer; }
.gdep-help-close:hover { color: var(--gdep-ink); background: var(--gdep-hover); }
.gdep-help-row { display: flex; justify-content: space-between; gap: 12px; padding: 5px 0; font: var(--dsw-font-xxs-12, 12px/1.5 system-ui, sans-serif); }
.gdep-help-label { color: var(--gdep-dim); }
.gdep-help-key { color: var(--gdep-tertiary); text-align: right; }
@media (prefers-reduced-motion: reduce) {
  .gdep-spinner { animation: none; }
}
@container (max-width: 560px) {
  .gdep-pagetitle { display: none; }
  .gdep-tabstrip { max-width: 38%; }
}
@container (max-width: 430px) {
  .gdep-brand-name { display: none; }
  .gdep-tabstrip { max-width: 30%; }
  .gdep-row { gap: 3px; padding-left: 4px; padding-right: 4px; }
}
@container (max-width: 330px) {
  .gdep-status-label { display: none; }
  .gdep-status { padding: 0 6px; }
  .gdep-tab-title { display: none; }
}
`

    function createLiveClient(initialSessionId, options = {}) {
      const inputResponseTimeoutMs = Number(options?.inputResponseTimeoutMs) > 0 ? Number(options.inputResponseTimeoutMs) : 10000
      const inputNoticeTimeoutMs = Number(options?.inputNoticeTimeoutMs) > 0 ? Number(options.inputNoticeTimeoutMs) : 6000
      let sessionId = typeof initialSessionId === 'string' && initialSessionId.trim() ? initialSessionId.trim() : null
      let snapshot = {
        stream: 'idle', streamError: null, used: false, mapped: false, phase: 'idle', error: null,
        state: null, frame: null, dialog: null, activity: null,
        inputUnresponsive: false, inputNotice: null,
      }
      const listeners = new Set()
      let controller = null
      let retryTimer = null
      let generation = 0
      let disposed = false
      let inputQueue = []
      let inputTimer = null
      let inputInFlight = false
      let inputWatchdog = null
      let inputNoticeTimer = null
      let activeBatch = null
      let activeAbort = null
      let activeRelease = null

      const emit = (patch) => {
        snapshot = { ...snapshot, ...patch }
        for (const listener of [...listeners]) listener()
      }
      function clearInputNotice() {
        if (inputNoticeTimer) { clearTimeout(inputNoticeTimer); inputNoticeTimer = null }
        if (snapshot.inputNotice) emit({ inputNotice: null })
      }
      function showInputNotice(text) {
        if (inputNoticeTimer) { clearTimeout(inputNoticeTimer); inputNoticeTimer = null }
        emit({ inputNotice: text })
        inputNoticeTimer = setTimeout(() => {
          inputNoticeTimer = null
          if (!disposed && snapshot.inputNotice) emit({ inputNotice: null })
        }, inputNoticeTimeoutMs)
        inputNoticeTimer.unref?.()
      }
      function noisyLoss(event) {
        return Boolean(event) && (event.kind === 'keyDown' || event.kind === 'mouseDown' || event.kind === 'insertText' || event.kind === 'wheel')
      }
      // 丢掉旧 viewId 的待发输入并中止在等的请求；同一 viewId 后面排队的也丢掉，不重发。
      function dropInput(keepViewId = null, notify = true) {
        const dropped = []
        if (activeBatch && activeBatch.viewId !== keepViewId) {
          for (const entry of activeBatch.entries) { if (entry.event) dropped.push({ viewId: activeBatch.viewId, event: entry.event }) }
          const abort = activeAbort
          activeBatch = null
          activeAbort = null
          try { abort?.abort() } catch { /* ignore */ }
        }
        if (activeRelease && activeRelease.viewId !== keepViewId) {
          const abort = activeRelease.abort
          activeRelease = null
          try { abort?.abort() } catch { /* ignore */ }
        }
        const kept = []
        for (const entry of inputQueue) {
          if (entry.viewId === keepViewId) { kept.push(entry); continue }
          if (entry.event) dropped.push({ viewId: entry.viewId, event: entry.event })
        }
        const current = currentViewId()
        if (current && dropped.some((item) => item.viewId === current)) kept.push({ release: true, viewId: current })
        inputQueue = kept
        if (notify && dropped.some((item) => noisyLoss(item.event))) showInputNotice(TEXT.inputTargetGone)
      }
      function frameFrom(message) {
        if (!message || typeof message.data !== 'string') return null
        return {
          viewId: typeof message.viewId === 'string' ? message.viewId : null,
          seq: message.seq,
          dataUrl: `data:image/jpeg;base64,${message.data}`,
          width: message.width,
          height: message.height,
          ts: message.ts,
        }
      }
      function viewIdOf(state) { return typeof state?.viewId === 'string' && state.viewId ? state.viewId : null }
      function handleState(nextState, patch) {
        const oldView = viewIdOf(snapshot.state)
        const newView = viewIdOf(nextState)
        emit({ ...patch, state: nextState })
        if (oldView !== newView) dropInput(newView, true)
      }
      function applyMessage(message) {
        if (!message || typeof message !== 'object') return
        if (message.type === 'session') {
          const phase = message.phase || snapshot.phase
          const error = message.error || null
          const frame = message.frame ? frameFrom(message.frame) : null
          const state = message.state || null
          const oldView = viewIdOf(snapshot.state)
          const newView = viewIdOf(state)
          emit({
            used: message.used === true, mapped: message.mapped === true, error,
            activity: message.activity && typeof message.activity === 'object' ? message.activity : null,
            phase, state, frame,
            dialog: message.dialog || null,
          })
          if (oldView !== newView || phase !== 'live' || error) dropInput(newView, true)
          if (phase === 'live' && !error) scheduleFlush(0)
          return
        }
        if (message.type === 'snapshot') {
          const state = message.state || null
          const oldView = viewIdOf(snapshot.state)
          const newView = viewIdOf(state)
          emit({
            phase: message.phase || 'idle', error: message.error || null,
            state, frame: frameFrom(message.frame), dialog: message.dialog || null,
          })
          if (oldView !== newView) dropInput(newView, true)
          return
        }
        if (message.type === 'status') {
          const error = message.error || null
          const phase = message.phase || snapshot.phase
          const nextState = message.state !== undefined ? message.state : snapshot.state
          const oldView = viewIdOf(snapshot.state)
          const newView = viewIdOf(nextState)
          emit({
            phase, error,
            ...(message.state !== undefined ? { state: message.state } : {}),
            ...(phase !== 'live' || error ? { dialog: null } : {}),
            ...(phase === 'error' ? { frame: null } : {}),
          })
          if (oldView !== newView || phase === 'error' || error) dropInput(null, true)
          if (phase === 'live' && !error) scheduleFlush(0)
          return
        }
        if (message.type === 'error') { emit({ error: message.error || null }); return }
        if (message.type === 'activity') {
          emit({ activity: message.activity && typeof message.activity === 'object' ? message.activity : null })
          return
        }
        if (message.type === 'state') {
          const state = message.state || null
          const oldView = viewIdOf(snapshot.state)
          const newView = viewIdOf(state)
          const keepDialog = snapshot.dialog && (!snapshot.dialog.viewId || snapshot.dialog.viewId === newView) ? snapshot.dialog : null
          emit({
            state,
            dialog: state?.notice ? null : keepDialog,
            ...(state?.notice ? { frame: null } : {}),
          })
          if (oldView !== newView) dropInput(newView, true)
          return
        }
        if (message.type === 'frame') {
          if (snapshot.state?.notice || snapshot.error) return
          const frame = frameFrom(message)
          if (frame) emit({ frame })
          return
        }
        if (message.type === 'dialog') {
          const dialog = message.dialog || null
          const currentView = viewIdOf(snapshot.state)
          if (dialog && dialog.viewId && currentView && dialog.viewId !== currentView) return
          emit({ dialog })
          return
        }
      }

      function stop() {
        generation += 1
        if (controller) { try { controller.abort() } catch { /* ignore */ } controller = null }
        if (retryTimer) { clearTimeout(retryTimer); retryTimer = null }
        if (!disposed) emit({ stream: 'idle' })
      }
      function scheduleRetry() {
        if (disposed || listeners.size === 0 || retryTimer) return
        retryTimer = setTimeout(() => { retryTimer = null; void connect() }, 1000)
      }
      async function connect() {
        if (disposed || listeners.size === 0) return
        if (controller) { try { controller.abort() } catch { /* ignore */ } controller = null }
        if (retryTimer) { clearTimeout(retryTimer); retryTimer = null }
        const mine = ++generation
        const ctrl = new AbortController()
        controller = ctrl
        emit({ stream: snapshot.stream === 'idle' ? 'connecting' : 'reconnecting', streamError: null })
        let response
        try {
          const query = sessionId ? `?session=${encodeURIComponent(sessionId)}` : ''
          response = await fetch(apiPath(PATHS.events) + query, {
            signal: ctrl.signal, cache: 'no-store', headers: { accept: 'application/x-ndjson' },
          })
        } catch {
          if (ctrl.signal.aborted || mine !== generation) return
          emit({ stream: 'reconnecting', streamError: '连不上本机服务，请稍后重试。' })
          dropInput(null, true)
          scheduleRetry()
          return
        }
        if (mine !== generation) return
        if (!response.ok || !response.body) {
          emit({ stream: 'reconnecting', streamError: `本机服务暂时没有回应（${response.status}）。` })
          dropInput(null, true)
          scheduleRetry()
          return
        }
        emit({ stream: 'open', streamError: null })
        const reader = response.body.getReader()
        const decoder = new TextDecoder()
        let buffer = ''
        try {
          for (;;) {
            const { value, done } = await reader.read()
            if (done) break
            buffer += decoder.decode(value, { stream: true })
            let index
            while ((index = buffer.indexOf('\n')) >= 0) {
              const line = buffer.slice(0, index)
              buffer = buffer.slice(index + 1)
              if (!line.trim()) continue
              let message
              try { message = JSON.parse(line) } catch { continue }
              if (mine !== generation) return
              applyMessage(message)
            }
          }
        } catch {
          if (ctrl.signal.aborted || mine !== generation) return
          emit({ stream: 'reconnecting', streamError: '和本机服务的连接断开了。' })
          dropInput(null, true)
        }
        if (mine !== generation) return
        if (controller === ctrl) controller = null
        emit({ stream: 'reconnecting' })
        dropInput(null, true)
        scheduleRetry()
      }

      async function postAction(payload, init = {}) {
        let response
        try {
          response = await fetch(apiPath(PATHS.action), {
            method: 'POST', cache: 'no-store',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(sessionId && payload && payload.sessionId === undefined ? { ...payload, sessionId } : payload),
            ...(init.signal ? { signal: init.signal } : {}),
          })
        } catch (caught) {
          if (caught && caught.name === 'AbortError') throw caught
          throw new Error('连不上本机服务，请稍后重试。')
        }
        let body = null
        try { body = await response.json() } catch { /* ignore */ }
        if (!response.ok || body?.ok === false) {
          const error = new Error(body?.error || `请求失败（${response.status}）。`)
          if (body && typeof body.code === 'string') error.code = body.code
          if (body && body.incomplete === true) error.incomplete = true
          throw error
        }
        return body
      }
      async function requestAction(action) { return await postAction({ action }) }
      async function reloadPage() { return await requestAction('reload') }
      async function takeOver() { return await requestAction('take_over') }
      async function command(name, args = {}) {
        const body = await postAction({ action: 'command', command: name, args })
        return body?.result
      }
      function currentViewId() { return viewIdOf(snapshot.state) }
      function scheduleFlush(delay) {
        if (inputTimer !== null || inputInFlight || disposed) return
        inputTimer = setTimeout(() => { inputTimer = null; void flushInput() }, delay)
      }
      function dropBatchAndView(batch, batchView, batchEntries) {
        if (activeBatch !== batch) return
        const dropped = batchEntries.map((entry) => entry.event)
        const remaining = []
        for (const entry of inputQueue) {
          if (entry.viewId === batchView) { if (entry.event) dropped.push(entry.event); continue }
          remaining.push(entry)
        }
        if (dropped.length > 0 && currentViewId() === batchView) remaining.push({ release: true, viewId: batchView })
        inputQueue = remaining
        if (dropped.some(noisyLoss)) showInputNotice(TEXT.inputTargetGone)
      }
      async function flushInput() {
        if (inputInFlight || disposed) return
        if (snapshot.stream !== 'open') return
        inputInFlight = true
        try {
          while (!disposed && inputQueue.length > 0) {
            if (snapshot.stream !== 'open') break
            const head = inputQueue[0]
            if (head.release) {
              inputQueue.shift()
              const abort = new AbortController()
              const release = { viewId: head.viewId, abort }
              activeRelease = release
              try { await postAction({ action: 'release_all' }, { signal: abort.signal }) } catch { /* aborted or leaving */ }
              finally { if (activeRelease === release) activeRelease = null }
              continue
            }
            if (snapshot.phase !== 'live' || !head.viewId || head.viewId !== currentViewId()) break
            const batchView = head.viewId
            const batchEntries = []
            while (inputQueue.length > 0 && batchEntries.length < 256 && !inputQueue[0].release && inputQueue[0].viewId === batchView) {
              batchEntries.push(inputQueue.shift())
            }
            const events = batchEntries.map((entry) => entry.event)
            const batch = { viewId: batchView, entries: batchEntries }
            const abort = new AbortController()
            activeBatch = batch
            activeAbort = abort
            if (inputResponseTimeoutMs > 0) {
              inputWatchdog = setTimeout(() => {
                inputWatchdog = null
                if (!disposed) emit({ inputUnresponsive: true })
              }, inputResponseTimeoutMs)
              inputWatchdog.unref?.()
            }
            try {
              await postAction({ action: 'input', viewId: batchView, events }, { signal: abort.signal })
              if (activeBatch === batch) clearInputNotice()
            } catch {
              if (activeBatch === batch) dropBatchAndView(batch, batchView, batchEntries)
            } finally {
              if (activeBatch === batch) { activeBatch = null; activeAbort = null }
              if (inputWatchdog) { clearTimeout(inputWatchdog); inputWatchdog = null }
              if (snapshot.inputUnresponsive) emit({ inputUnresponsive: false })
            }
          }
        } finally {
          inputInFlight = false
          if (!disposed && inputQueue.length > 0 && snapshot.stream === 'open' && snapshot.phase === 'live') scheduleFlush(12)
        }
      }
      function sendInput(events, viewIdOverride) {
        if (disposed || !Array.isArray(events) || events.length === 0) return
        if (snapshot.stream !== 'open' || snapshot.phase !== 'live') return
        const viewId = viewIdOverride ?? currentViewId()
        if (!viewId) return
        if (viewId !== currentViewId()) {
          if (events.some(noisyLoss)) showInputNotice(TEXT.inputTargetGone)
          return
        }
        for (const event of events) {
          if (!event || typeof event !== 'object') continue
          const stamped = { ...event, viewId }
          if (event.kind === 'mouseMove') {
            const last = inputQueue[inputQueue.length - 1]
            if (last && !last.release && last.event.kind === 'mouseMove' && last.viewId === viewId) {
              last.event = stamped
              continue
            }
          }
          inputQueue.push({ event: stamped, viewId })
        }
        scheduleFlush(12)
      }
      function releaseAll() {
        if (disposed || snapshot.stream !== 'open') return
        inputQueue.push({ release: true, viewId: currentViewId() })
        scheduleFlush(0)
      }
      function reportInputLost() {
        if (!disposed) showInputNotice(TEXT.inputTargetGone)
      }
      function clearDialog(id) {
        if (!snapshot.dialog) return
        if (id !== undefined && id !== null && snapshot.dialog.id !== id) return
        emit({ dialog: null })
      }
      async function reconnect() {
        dropInput(null, true)
        if (retryTimer) { clearTimeout(retryTimer); retryTimer = null }
        await requestAction('reconnect')
        if (disposed || listeners.size === 0) return
        void connect()
      }
      function subscribe(listener) {
        listeners.add(listener)
        if (listeners.size === 1) void connect()
        return () => {
          listeners.delete(listener)
          if (listeners.size === 0) stop()
        }
      }
      function getSnapshot() { return snapshot }
      function dispose() {
        disposed = true
        stop()
        if (inputTimer !== null) { clearTimeout(inputTimer); inputTimer = null }
        if (inputWatchdog !== null) { clearTimeout(inputWatchdog); inputWatchdog = null }
        if (inputNoticeTimer !== null) { clearTimeout(inputNoticeTimer); inputNoticeTimer = null }
        try { activeAbort?.abort() } catch { /* ignore */ }
        try { activeRelease?.abort?.abort() } catch { /* ignore */ }
        activeBatch = null
        activeAbort = null
        activeRelease = null
        inputQueue = []
        listeners.clear()
      }
      return { subscribe, getSnapshot, reloadPage, reconnect, command, sendInput, releaseAll, reportInputLost, takeOver, dispose, currentViewId, clearDialog }
    }

    function sameViewFrame(state, frame) {
      const viewId = typeof state?.viewId === 'string' && state.viewId ? state.viewId : null
      const frameViewId = typeof frame?.viewId === 'string' && frame.viewId ? frame.viewId : null
      return Boolean(frame?.dataUrl) && Boolean(viewId) && frameViewId === viewId
    }

    function deriveStatus(snap) {
      if (snap.stream !== 'open') {
        if (snap.stream === 'idle') return 'idle'
        return snap.stream === 'connecting' ? 'connecting' : 'reconnecting'
      }
      if (snap.phase === 'live') return 'live'
      if (snap.phase === 'error' || snap.error) return 'error'
      // 没认出空间时没有在连接任何网页，状态留空；与服务连接中断仍走上面的重连提示。
      if (!snap.mapped) return 'idle'
      return 'starting'
    }

    function panelError(snap) {
      return snap.error || (snap.streamError && snap.stream !== 'open' && snap.phase !== 'live'
        ? { kind: 'other', message: snap.streamError } : null)
    }

    function eventModifiers(event) {
      return (event.altKey ? 1 : 0) | (event.ctrlKey ? 2 : 0) | (event.metaKey ? 4 : 0) | (event.shiftKey ? 8 : 0)
    }

    function eventButtons(event) {
      return Number(event.buttons) & 7
    }

    function pointerButtonName(button) {
      if (button === 1) return 'middle'
      if (button === 2) return 'right'
      if (button === 3) return 'back'
      if (button === 4) return 'forward'
      return 'left'
    }


    function normalizeAddress(input) {
      const value = String(input || '').trim()
      if (!value) return ''
      if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value)) return value
      if (/^localhost(:\d+)?(\/.*)?$/i.test(value) || /^\d{1,3}(\.\d{1,3}){3}(:\d+)?(\/.*)?$/.test(value)) {
        return `http://${value}`
      }
      return `https://${value}`
    }

    function tabOrder(a, b) {
      const left = /^p(\d+)$/.exec(a.label || '')
      const right = /^p(\d+)$/.exec(b.label || '')
      if (left && right) return Number(left[1]) - Number(right[1])
      return String(a.label || '').localeCompare(String(b.label || ''))
    }

    // 律师切标签或关掉当前标签后，等新网页的输入框出来再给一次焦点。只记律师自己点的那次，助手切标签不会给。
    function createFocusWaiter() {
      let want = null
      return {
        begin({ fromView, label = null, anchors = [] }) { want = { fromView, label, anchors, targetView: null, answered: false } },
        cancel() { want = null },
        answered() { if (want) want.answered = true },
        startedFrom(element) { return Boolean(want?.anchors.includes(element)) },
        waiting() { return want !== null },
        // 返回 true 表示现在给焦点；命令返回和新状态谁先到都可以。
        check({ viewId, selected, ready, movedAway, dialogOpen }) {
          if (!want) return false
          if (movedAway) { want = null; return false }
          if (!viewId || viewId === want.fromView) return false
          if (dialogOpen) { want = null; return false }
          if (want.targetView === null) {
            if (want.label !== null && selected !== want.label) {
              if (want.answered) want = null
              return false
            }
            want.targetView = viewId
          } else if (viewId !== want.targetView) {
            want = null
            return false
          }
          if (!ready) return false
          want = null
          return true
        },
      }
    }

    function EgoPanel(props) {
      const live = props.live
      const snap = useSyncExternalStore(live.subscribe, live.getSnapshot, live.getSnapshot)
      const [, setBusyVersion] = useState(0)
      const [actionError, setActionError] = useState(null)
      const [addressDraft, setAddressDraft] = useState('')
      const [addressEditing, setAddressEditing] = useState(false)
      const [dialogInput, setDialogInput] = useState('')
      const [helpOpen, setHelpOpen] = useState(false)
      const mountedRef = useRef(true)
      const snapRef = useRef(snap)
      snapRef.current = snap
      const bodyRef = useRef(null)
      const keyInputRef = useRef(null)
      const addressInputRef = useRef(null)
      const dialogInputRef = useRef(null)
      const dialogAcceptRef = useRef(null)
      const helpCloseRef = useRef(null)
      const dragRef = useRef(null)
      const lastClickRef = useRef(null)
      const frameRef = useRef(null)
      const infoRef = useRef(null)
      const interactiveRef = useRef(false)
      const composingRef = useRef(false)
      const compositionViewRef = useRef(null)
      const dialogActionRef = useRef(null)
      const busyRef = useRef(new Set())
      const viewBusyRef = useRef(new Map())
      const focusWaiterRef = useRef(null)
      if (!focusWaiterRef.current) focusWaiterRef.current = createFocusWaiter()
      const focusWaiter = focusWaiterRef.current
      const rootRef = useRef(null)
      const BUSY_PRIORITY = ['reconnect', 'takeover', 'dialog', 'tab', 'navigate', 'history', 'reload']
      const NAV_BUSY_TAGS = new Set(['navigate', 'history', 'reload'])
      const bumpBusy = () => { if (mountedRef.current) setBusyVersion((value) => value + 1) }
      const startBusy = (tag, viewId = null) => {
        if (NAV_BUSY_TAGS.has(tag)) {
          const key = viewId || live.currentViewId()
          if (!key) return
          let set = viewBusyRef.current.get(key)
          if (!set) { set = new Set(); viewBusyRef.current.set(key, set) }
          set.add(tag)
        } else {
          busyRef.current.add(tag)
        }
        bumpBusy()
      }
      const finishBusy = (tag, viewId = null) => {
        if (NAV_BUSY_TAGS.has(tag)) {
          const key = viewId || live.currentViewId()
          const set = key ? viewBusyRef.current.get(key) : null
          if (set) {
            set.delete(tag)
            if (set.size === 0) viewBusyRef.current.delete(key)
          }
        } else {
          busyRef.current.delete(tag)
        }
        bumpBusy()
      }
      const globalBusyTag = () => BUSY_PRIORITY.find((tag) => busyRef.current.has(tag)) || null
      const viewBusyTag = (viewId) => {
        if (!viewId) return null
        const set = viewBusyRef.current.get(viewId)
        if (!set || set.size === 0) return null
        return BUSY_PRIORITY.find((tag) => set.has(tag)) || null
      }
      const navBlockedNow = () => globalBusyTag() !== null
        || viewBusyTag(live.currentViewId()) !== null
        || snapRef.current?.state?.navigateBusy === true
      // 刷新按钮、F5、Ctrl+R 用同一个判断，读的是最新状态。
      const canReloadNow = () => {
        const now = live.getSnapshot()
        return !navBlockedNow() && now.state?.navigateBusy !== true && deriveStatus(now) === 'live' && !panelError(now) && !now.state?.notice
      }
      const tabBlockedNow = () => busyRef.current.has('tab') || busyRef.current.has('takeover') || busyRef.current.has('dialog') || busyRef.current.has('reconnect')
      const sameViewNoTabOp = (viewAtStart) => live.currentViewId() === viewAtStart && !busyRef.current.has('tab')
      const dialogTitleId = useId()
      const dialogDescId = useId()

      const releaseAllPressed = () => {
        try { live.releaseAll() } catch { /* ignore */ }
      }

      useEffect(() => () => {
        releaseAllPressed()
        composingRef.current = false
        compositionViewRef.current = null
        mountedRef.current = false
      }, [])
      useEffect(() => {
        if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined
        const onBlur = () => releaseAllPressed()
        // 等新网页期间又按了鼠标，就以那一下为准，不再给焦点。
        const onPointer = () => focusWaiter.cancel()
        window.addEventListener('blur', onBlur)
        window.addEventListener('pointerdown', onPointer, true)
        return () => {
          window.removeEventListener('blur', onBlur)
          window.removeEventListener('pointerdown', onPointer, true)
        }
      }, [])
      useEffect(() => () => focusWaiter.cancel(), [live])
      useEffect(() => {
        if (!actionError) return undefined
        const timer = setTimeout(() => { if (mountedRef.current) setActionError(null) }, 6000)
        return () => clearTimeout(timer)
      }, [actionError])
      useEffect(() => {
        if (!helpOpen) return undefined
        const timer = setTimeout(() => {
          try { helpCloseRef.current?.focus() } catch { /* ignore */ }
        }, 0)
        return () => clearTimeout(timer)
      }, [helpOpen])

      const status = deriveStatus(snap)
      const info = snap.state?.info || null
      const tabs = [...(snap.state?.tabs || [])].sort(tabOrder)
      const title = info?.title || ''
      const url = info?.url || ''
      const selected = snap.state?.selected || ''
      const history = snap.state?.history || { canGoBack: false, canGoForward: false }
      const stateViewId = typeof snap.state?.viewId === 'string' ? snap.state.viewId : null
      const globalBusy = globalBusyTag()
      const localViewBusy = viewBusyTag(stateViewId)
      const tabBusyState = snap.state?.navigateBusy === true
      const busy = globalBusy || localViewBusy || (tabBusyState ? 'navigate' : null)
      const dialogBlocked = busyRef.current.has('dialog') || busyRef.current.has('reconnect') || busyRef.current.has('takeover') || busyRef.current.has('tab')
      const dialog = snap.dialog && (!snap.dialog.viewId || !stateViewId || snap.dialog.viewId === stateViewId) ? snap.dialog : null
      const notice = snap.state?.notice || null
      const takenOver = snap.state?.takenOver === true && !notice
      const error = panelError(snap)
      const activity = snap.activity && typeof snap.activity === 'object' ? snap.activity : null
      const agentActive = !!activity
      // 只有同一 viewId 的状态和画面才可操作；不一致时显示正在打开网页，不显示旧画面。
      const hasFrame = sameViewFrame(snap.state, snap.frame) && !notice && !error
      const liveNow = status === 'live' && !error && !notice
      const used = snap.used || snap.mapped || !!snap.state
      const interactive = liveNow && hasFrame && !dialog
      const busyNavigation = busy === 'navigate' || busy === 'history' || busy === 'tab'
      const busyLabel = busy === 'navigate' ? TEXT.loadingNavigate
        : busy === 'history' ? TEXT.loadingHistory
          : busy === 'tab' ? TEXT.loadingTab : ''
      const statusTone = status === 'live' ? 'is-live' : status === 'error' ? 'is-error' : 'is-starting'

      frameRef.current = snap.frame
      infoRef.current = info
      interactiveRef.current = interactive

      useEffect(() => {
        if (!hasFrame) composingRef.current = false
      }, [hasFrame])

      useEffect(() => {
        if (dialog?.id) releaseAllPressed()
      }, [dialog?.id])

      useEffect(() => {
        if (!addressEditing) setAddressDraft(url)
      }, [url, addressEditing])

      useEffect(() => {
        if (!dialog) return undefined
        setHelpOpen(false)
        setDialogInput(dialog.defaultPrompt || '')
        try {
          if (document.activeElement === keyInputRef.current) keyInputRef.current.blur()
        } catch { /* ignore */ }
        const timer = setTimeout(() => {
          if (dialog.type === 'prompt' && dialogInputRef.current) dialogInputRef.current.focus()
          else if (dialogAcceptRef.current) dialogAcceptRef.current.focus()
        }, 0)
        return () => clearTimeout(timer)
      }, [dialog?.id, dialog?.type, dialog?.message, dialog?.defaultPrompt])

      // 焦点已经到了别的可操作元素上（包括用 Tab 走过去的），就不抢。
      const focusMovedAway = () => {
        const active = document.activeElement
        if (!active || active === document.body || active === document.documentElement) return false
        if (active === keyInputRef.current || focusWaiter.startedFrom(active)) return false
        // 点标签时外壳的侧栏容器会先拿到焦点，它包着整个面板，不是可操作元素。
        return !(rootRef.current && active !== rootRef.current && active.contains?.(rootRef.current))
      }
      useEffect(() => {
        if (!focusWaiter.waiting()) return
        if (notice || error) { focusWaiter.cancel(); return }
        if (focusWaiter.check({
          viewId: stateViewId, selected, ready: interactive && Boolean(keyInputRef.current),
          movedAway: focusMovedAway(), dialogOpen: Boolean(dialog),
        })) {
          try { keyInputRef.current.focus({ preventScroll: true }) } catch { /* ignore */ }
        }
      })

      const mapPoint = (clientX, clientY, clamp) => {
        const frame = frameRef.current
        const element = bodyRef.current
        const viewInfo = infoRef.current
        const fw = Number(frame?.width || viewInfo?.w || 0)
        const fh = Number(frame?.height || viewInfo?.h || 0)
        const rect = element?.getBoundingClientRect?.()
        if (!rect || !Number.isFinite(fw) || fw <= 0 || !Number.isFinite(fh) || fh <= 0 || rect.width <= 0 || rect.height <= 0) return null
        const scale = Math.min(rect.width / fw, rect.height / fh)
        const offX = rect.left + (rect.width - fw * scale) / 2
        const offY = rect.top
        let x = (clientX - offX) / scale
        let y = (clientY - offY) / scale
        if (clamp) {
          x = Math.max(0, Math.min(fw, x))
          y = Math.max(0, Math.min(fh, y))
        } else if (x < 0 || y < 0 || x > fw || y > fh) {
          return null
        }
        return { x: Math.round(x * 100) / 100, y: Math.round(y * 100) / 100 }
      }

      useEffect(() => {
        const element = bodyRef.current
        if (!element || !hasFrame || error) return undefined
        const onWheel = (event) => {
          if (!interactiveRef.current) return
          const point = mapPoint(event.clientX, event.clientY, false)
          if (!point) return
          event.preventDefault()
          live.sendInput([{
            kind: 'wheel', x: point.x, y: point.y,
            deltaX: event.deltaX, deltaY: event.deltaY, modifiers: eventModifiers(event),
          }])
        }
        element.addEventListener('wheel', onWheel, { passive: false })
        return () => element.removeEventListener('wheel', onWheel)
      }, [live, hasFrame, error, dialog])

      const reload = async () => {
        if (!canReloadNow()) return
        const viewAtStart = live.currentViewId()
        startBusy('reload', viewAtStart)
        setActionError(null)
        try {
          await live.reloadPage()
        } catch (caught) {
          if (mountedRef.current && sameViewNoTabOp(viewAtStart)) setActionError(`${TEXT.errorReload}：${messageOf(caught)}`)
        } finally {
          finishBusy('reload', viewAtStart)
        }
      }

      // Ctrl+R 在 Windows 客户端上由外壳先拿走，再交给有焦点的侧栏页登记的刷新。登记的函数每次都取最新的 reload。
      const refreshRef = useRef(null)
      refreshRef.current = () => {
        // 外壳拿走 R 以后，Ctrl 的松开也可能收不到，先替网页松开。
        releaseAllPressed()
        void reload()
      }
      const useTabInfo = useRef(props.useTabInfo || NO_TAB_INFO).current
      const tabActions = useTabInfo()?.tab?.actions || null
      useEffect(() => {
        if (typeof tabActions?.bindCommands !== 'function') return undefined
        return tabActions.bindCommands({ refresh: () => refreshRef.current() })
      }, [tabActions, live])

      const reconnect = async () => {
        if (busyRef.current.has('reconnect')) return
        startBusy('reconnect')
        setActionError(null)
        try {
          await live.reconnect()
        } catch (caught) {
          if (mountedRef.current) setActionError(`${TEXT.errorReconnect}：${messageOf(caught)}`)
        } finally {
          finishBusy('reconnect')
        }
      }

      const takeOver = async () => {
        if (navBlockedNow()) return
        startBusy('takeover')
        setActionError(null)
        try {
          await live.takeOver()
        } catch (caught) {
          if (mountedRef.current) setActionError(`${TEXT.errorTakeOver}：${messageOf(caught)}`)
        } finally {
          finishBusy('takeover')
        }
      }

      const focusPage = () => {
        setTimeout(() => {
          try { keyInputRef.current?.focus({ preventScroll: true }) } catch { /* ignore */ }
        }, 0)
      }

      const submitAddress = async (event) => {
        if (event) event.preventDefault()
        if (navBlockedNow()) return
        const target = normalizeAddress(addressDraft)
        if (!target) return
        const viewAtStart = live.currentViewId()
        startBusy('navigate', viewAtStart)
        setActionError(null)
        try {
          await live.command('navigate', { url: target })
          if (mountedRef.current && sameViewNoTabOp(viewAtStart)) {
            setAddressEditing(false)
            try { addressInputRef.current?.blur() } catch { /* ignore */ }
            focusPage()
          }
        } catch (caught) {
          if (mountedRef.current && sameViewNoTabOp(viewAtStart)) setActionError(`${TEXT.errorNavigate}：${messageOf(caught)}`)
        } finally {
          finishBusy('navigate', viewAtStart)
        }
      }

      const goHistory = async (direction) => {
        if (navBlockedNow()) return
        const viewAtStart = live.currentViewId()
        startBusy('history', viewAtStart)
        setActionError(null)
        setAddressEditing(false)
        try {
          await live.command(direction < 0 ? 'back' : 'forward', {})
          if (mountedRef.current && sameViewNoTabOp(viewAtStart)) focusPage()
        } catch (caught) {
          if (mountedRef.current && sameViewNoTabOp(viewAtStart)) setActionError(`${TEXT.errorNavigate}：${messageOf(caught)}`)
        } finally {
          finishBusy('history', viewAtStart)
        }
      }

      const selectTab = async (label, anchor = null) => {
        if (tabBlockedNow() || label === selected) return
        const viewAtStart = live.currentViewId()
        focusWaiter.begin({ fromView: viewAtStart, label, anchors: [anchor, document.activeElement] })
        startBusy('tab')
        setActionError(null)
        setAddressEditing(false)
        try {
          await live.command('select_tab', { label })
          focusWaiter.answered()
        } catch (caught) {
          focusWaiter.cancel()
          if (mountedRef.current && live.currentViewId() === viewAtStart) setActionError(`${TEXT.errorTab}：${messageOf(caught)}`)
        } finally {
          finishBusy('tab')
        }
      }

      const newTab = async () => {
        if (tabBlockedNow()) return
        focusWaiter.cancel()
        startBusy('tab')
        setActionError(null)
        let ok = false
        try {
          await live.command('new_tab', {})
          ok = true
        } catch (caught) {
          if (mountedRef.current) setActionError(`${TEXT.errorTab}：${messageOf(caught)}`)
        } finally {
          finishBusy('tab')
        }
        if (ok && mountedRef.current) {
          setAddressEditing(true)
          setAddressDraft('')
          setTimeout(() => {
            try { addressInputRef.current?.focus() } catch { /* ignore */ }
          }, 50)
        }
      }

      const closeTab = async (label, anchor = null) => {
        if (tabBlockedNow() || tabs.length <= 1) return
        const viewAtStart = live.currentViewId()
        const closing = label || selected
        const closingCurrent = closing === selected
        if (closingCurrent) focusWaiter.begin({ fromView: viewAtStart, anchors: [anchor, document.activeElement] })
        startBusy('tab')
        setActionError(null)
        try {
          await live.command('close_tab', { label: closing })
          if (closingCurrent) focusWaiter.answered()
          if (mountedRef.current) {
            setAddressEditing(false)
            if (!closingCurrent) focusPage()
          }
        } catch (caught) {
          if (closingCurrent) focusWaiter.cancel()
          if (mountedRef.current && live.currentViewId() === viewAtStart) setActionError(`${TEXT.errorTab}：${messageOf(caught)}`)
        } finally {
          finishBusy('tab')
        }
      }

      const answerDialog = async (accept) => {
        const targetDialog = dialog
        if (!targetDialog) return
        const dialogId = targetDialog.id
        if (dialogId === undefined || dialogId === null) return
        // 同步 ref 防重复：一次用户动作只处理对应弹窗，不等 busy 状态重新渲染。
        if (dialogActionRef.current !== null) return
        dialogActionRef.current = dialogId
        startBusy('dialog')
        setActionError(null)
        try {
          if (accept) {
            await live.command('accept_dialog', {
              dialogId,
              ...(targetDialog.type === 'prompt' ? { promptText: dialogInput } : {}),
            })
          } else {
            await live.command('dismiss_dialog', { dialogId })
          }
        } catch (caught) {
          if (caught && caught.code === 'stale_dialog') {
            try { live.clearDialog(dialogId) } catch { /* ignore */ }
          } else if (mountedRef.current) {
            setActionError(`${TEXT.errorDialog}：${messageOf(caught)}`)
          }
        } finally {
          if (String(dialogActionRef.current) === String(dialogId)) dialogActionRef.current = null
          finishBusy('dialog')
        }
      }

      const onPointerDown = (event) => {
        if (!interactiveRef.current) return
        if (event.pointerType === 'mouse' && event.button > 2) return
        const point = mapPoint(event.clientX, event.clientY, false)
        if (!point) return
        event.preventDefault()
        try { event.currentTarget.setPointerCapture?.(event.pointerId) } catch { /* ignore */ }
        // 把隐藏输入框移到点击处，输入法候选框才会靠近网页输入位置；组字期间不移动，免得打断组字。
        placeKeyInput(keyInputRef.current, bodyRef.current, event.clientX, event.clientY, composingRef.current)
        try { keyInputRef.current?.focus({ preventScroll: true }) } catch { /* ignore */ }
        const now = performance.now()
        const previous = lastClickRef.current
        let clickCount = 1
        if (previous && now - previous.time < 450
          && Math.abs(point.x - previous.x) < 6 && Math.abs(point.y - previous.y) < 6
          && previous.button === event.button) {
          clickCount = Math.min(3, previous.count + 1)
        }
        lastClickRef.current = { time: now, x: point.x, y: point.y, button: event.button, count: clickCount }
        dragRef.current = { pointerId: event.pointerId, button: event.button, clickCount }
        live.sendInput([{
          kind: 'mouseDown', x: point.x, y: point.y,
          button: pointerButtonName(event.button), buttons: eventButtons(event),
          clickCount, modifiers: eventModifiers(event),
        }])
      }

      const onPointerMove = (event) => {
        if (!interactiveRef.current) return
        const drag = dragRef.current
        if (drag && drag.pointerId !== event.pointerId) return
        const point = mapPoint(event.clientX, event.clientY, !!drag)
        if (!point) return
        live.sendInput([{
          kind: 'mouseMove', x: point.x, y: point.y,
          buttons: eventButtons(event), modifiers: eventModifiers(event),
        }])
      }

      const finishPointer = (event, cancelled) => {
        const drag = dragRef.current
        if (!drag || drag.pointerId !== event.pointerId) return
        dragRef.current = null
        try { event.currentTarget.releasePointerCapture?.(event.pointerId) } catch { /* ignore */ }
        if (!interactiveRef.current) return
        const point = mapPoint(event.clientX, event.clientY, true)
        if (!point) return
        event.preventDefault()
        live.sendInput([{
          kind: 'mouseUp', x: point.x, y: point.y, button: pointerButtonName(drag.button),
          buttons: cancelled ? 0 : eventButtons(event), clickCount: drag.clickCount,
          modifiers: eventModifiers(event),
        }])
      }

      const shortcutOf = (event) => {
        const key = String(event.key || '').toLowerCase()
        if ((event.ctrlKey || event.metaKey) && !event.altKey) {
          if (key === 'l') return 'address'
          if (key === 't') return 'newTab'
          if (key === 'w') return 'closeTab'
          if (key === 'r') return 'reload'
          if (key === 'v') return 'paste'
        }
        if (event.key === 'F5') return 'reload'
        if (event.altKey && event.key === 'ArrowLeft') return 'back'
        if (event.altKey && event.key === 'ArrowRight') return 'forward'
        return null
      }

      const runShortcut = (shortcut) => {
        if (shortcut === 'address') {
          setAddressEditing(true)
          setAddressDraft(url)
          setTimeout(() => {
            try {
              addressInputRef.current?.focus()
              addressInputRef.current?.select?.()
            } catch { /* ignore */ }
          }, 0)
        } else if (shortcut === 'newTab') void newTab()
        else if (shortcut === 'closeTab') void closeTab(selected)
        else if (shortcut === 'reload') void reload()
        else if (shortcut === 'back') void goHistory(-1)
        else if (shortcut === 'forward') void goHistory(1)
      }

      const onKeyDown = (event) => {
        if (!interactiveRef.current) return
        if (event.isComposing || event.keyCode === 229) return
        const shortcut = shortcutOf(event)
        if (shortcut === 'paste') return
        if (shortcut) {
          event.preventDefault()
          event.stopPropagation()
          runShortcut(shortcut)
          return
        }
        const printable = typeof event.key === 'string' && event.key.length === 1
          && !event.ctrlKey && !event.metaKey && !event.altKey
        const text = printable ? event.key
          : (event.key === 'Enter' && !event.ctrlKey && !event.metaKey ? '\r' : undefined)
        event.preventDefault()
        event.stopPropagation()
        live.sendInput([{
          kind: 'keyDown', key: event.key, code: event.code, keyCode: event.keyCode,
          location: event.location, modifiers: eventModifiers(event),
          text, unmodifiedText: text, autoRepeat: event.repeat,
        }])
      }

      const onKeyUp = (event) => {
        if (!interactiveRef.current) return
        if (event.isComposing || event.keyCode === 229) return
        if (shortcutOf(event)) return
        event.preventDefault()
        event.stopPropagation()
        live.sendInput([{
          kind: 'keyUp', key: event.key, code: event.code, keyCode: event.keyCode,
          location: event.location, modifiers: eventModifiers(event),
        }])
      }

      const onCompositionStart = () => {
        composingRef.current = true
        compositionViewRef.current = live.currentViewId()
      }

      const onCompositionEnd = (event) => {
        composingRef.current = false
        const viewId = compositionViewRef.current || live.currentViewId()
        compositionViewRef.current = null
        const text = event.data || ''
        event.currentTarget.value = ''
        if (text) {
          if (interactiveRef.current && viewId) live.sendInput([{ kind: 'insertText', text }], viewId)
          else live.reportInputLost?.()
        }
      }

      const onPaste = (event) => {
        if (!interactiveRef.current) return
        event.preventDefault()
        event.stopPropagation()
        const text = event.clipboardData ? event.clipboardData.getData('text/plain') : ''
        if (text) live.sendInput([{ kind: 'insertText', text }])
      }

      const onRootKeyDown = (event) => {
        if (event.defaultPrevented) return
        // 刷新按钮点得了的时候 F5 就能用，弹窗开着也一样；能不能刷新由 reload 自己判断。
        if (shortcutOf(event) === 'reload') {
          event.preventDefault()
          event.stopPropagation()
          void reload()
          return
        }
        if (!liveNow || dialog || helpOpen) return
        const target = event.target
        if (target && typeof target.closest === 'function'
          && (target.closest('.gdep-key-input')
            || target.closest('.gdep-address')
            || target.closest('.gdep-dialog'))) return
        const shortcut = shortcutOf(event)
        if (!shortcut || shortcut === 'paste') return
        event.preventDefault()
        event.stopPropagation()
        runShortcut(shortcut)
      }

      const renderDialog = () => {
        if (!dialog) return null
        const answerable = !dialogBlocked
        return h('div', { className: 'gdep-dialog-backdrop' },
          h('div', {
            className: 'gdep-dialog', role: 'dialog', 'aria-modal': 'true',
            'aria-labelledby': dialogTitleId,
            'aria-describedby': dialogDescId,
            onKeyDown: (event) => {
              if (event.defaultPrevented) return
              if (event.key === 'Escape' && answerable) {
                event.preventDefault()
                event.stopPropagation()
                void answerDialog(false)
              }
            },
          },
            h('h2', { className: 'gdep-dialog-title', id: dialogTitleId }, TEXT.dialogTitle),
            h('p', { className: 'gdep-dialog-message', id: dialogDescId }, dialog.message || TEXT.dialogAria),
            dialog.type === 'prompt' ? h('input', {
              ref: dialogInputRef,
              className: 'gdep-dialog-input',
              value: dialogInput,
              disabled: !answerable,
              'aria-label': TEXT.dialogAria,
              onChange: (event) => setDialogInput(event.currentTarget.value),
              onKeyDown: (event) => {
                if (event.key === 'Enter') {
                  event.preventDefault()
                  if (answerable) void answerDialog(true)
                } else if (event.key === 'Escape') {
                  event.preventDefault()
                  event.stopPropagation()
                  if (answerable) void answerDialog(false)
                }
              },
            }) : null,
            h('div', { className: 'gdep-dialog-actions' },
              dialog.type !== 'alert' ? h('button', {
                type: 'button', className: 'gdep-dialog-button', disabled: !answerable,
                onClick: () => { void answerDialog(false) },
              }, TEXT.dialogCancel) : null,
              h('button', {
                ref: dialogAcceptRef, type: 'button', className: 'gdep-dialog-button is-primary',
                disabled: !answerable, onClick: () => { void answerDialog(true) },
              }, TEXT.dialogAccept))))
      }

      const renderEmpty = (titleText, text, extra = null) => h('div', { className: 'gdep-empty', role: extra?.role || 'status' },
        h('div', { className: 'gdep-empty-mark' }, h(EgoMark, { size: 24 })),
        h('p', { className: 'gdep-empty-title' }, titleText),
        text ? h('p', { className: 'gdep-empty-text' }, text) : null,
        extra?.node || null)

      const renderError = () => {
        const err = error || {}
        const kind = err.kind || 'other'
        const detail = messageOf(err) || ''
        const retryButton = h('button', {
          type: 'button', className: 'gdep-retry', disabled: busy === 'reconnect', onClick: reconnect,
        }, h(ReconnectIcon), busy === 'reconnect' ? TEXT.reconnecting : TEXT.retry)
        if (kind === 'missing') {
          return h('div', { className: 'gdep-empty', role: 'alert' },
            h('div', { className: 'gdep-empty-mark' }, h(EgoMark, { size: 24 })),
            h('p', { className: 'gdep-empty-title' }, TEXT.missingTitle),
            h('p', { className: 'gdep-empty-text' }, TEXT.missingText),
            retryButton)
        }
        if (kind === 'onboarding') {
          return h('div', { className: 'gdep-empty', role: 'alert' },
            h('div', { className: 'gdep-empty-mark' }, h(EgoMark, { size: 24 })),
            h('p', { className: 'gdep-empty-title' }, TEXT.onboardingTitle),
            h('p', { className: 'gdep-empty-text' }, TEXT.onboardingText),
            retryButton)
        }
        if (kind === 'admin') {
          return h('div', { className: 'gdep-empty', role: 'alert' },
            h('div', { className: 'gdep-empty-mark' }, h(EgoMark, { size: 24 })),
            h('p', { className: 'gdep-empty-title' }, TEXT.adminText),
            retryButton)
        }
        return h('div', { className: 'gdep-empty', role: 'alert' },
          h('div', { className: 'gdep-empty-mark' }, h(EgoMark, { size: 24 })),
          h('p', { className: 'gdep-empty-title' }, TEXT.otherTitle),
          detail ? h('details', null,
            h('summary', null, TEXT.detail),
            h('pre', { className: 'gdep-error-detail' }, detail)) : null,
          retryButton)
      }

      let body
      if (error) {
        body = renderError()
      } else if (!used) {
        body = renderEmpty('', TEXT.unused)
      } else if (notice === 'closed') {
        body = renderEmpty(TEXT.closedTitle, TEXT.closedText)
      } else if (notice === 'user') {
        body = h('div', { className: 'gdep-empty', role: 'status' },
          h('div', { className: 'gdep-empty-mark' }, h(EgoMark, { size: 24 })),
          h('p', { className: 'gdep-empty-title' }, TEXT.userTitle),
          h('p', { className: 'gdep-empty-text' }, TEXT.userText),
          h('button', { type: 'button', className: 'gdep-primary', disabled: busy !== null, onClick: takeOver },
            busy === 'takeover' ? h('span', { className: 'gdep-spinner' }) : null,
            TEXT.userAction))
      } else if (hasFrame) {
        body = h('div', {
          ref: bodyRef,
          className: `gdep-body is-interactive${status !== 'live' ? ' is-stale' : ''}`,
          role: 'group',
          'aria-label': TEXT.frameAria,
          'aria-busy': busyNavigation,
          onPointerDown,
          onPointerMove,
          onPointerUp: (event) => finishPointer(event, false),
          onPointerCancel: (event) => finishPointer(event, true),
          onContextMenu: (event) => { if (interactiveRef.current) event.preventDefault() },
          onDragStart: (event) => event.preventDefault(),
        },
          h('img', {
            className: 'gdep-frame', src: snap.frame.dataUrl, alt: TEXT.frameAlt,
            draggable: false, onDragStart: (event) => event.preventDefault(),
          }),
          h('textarea', {
            ref: keyInputRef, className: 'gdep-key-input', tabIndex: 0,
            'aria-label': TEXT.keyboardLabel, autoComplete: 'off', autoCorrect: 'off',
            autoCapitalize: 'off', spellCheck: false,
            onKeyDown, onKeyUp, onCompositionStart, onCompositionEnd, onPaste,
            onBlur: (event) => {
              const left = event.currentTarget
              composingRef.current = false
              compositionViewRef.current = null
              // 点网页时外壳会先把焦点拿走，onPointerDown 马上又拿回来，按着的 Shift 不能因此松开；焦点真的走了才松开。
              setTimeout(() => {
                if (keyInputRef.current !== left || document.activeElement !== left) releaseAllPressed()
              }, 0)
            },
          }),
          busyNavigation ? h('div', { className: 'gdep-overlay', role: 'status' },
            h('span', { className: 'gdep-spinner' }), busyLabel || TEXT.frameStale) : null)
      } else if (used && snap.mapped) {
        body = h('div', { className: 'gdep-body', 'aria-busy': true },
          h('div', { className: 'gdep-empty' },
            h('div', { className: 'gdep-empty-mark' }, h(EgoMark, { size: 24 })),
            h('span', { className: 'gdep-spinner', 'aria-hidden': true }),
            h('p', { className: 'gdep-empty-title' }, TEXT.loading)))
      } else {
        body = renderEmpty('', TEXT.unused)
      }

      const statusLabel = agentActive ? TEXT['status.agent'] : TEXT[`status.${status}`] || ''
      const canInteract = liveNow && !dialog
      const addressDirty = addressEditing || addressDraft.trim() !== url

      return h('div', { ref: rootRef, className: 'gdep-root', onKeyDown: onRootKeyDown },
        h('style', null, CSS),
        h('div', { className: 'gdep-chrome' },
          h('div', { className: 'gdep-row' },
            h('span', { className: 'gdep-brand' },
              h(EgoMark, { size: 17 }),
              h('span', { className: 'gdep-brand-name' }, TEXT.tabTitle)),
            used && statusLabel && !notice && !error ? h('span', {
              className: `gdep-status${agentActive ? ' is-agent' : ''}`,
              title: statusLabel, role: 'status', 'aria-live': 'polite',
            },
              h('span', { className: `gdep-dot${agentActive ? '' : ` ${statusTone}`}`, 'aria-hidden': true }),
              h('span', { className: 'gdep-status-label' }, statusLabel)) : null,
            h('span', { className: 'gdep-spacer' }),
            title ? h('span', { className: 'gdep-pagetitle', title }, title) : null,
            h('button', {
              type: 'button', className: 'gdep-tool', title: TEXT.helpButton, 'aria-label': TEXT.helpButton,
              'aria-expanded': helpOpen, disabled: !liveNow,
              onClick: () => setHelpOpen((open) => !open),
            }, h(KeyboardIcon)),
            h('button', {
              type: 'button', className: 'gdep-tool', title: TEXT.reload, 'aria-label': TEXT.reload,
              disabled: !canReloadNow(), onClick: reload,
            }, busy === 'reload' ? h('span', { className: 'gdep-spinner' }) : h(ReloadIcon)),
            h('button', {
              type: 'button', className: 'gdep-tool', title: TEXT.retry, 'aria-label': TEXT.retry,
              disabled: busy === 'reconnect', onClick: reconnect,
            }, busy === 'reconnect' ? h('span', { className: 'gdep-spinner' }) : h(ReconnectIcon))),
          h('div', { className: 'gdep-row' },
            h('div', { className: 'gdep-nav' },
              h('button', {
                type: 'button', className: 'gdep-tool', title: TEXT.back, 'aria-label': TEXT.back,
                disabled: busy !== null || !liveNow || !history.canGoBack, onClick: () => { void goHistory(-1) },
              }, h(BackIcon)),
              h('button', {
                type: 'button', className: 'gdep-tool', title: TEXT.forward, 'aria-label': TEXT.forward,
                disabled: busy !== null || !liveNow || !history.canGoForward, onClick: () => { void goHistory(1) },
              }, h(ForwardIcon))),
            h('form', { className: 'gdep-address-form', onSubmit: submitAddress },
              h('input', {
                ref: addressInputRef, className: 'gdep-address',
                value: addressDraft,
                placeholder: url || TEXT.addressPlaceholder,
                'aria-label': TEXT.addressLabel,
                title: SHORTCUTS_TIP,
                spellCheck: false, autoComplete: 'off',
                disabled: !canInteract || busy === 'navigate' || busy === 'history' || busy === 'tab' || busy === 'dialog',
                onChange: (event) => setAddressDraft(event.currentTarget.value),
                onFocus: (event) => {
                  setAddressEditing(true)
                  setAddressDraft(url)
                  try { event.currentTarget.select() } catch { /* ignore */ }
                },
                onBlur: (event) => {
                  const form = event.currentTarget.form
                  if (form && event.relatedTarget && form.contains(event.relatedTarget)) return
                  setAddressEditing(false)
                },
                onKeyDown: (event) => {
                  const shortcut = shortcutOf(event)
                  if (shortcut && shortcut !== 'paste') {
                    event.preventDefault()
                    event.stopPropagation()
                    runShortcut(shortcut)
                    return
                  }
                  if (event.key === 'Escape') {
                    event.preventDefault()
                    setAddressEditing(false)
                    setAddressDraft(url)
                    event.currentTarget.blur()
                  }
                },
              }),
              addressDirty ? h('button', {
                type: 'submit', className: 'gdep-tool gdep-go', title: TEXT.addressGo, 'aria-label': TEXT.addressGo,
                disabled: busy !== null || !canInteract || !addressDraft.trim(),
              }, h(GoIcon)) : null),
            tabs.length > 0 ? h('span', { style: { width: '1px', height: '15px', flex: '0 0 auto', background: 'var(--gdep-line)', opacity: 0.8 }, 'aria-hidden': true }) : null,
            tabs.length > 0 ? h('div', { className: 'gdep-tabstrip', role: 'group', 'aria-label': TEXT.tabsAria },
              tabs.map((tab) => {
                const active = tab.label === selected
                const tabLabel = tab.title || tab.url || TEXT.tabUntitled
                return h('div', { key: tab.label, className: `gdep-tabitem${active ? ' is-active' : ''}` },
                  h('button', {
                    type: 'button', 'aria-current': active ? 'page' : undefined, className: 'gdep-tab-select',
                    title: tab.url || tab.title || tab.label, disabled: busy === 'tab' || busy === 'takeover' || busy === 'dialog' || busy === 'reconnect' || !liveNow,
                    onClick: (event) => { void selectTab(tab.label, event.currentTarget) },
                  },
                    h('span', { className: 'gdep-tab-label' }, tab.label),
                    h('span', { className: 'gdep-tab-title' }, tabLabel)),
                  tabs.length > 1 ? h('button', {
                    type: 'button', className: 'gdep-tab-close', title: TEXT.tabClose,
                    'aria-label': fill(TEXT.tabCloseAria, { title: tabLabel }), disabled: busy === 'tab' || busy === 'takeover' || busy === 'dialog' || busy === 'reconnect' || !liveNow,
                    onClick: (event) => { void closeTab(tab.label, event.currentTarget) },
                  }, '×') : null)
              }),
              h('button', {
                type: 'button', className: 'gdep-tab-add', title: TEXT.tabNew, 'aria-label': TEXT.tabNew,
                disabled: busy === 'tab' || busy === 'takeover' || busy === 'dialog' || busy === 'reconnect' || !liveNow, onClick: () => { void newTab() },
              }, '+')) : null)),
        takenOver ? h('div', { className: 'gdep-banner', role: 'status' }, TEXT.takenOverBanner) : null,
        snap.inputNotice ? h('div', { className: 'gdep-alert', role: 'alert' },
          h('span', { className: 'gdep-alert-dot', 'aria-hidden': true }), h('span', null, snap.inputNotice)) : null,
        snap.inputUnresponsive ? h('div', { className: 'gdep-alert', role: 'status' },
          h('span', { className: 'gdep-alert-dot', 'aria-hidden': true }),
          h('span', null, TEXT.inputUnresponsive),
          h('button', { type: 'button', className: 'gdep-retry', disabled: busy === 'reconnect', onClick: reconnect }, TEXT.retry)) : null,
        actionError ? h('div', { className: 'gdep-alert', role: 'alert' },
          h('span', { className: 'gdep-alert-dot', 'aria-hidden': true }), h('span', null, actionError)) : null,
        h('div', { className: 'gdep-stage' },
          body,
          dialog ? renderDialog() : null),
        helpOpen ? h('div', {
          className: 'gdep-help-layer',
          onKeyDown: (event) => {
            if (event.key === 'Escape') {
              event.preventDefault()
              event.stopPropagation()
              setHelpOpen(false)
              if (interactive) focusPage()
            }
          },
        },
          h('div', { className: 'gdep-help-backdrop', onClick: () => setHelpOpen(false), 'aria-hidden': true }),
          h('div', { className: 'gdep-help', role: 'dialog', 'aria-modal': 'false', 'aria-label': TEXT.helpTitle },
            h('div', { className: 'gdep-help-head' },
              h('h2', { className: 'gdep-help-title' }, TEXT.helpTitle),
              h('button', {
                ref: helpCloseRef, type: 'button', className: 'gdep-help-close',
                title: TEXT.helpClose, 'aria-label': TEXT.helpClose,
                onClick: () => { setHelpOpen(false); if (interactive) focusPage() },
              }, '×')),
            SHORTCUTS.map(([key, keys, label]) => h('div', { key, className: 'gdep-help-row' },
              h('span', { className: 'gdep-help-label' }, label),
              h('span', { className: 'gdep-help-key' }, keys))))) : null)
    }

    function EgoTitle() {
      return h(React.Fragment, null,
        h(EgoMark, { size: 14, style: { display: 'inline-block', verticalAlign: '-3px', marginRight: '5px' } }),
        TEXT.tabTitle)
    }

    return {
      inject: ['slots', 'sidebarRight', 'sidebarRightTabs'],
      apply(ctx) {
        const liveClients = new Map()
        const liveFor = (sessionId) => {
          const key = typeof sessionId === 'string' ? sessionId.trim() : ''
          let client = liveClients.get(key)
          if (!client) {
            client = createLiveClient(key || null)
            liveClients.set(key, client)
          }
          return client
        }

        ctx.effect(() => ctx.sidebarRightTabs.register({
          id: TAB_ID,
          kind: KIND,
          priority: 'extension',
          title: () => TEXT.tabTitle,
          guide: [{
            id: 'open',
            order: 36,
            title: () => TEXT.guideTitle,
            description: () => TEXT.guideDescription,
            icon: EgoMark,
          }],
        }), 'ego-panel: tab type')

        ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab', key: TAB_ID,
          inject: (sessionId) => ({ live: liveFor(sessionId) }),
        }, EgoPanel)), 'ego-panel: tab body')

        ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab.title', key: TAB_ID,
          inject: () => ({}),
        }, EgoTitle)), 'ego-panel: tab title')

        ctx.effect(() => {
          let cancelled = false
          let controller = null
          let retryTimer = null
          const used = new Map()
          const opened = new Set()
          const openTimers = new Set()

          const hasUse = (sessionId) => {
            for (const event of used.values()) {
              if (event.sessionId === sessionId || event.parentSessionId === sessionId) return true
            }
            return false
          }
          const currentSession = () => {
            try {
              const value = ctx.sidebarRight?.mounted?.getSnapshot?.()
              return typeof value === 'string' && value ? value : null
            } catch { return null }
          }
          const tryOpen = () => {
            if (cancelled) return
            const sessionId = currentSession()
            if (!sessionId || opened.has(sessionId) || !hasUse(sessionId)) return
            try {
              ctx.sidebarRight.openTab(KIND)
              opened.add(sessionId)
            } catch {
              const timer = setTimeout(() => { openTimers.delete(timer); tryOpen() }, 250)
              openTimers.add(timer)
            }
          }
          const remember = (event) => {
            if (!event || typeof event !== 'object') return
            const sid = typeof event.sessionId === 'string' && event.sessionId ? event.sessionId : null
            if (!sid) return
            used.set(sid, {
              sessionId: sid,
              parentSessionId: typeof event.parentSessionId === 'string' && event.parentSessionId ? event.parentSessionId : null,
            })
          }
          const receive = (message) => {
            if (!message || typeof message !== 'object') return
            if (message.type === 'usage' && Array.isArray(message.uses)) {
              for (const event of message.uses) remember(event)
              tryOpen()
            } else if (message.type === 'tool-use') {
              remember(message)
              tryOpen()
            }
          }
          const connect = async () => {
            if (cancelled || controller) return
            if (retryTimer) { clearTimeout(retryTimer); retryTimer = null }
            const ctrl = new AbortController()
            controller = ctrl
            try {
              const response = await fetch(apiPath(PATHS.toolUse), {
                signal: ctrl.signal,
                cache: 'no-store',
                headers: { accept: 'application/x-ndjson' },
              })
              if (!response.ok || !response.body) throw new Error(`本机服务暂时没有回应（${response.status}）。`)
              const reader = response.body.getReader()
              const decoder = new TextDecoder()
              let buffer = ''
              for (;;) {
                const { value, done } = await reader.read()
                if (cancelled || ctrl.signal.aborted) return
                if (done) break
                buffer += decoder.decode(value, { stream: true })
                let index
                while ((index = buffer.indexOf('\n')) >= 0) {
                  const line = buffer.slice(0, index)
                  buffer = buffer.slice(index + 1)
                  if (!line.trim()) continue
                  let message
                  try { message = JSON.parse(line) } catch { continue }
                  receive(message)
                }
              }
              if (cancelled || ctrl.signal.aborted || controller !== ctrl) return
              throw new Error('Tool-use stream closed.')
            } catch {
              if (cancelled || ctrl.signal.aborted || controller !== ctrl) return
              controller = null
              retryTimer = setTimeout(() => { retryTimer = null; void connect() }, 1000)
            }
          }

          let unsubscribe = () => {}
          try { unsubscribe = ctx.sidebarRight.mounted.subscribe(tryOpen) } catch { /* retried on usage and below */ }
          const later = [setTimeout(tryOpen, 500), setTimeout(tryOpen, 1200), setTimeout(tryOpen, 2500)]
          void connect()
          return () => {
            cancelled = true
            if (controller) { try { controller.abort() } catch { /* ignore */ } controller = null }
            if (retryTimer) clearTimeout(retryTimer)
            try { unsubscribe() } catch { /* ignore */ }
            for (const timer of openTimers) clearTimeout(timer)
            for (const timer of later) clearTimeout(timer)
          }
        }, 'ego-panel: usage auto-open')

        ctx.effect(() => () => {
          for (const client of liveClients.values()) {
            try { client.dispose() } catch { /* ignore */ }
          }
          liveClients.clear()
        }, 'ego-panel: live client')
      },
      __test: { SHORTCUTS, SHORTCUTS_TIP, createLiveClient, deriveStatus, sameViewFrame, TEXT, TAB_ID, KIND, PATHS, keyInputPlacement, placeKeyInput },
    }
  },
})

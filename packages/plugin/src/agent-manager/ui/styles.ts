export const agentStylesCss = `
.dshAgents {
  height: 100%;
  min-height: 0;
  width: 100%;
  display: flex;
  flex-direction: column;
  container-type: inline-size;
  position: relative;
  overflow: hidden;
  --ag-surface-1: var(--dsw-alias-bg-layer-1, var(--dsw-alias-bg-base, Canvas));
  --ag-surface-2: var(--dsw-alias-bg-layer-2, color-mix(in srgb, Canvas 96.5%, CanvasText 3.5%));
  --ag-surface-3: var(--dsw-alias-bg-layer-3, color-mix(in srgb, Canvas 92.5%, CanvasText 7.5%));
  --ag-hover: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, currentColor 5%, transparent));
  --ag-active: color-mix(in srgb, currentColor 7.5%, transparent);
  --ag-border: var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 11%, transparent));
  --ag-border-soft: var(--dsw-alias-border-l3, color-mix(in srgb, currentColor 6.5%, transparent));
  --ag-rule: 1px solid var(--ag-border);
  --ag-rule-soft: 1px solid var(--ag-border-soft);
  --ag-ink: var(--dsw-alias-label-primary, CanvasText);
  --ag-muted: var(--dsw-alias-label-secondary, color-mix(in srgb, currentColor 64%, transparent));
  --ag-dim: var(--dsw-alias-label-tertiary, color-mix(in srgb, currentColor 44%, transparent));
  --ag-brand: var(--dsw-alias-brand-primary, #365fdb);
  --ag-user-bubble: #e5f2ff;
  --ag-ok: var(--dsw-alias-state-success-primary, #1f9d55);
  --ag-warn: var(--dsw-alias-state-warning-primary, var(--dsw-alias-state-warn-primary, var(--dsw-alias-state-warn-label, #d9822b)));
  --ag-danger: var(--dsw-alias-state-error-primary, var(--dsw-alias-state-danger-primary, #c43f39));
  --ag-action-bg: var(--ag-ink);
  --ag-action-fg: var(--ag-surface-1);
  --ag-font: var(--dsh-font-family-text, var(--dsw-font-family, -apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', sans-serif));
  --ag-mono: var(--dsh-font-family-code, var(--ds-font-family-code, 'SF Mono', 'JetBrains Mono', 'Fira Code', Consolas, 'Liberation Mono', Menlo, monospace));
  --ag-shadow-card: 0 1px 2px color-mix(in srgb, #000 5%, transparent);
  --ag-shadow-composer: 0 4px 18px color-mix(in srgb, #000 6%, transparent), 0 1px 3px color-mix(in srgb, #000 4%, transparent);
  --ag-shadow-pop: 0 12px 32px color-mix(in srgb, #000 14%, transparent), 0 2px 6px color-mix(in srgb, #000 7%, transparent);
  --ag-shadow-modal: 0 24px 64px color-mix(in srgb, #000 28%, transparent);
  --ag-col-max: 780px;
  font-family: var(--ag-font);
  font-size: 13px;
  line-height: 1.5;
  color: var(--ag-ink);
  background: var(--ag-surface-1);
}
body[data-ds-dark-theme]:not([data-ds-dark-theme="false"]) .dshAgents {
  --ag-user-bubble: #1b3a5c;
  --ag-shadow-card: 0 1px 3px color-mix(in srgb, #000 32%, transparent);
  --ag-shadow-composer: 0 6px 24px color-mix(in srgb, #000 34%, transparent), 0 1px 3px color-mix(in srgb, #000 22%, transparent);
  --ag-shadow-pop: 0 14px 36px color-mix(in srgb, #000 46%, transparent), 0 2px 6px color-mix(in srgb, #000 28%, transparent);
  --ag-shadow-modal: 0 28px 72px color-mix(in srgb, #000 58%, transparent);
}
@media (prefers-color-scheme: dark) {
  :root:not([data-ds-theme-source="light"]) .dshAgents {
    --ag-user-bubble: #1b3a5c;
    --ag-shadow-card: 0 1px 3px color-mix(in srgb, #000 32%, transparent);
    --ag-shadow-composer: 0 6px 24px color-mix(in srgb, #000 34%, transparent), 0 1px 3px color-mix(in srgb, #000 22%, transparent);
    --ag-shadow-pop: 0 14px 36px color-mix(in srgb, #000 46%, transparent), 0 2px 6px color-mix(in srgb, #000 28%, transparent);
    --ag-shadow-modal: 0 28px 72px color-mix(in srgb, #000 58%, transparent);
  }
}
.dshAgents *, .dshAgents *::before, .dshAgents *::after { box-sizing: border-box; }
.dshAgents * { scrollbar-width: thin; }
.dshAgents ::-webkit-scrollbar { width: 6px; height: 6px; }
.dshAgents ::-webkit-scrollbar-thumb { background: color-mix(in srgb, currentColor 14%, transparent); border-radius: 999px; }
.dshAgents ::-webkit-scrollbar-thumb:hover { background: color-mix(in srgb, currentColor 24%, transparent); }
.dshAgents ::-webkit-scrollbar-track { background: transparent; }
.dshAgents button, .dshAgents input, .dshAgents textarea {
  font: inherit;
  color: inherit;
  background: transparent;
  border: 0;
  padding: 0;
  margin: 0;
  text-align: start;
}
.dshAgents input::placeholder, .dshAgents textarea::placeholder { color: var(--ag-dim); opacity: 1; }
.dshAgents input[type="search"] { -webkit-appearance: none; appearance: none; }
.dshAgents input[type="search"]::-webkit-search-decoration,
.dshAgents input[type="search"]::-webkit-search-cancel-button { -webkit-appearance: none; appearance: none; }
.dshAgents button { cursor: pointer; }
.dshAgents button:disabled { opacity: 0.42; cursor: not-allowed; }
.dshAgents button:focus-visible,
.dshAgents input:focus-visible,
.dshAgents textarea:focus-visible,
.dshAgents summary:focus-visible {
  outline: 2px solid color-mix(in srgb, var(--ag-brand) 70%, transparent);
  outline-offset: 1px;
}

/* Buttons */
.dshAgents .agBtn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  height: 28px;
  padding: 0 11px;
  border-radius: 7px;
  font-size: 12px;
  font-weight: 500;
  white-space: nowrap;
  border: var(--ag-rule);
  background: var(--ag-surface-2);
  color: var(--ag-ink);
  transition: background .12s ease, border-color .12s ease, color .12s ease, opacity .12s ease;
}
.dshAgents .agBtn:hover:not(:disabled) { background: var(--ag-hover); border-color: color-mix(in srgb, currentColor 18%, transparent); }
.dshAgents .agBtn.isPrimary { background: var(--ag-brand); border-color: transparent; color: #fff; }
.dshAgents .agBtn.isPrimary:hover:not(:disabled) { background: color-mix(in srgb, var(--ag-brand) 88%, #000); }
.dshAgents .agBtn.isWarning { background: var(--ag-warn); border-color: transparent; color: #fff; }
.dshAgents .agBtn.isWarning:hover:not(:disabled) { background: color-mix(in srgb, var(--ag-warn) 88%, #000); }
.dshAgents .agBtn.isDanger { background: var(--ag-danger); border-color: transparent; color: #fff; }
.dshAgents .agBtn.isDanger:hover:not(:disabled) { background: color-mix(in srgb, var(--ag-danger) 88%, #000); }
.dshAgents .agBtn.isDangerSoft {
  color: var(--ag-danger);
  border-color: color-mix(in srgb, var(--ag-danger) 28%, transparent);
  background: color-mix(in srgb, var(--ag-danger) 7%, transparent);
}
.dshAgents .agBtn.isDangerSoft:hover:not(:disabled) { background: color-mix(in srgb, var(--ag-danger) 13%, transparent); }
.dshAgents .agBtn.isGhost { border-color: transparent; background: transparent; color: var(--ag-muted); padding: 0 8px; }
.dshAgents .agBtn.isGhost:hover:not(:disabled) { color: var(--ag-ink); background: var(--ag-hover); }
.dshAgents .agIconBtn {
  width: 28px;
  height: 28px;
  padding: 0;
  border-radius: 7px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--ag-muted);
  flex: 0 0 auto;
  transition: background .12s ease, color .12s ease;
}
.dshAgents .agIconBtn:hover:not(:disabled) { background: var(--ag-hover); color: var(--ag-ink); }
.dshAgents .agIconBtn.isActive { color: var(--ag-brand); background: color-mix(in srgb, var(--ag-brand) 10%, transparent); }
.dshAgents .agIconBtn.isSm { width: 22px; height: 22px; border-radius: 5px; }

/* Two-column layout */
.dshAgents .agShell {
  display: grid;
  grid-template-columns: var(--sidebar-w, 264px) minmax(0, 1fr);
  flex: 1;
  min-height: 0;
  position: relative;
  transition: grid-template-columns .16s ease;
}
.dshAgents .agShell.isSidebarCollapsed { grid-template-columns: 48px minmax(0, 1fr); }
.dshAgents .agShell.isResizing { transition: none; user-select: none; }

/* Sidebar */
.dshAgents .agSidebar {
  display: flex;
  flex-direction: column;
  min-height: 0;
  min-width: 0;
  background: var(--ag-surface-2);
  border-right: var(--ag-rule);
  position: relative;
  z-index: 4;
}
.dshAgents .agSidebar.isRail {
  align-items: center;
  padding: 10px 6px;
  gap: 8px;
}
.dshAgents .agSidebarTop {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 10px;
  flex-shrink: 0;
}
.dshAgents .agCmdTrigger {
  flex: 1;
  min-width: 0;
  height: 30px;
  padding: 0 9px;
  border-radius: 8px;
  display: flex;
  align-items: center;
  gap: 7px;
  font-size: 12px;
  color: var(--ag-muted);
  background: var(--ag-surface-1);
  border: var(--ag-rule-soft);
  transition: border-color .12s ease, color .12s ease, background .12s ease;
}
.dshAgents .agCmdTrigger:hover { color: var(--ag-ink); border-color: var(--ag-border); }
.dshAgents .agCmdTriggerText { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dshAgents .agKbd {
  font-family: var(--ag-mono);
  font-size: 10px;
  line-height: 1;
  padding: 2.5px 4.5px;
  border-radius: 4px;
  color: var(--ag-dim);
  background: var(--ag-surface-2);
  border: var(--ag-rule-soft);
  flex: 0 0 auto;
}
.dshAgents .agSidebarScroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
  padding: 2px 8px 12px;
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.dshAgents .agSidebarScroll > * { flex-shrink: 0; }
.dshAgents .agNavSection {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 10px 8px 4px;
  font-size: 10.5px;
  font-weight: 600;
  letter-spacing: .04em;
  text-transform: uppercase;
  color: var(--ag-dim);
}
.dshAgents .agNavSection:first-child { padding-top: 2px; }
.dshAgents .agNavBadge {
  font-size: 10px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  line-height: 15px;
  padding: 0 5px;
  border-radius: 999px;
  background: var(--ag-surface-3);
  color: var(--ag-muted);
}
.dshAgents .agNavBadge.isWarn {
  color: var(--ag-warn);
  background: color-mix(in srgb, var(--ag-warn) 16%, transparent);
}
.dshAgents .agNavBadge.isRunning {
  color: var(--ag-brand);
  background: color-mix(in srgb, var(--ag-brand) 14%, transparent);
}
.dshAgents .agNavBadge.isDanger {
  color: var(--ag-danger);
  background: color-mix(in srgb, var(--ag-danger) 15%, transparent);
}
.dshAgents .agRailBadge.isDanger { color: var(--ag-danger); border-color: color-mix(in srgb, var(--ag-danger) 42%, transparent); background: color-mix(in srgb, var(--ag-danger) 11%, var(--ag-surface-1)); }
.dshAgents .agCalmPill {
  margin: 0 2px 4px;
  padding: 4px 8px;
  border-radius: 6px;
  font-size: 11px;
  color: var(--ag-dim);
  display: flex;
  align-items: center;
  gap: 6px;
}
.dshAgents .agInboxRow {
  position: relative;
  width: 100%;
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 5.5px 8px;
  border-radius: 7px;
  font-size: 12px;
  color: var(--ag-ink);
  transition: background .1s ease, box-shadow .1s ease;
}
.dshAgents .agInboxRow:hover { background: var(--ag-hover); }
.dshAgents .agInboxRow.isSelected { background: var(--ag-surface-1); font-weight: 500; box-shadow: 0 1px 2px color-mix(in srgb, #000 6%, transparent), inset 0 0 0 1px var(--ag-border-soft); }
.dshAgents .agInboxRow.isNeeds { background: color-mix(in srgb, var(--ag-warn) 5.5%, transparent); }
.dshAgents .agInboxRow.isNeeds::before {
  content: '';
  position: absolute;
  left: 0;
  top: 5px;
  bottom: 5px;
  width: 2.5px;
  border-radius: 999px;
  background: var(--ag-warn);
}
.dshAgents .agInboxRow.isNeeds:hover { background: color-mix(in srgb, var(--ag-warn) 9.5%, transparent); }
.dshAgents .agInboxRow.isNeeds.isSelected { background: var(--ag-surface-1); }
.dshAgents .agInboxMain { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 1px; }
.dshAgents .agInboxTitle { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; line-height: 1.3; }
.dshAgents .agInboxMeta { font-size: 10.5px; color: var(--ag-dim); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dshAgents .agInboxTime { font-size: 10px; color: var(--ag-dim); font-variant-numeric: tabular-nums; flex: 0 0 auto; }

.dshAgents .agHostBlock { display: flex; flex-direction: column; gap: 1px; margin-top: 2px; }
.dshAgents .agHostRow {
  display: flex;
  align-items: center;
  gap: 4px;
  padding-right: 2px;
  border-radius: 7px;
}
.dshAgents .agHostRow:hover { background: var(--ag-hover); }
.dshAgents .agHostToggle {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 5.5px 6px 5.5px 6px;
  font-size: 12px;
  font-weight: 500;
  color: var(--ag-muted);
}
.dshAgents .agHostToggle:hover { color: var(--ag-ink); }
.dshAgents .agHostName { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dshAgents .agChevron { color: var(--ag-dim); display: inline-flex; transition: transform .12s ease; flex: 0 0 auto; }
.dshAgents .agChevron.isOpen { transform: rotate(90deg); }
.dshAgents .agRowHoverAction { opacity: 0; transition: opacity .1s ease; }
.dshAgents .agRowHoverAction:has([aria-expanded="true"]),
.dshAgents .agHostRow:hover .agRowHoverAction,
.dshAgents .agHostRow:focus-within .agRowHoverAction,
.dshAgents .agWsRow:hover .agRowHoverAction,
.dshAgents .agWsRow:focus-within .agRowHoverAction,
.dshAgents .agThreadRow:hover .agRowHoverAction,
.dshAgents .agThreadRow:focus-within .agRowHoverAction,
.dshAgents .agFavRow:hover .agRowHoverAction,
.dshAgents .agFavRow:focus-within .agRowHoverAction { opacity: 1; }

.dshAgents .agHostChildren { padding-left: 10px; display: flex; flex-direction: column; gap: 1px; }
.dshAgents .agWsBlock { display: flex; flex-direction: column; }
.dshAgents .agWsRow, .dshAgents .agFavRow {
  display: flex;
  align-items: center;
  gap: 2px;
  border-radius: 7px;
  padding-right: 2px;
  min-width: 0;
}
.dshAgents .agWsRow:hover, .dshAgents .agFavRow:hover { background: var(--ag-hover); }
.dshAgents .agWsRow.isSelected, .dshAgents .agFavRow.isSelected { background: var(--ag-surface-1); box-shadow: 0 1px 2px color-mix(in srgb, #000 5%, transparent), inset 0 0 0 1px var(--ag-border-soft); }
.dshAgents .agWsExpandBtn {
  width: 20px;
  height: 26px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--ag-dim);
  flex: 0 0 auto;
  border-radius: 5px;
}
.dshAgents .agWsExpandBtn:hover { color: var(--ag-ink); }
.dshAgents .agWsMainBtn {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 4.5px 4px;
  font-size: 12px;
  color: var(--ag-ink);
}
.dshAgents .agWsTitle {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dshAgents .agBackendTag {
  font-family: var(--ag-mono);
  font-size: 9.5px;
  line-height: 15px;
  color: var(--ag-dim);
  padding: 0 4.5px;
  border-radius: 4px;
  border: var(--ag-rule-soft);
  background: color-mix(in srgb, currentColor 2.5%, transparent);
  white-space: nowrap;
  flex: 0 0 auto;
}
.dshAgents .agThreadsList {
  padding-left: 18px;
  margin: 1px 0 4px;
  border-left: 1px solid var(--ag-border-soft);
  margin-left: 10px;
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.dshAgents .agThreadRow {
  display: flex;
  align-items: center;
  gap: 2px;
  border-radius: 6px;
  padding-right: 2px;
  min-width: 0;
}
.dshAgents .agThreadRow:hover { background: var(--ag-hover); }
.dshAgents .agThreadRow.isSelected { background: var(--ag-surface-1); box-shadow: 0 1px 2px color-mix(in srgb, #000 5%, transparent), inset 0 0 0 1px var(--ag-border-soft); }
.dshAgents .agThreadBtn {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 4.5px 6px;
  font-size: 12px;
  color: var(--ag-muted);
}
.dshAgents .agThreadRow:hover .agThreadBtn,
.dshAgents .agThreadRow.isSelected .agThreadBtn { color: var(--ag-ink); }
.dshAgents .agThreadRow.isSelected .agThreadBtn { font-weight: 500; }
.dshAgents .agThreadTitle { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dshAgents .agThreadTime { font-size: 10px; color: var(--ag-dim); font-variant-numeric: tabular-nums; flex: 0 0 auto; }
.dshAgents .agThreadPager {
  padding: 3px 6px;
  font-size: 11px;
  color: var(--ag-dim);
  border-radius: 5px;
  width: fit-content;
}
.dshAgents .agThreadPager:hover { color: var(--ag-ink); background: var(--ag-hover); }
.dshAgents .agSidebarEmpty { padding: 4px 8px; font-size: 11px; color: var(--ag-dim); }
.dshAgents .agSidebarError { padding: 4px 8px; font-size: 11px; color: var(--ag-danger); }
.dshAgents .agSidebarFooter {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 7px 10px;
  border-top: var(--ag-rule-soft);
  flex-shrink: 0;
  font-size: 11px;
  color: var(--ag-dim);
}
.dshAgents .agHostStatusText { display: inline-flex; align-items: center; gap: 6px; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dshAgents .agRailStack { display: flex; flex-direction: column; align-items: center; gap: 6px; width: 100%; }
.dshAgents .agRailBadge {
  min-width: 26px;
  height: 22px;
  padding: 0 5px;
  border-radius: 999px;
  font-size: 10.5px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: var(--ag-surface-1);
  border: var(--ag-rule-soft);
  color: var(--ag-muted);
}
.dshAgents .agRailBadge.isWarn { color: var(--ag-warn); border-color: color-mix(in srgb, var(--ag-warn) 40%, transparent); background: color-mix(in srgb, var(--ag-warn) 12%, var(--ag-surface-1)); }
.dshAgents .agRailBadge.isRunning { color: var(--ag-brand); border-color: color-mix(in srgb, var(--ag-brand) 36%, transparent); background: color-mix(in srgb, var(--ag-brand) 10%, var(--ag-surface-1)); }
.dshAgents .agResizeHandle {
  position: absolute;
  top: 0;
  right: -3px;
  bottom: 0;
  width: 6px;
  cursor: col-resize;
  z-index: 8;
  touch-action: none;
}
.dshAgents .agResizeHandle::after {
  content: '';
  position: absolute;
  top: 0;
  bottom: 0;
  left: 2px;
  width: 2px;
  background: transparent;
  transition: background .12s ease;
}
.dshAgents .agResizeHandle:hover::after,
.dshAgents .agShell.isResizing .agResizeHandle::after { background: color-mix(in srgb, var(--ag-brand) 60%, transparent); }

/* Status dots */
.dshAgents .agDot {
  width: 6.5px;
  height: 6.5px;
  border-radius: 50%;
  flex: 0 0 auto;
  background: var(--ag-dim);
}
.dshAgents .agDot.isOnline, .dshAgents .agDot.isIdle { background: var(--ag-ok); }
.dshAgents .agDot.isOffline { background: color-mix(in srgb, currentColor 22%, transparent); }
.dshAgents .agDot.isRunning { background: var(--ag-brand); animation: dshAgPulse 1.3s ease-in-out infinite; }
.dshAgents .agDot.isNeeds { background: var(--ag-warn); }
.dshAgents .agDot.isFailed, .dshAgents .agDot.isUnavailable { background: var(--ag-danger); }
.dshAgents .agDot.isUnread { background: var(--ag-brand); }

/* Main Stage */
.dshAgents .agMain {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  background: var(--ag-surface-1);
  position: relative;
}

/* Single-row 44px Header */
.dshAgents .agHeader {
  height: 44px;
  padding: 0 14px;
  border-bottom: var(--ag-rule-soft);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-shrink: 0;
  background: var(--ag-surface-1);
  position: relative;
  z-index: 23;
}
.dshAgents .agHeaderLeft {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex: 1;
}
.dshAgents .agHeaderMobileToggle { display: none; }
.dshAgents .agCrumb, .dshAgents .agCrumbBtn {
  font-size: 12px;
  color: var(--ag-dim);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 42%;
  flex: 0 1 auto;
  border-radius: 5px;
  padding: 2px 5px;
}
.dshAgents .agCrumbBtn {
  margin-left: -5px;
  transition: background .1s ease, color .1s ease;
}
.dshAgents .agCrumbBtn:hover { background: var(--ag-hover); color: var(--ag-ink); }
.dshAgents .agHeaderBackend {
  font-family: var(--ag-mono);
  font-size: 9.5px;
  line-height: 15px;
  padding: 0 5px;
  border-radius: 4px;
  border: var(--ag-rule-soft);
  color: var(--ag-dim);
  background: color-mix(in srgb, currentColor 2.5%, transparent);
  flex: 0 0 auto;
  white-space: nowrap;
}
.dshAgents .agCrumbSep { color: var(--ag-dim); opacity: 0.45; flex: 0 0 auto; }
.dshAgents .agHeaderTitle {
  font-size: 13px;
  font-weight: 600;
  color: var(--ag-ink);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
  max-width: 46%;
  padding: 2px 5px;
  border-radius: 5px;
}
.dshAgents .agHeaderTitle.isEditable { cursor: text; }
.dshAgents .agHeaderTitle.isEditable:hover { background: var(--ag-hover); }
.dshAgents .agInlineRename {
  font-size: 13px;
  font-weight: 600;
  padding: 2px 7px;
  border-radius: 6px;
  border: 1px solid var(--ag-brand);
  background: var(--ag-surface-1);
  min-width: 140px;
  max-width: 340px;
}
.dshAgents .agHeaderState {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11px;
  color: var(--ag-dim);
  white-space: nowrap;
  flex: 0 0 auto;
}
.dshAgents .agHeaderState.isNeeds { color: var(--ag-warn); font-weight: 500; }
.dshAgents .agHeaderState.isRunning { color: var(--ag-brand); }
.dshAgents .agHeaderState.isFailed, .dshAgents .agHeaderState.isUnavailable { color: var(--ag-danger); }
.dshAgents .agHeaderRight {
  display: flex;
  align-items: center;
  gap: 2px;
  flex: 0 0 auto;
}
.dshAgents .agHeaderSep {
  width: 1px;
  height: 16px;
  background: var(--ag-border);
  margin: 0 5px;
  flex: 0 0 auto;
}
.dshAgents .agHeaderInspector {
  display: inline-flex;
  align-items: center;
  padding: 2px;
  gap: 1px;
  border-radius: 8px;
  border: var(--ag-rule-soft);
  background: var(--ag-surface-2);
  margin-right: 4px;
  flex: 0 0 auto;
}
.dshAgents .agHeaderToolBtn {
  height: 24px;
  padding: 0 8px;
  border-radius: 6px;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11.5px;
  font-weight: 500;
  color: var(--ag-muted);
  white-space: nowrap;
  transition: background .12s ease, color .12s ease, box-shadow .12s ease;
}
.dshAgents .agHeaderToolBtn:hover:not(:disabled) { color: var(--ag-ink); background: var(--ag-hover); }
.dshAgents .agHeaderToolBtn.isActive {
  color: var(--ag-ink);
  background: var(--ag-surface-1);
  box-shadow: 0 1px 2px color-mix(in srgb, #000 8%, transparent);
}
.dshAgents .agHeaderToolLabel { white-space: nowrap; }
.dshAgents .agInlineAlert {
  max-width: var(--ag-col-max);
  width: calc(100% - 36px);
  margin: 6px auto 0;
  font-size: 12px;
  color: var(--ag-danger);
  flex-shrink: 0;
}

/* Transcript Scroll Area */
.dshAgents .agScrollWrap {
  flex: 1;
  min-height: 0;
  position: relative;
  display: flex;
  flex-direction: column;
}
.dshAgents .agScroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
  padding: 20px 24px 36px;
}
.dshAgents .agScrollFade {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  height: 26px;
  pointer-events: none;
  z-index: 2;
  background: linear-gradient(180deg, transparent 0%, var(--ag-surface-1) 100%);
}
.dshAgents .agColumn {
  width: 100%;
  max-width: var(--ag-col-max);
  margin: 0 auto;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.dshAgents .agColumn > * { flex-shrink: 0; }
.dshAgents .agEarlierWrap { display: flex; justify-content: center; padding-bottom: 4px; }
.dshAgents .agJumpBottom {
  position: absolute;
  right: 24px;
  bottom: 14px;
  z-index: 5;
  height: 30px;
  padding: 0 12px;
  border-radius: 999px;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  font-weight: 500;
  background: var(--ag-surface-1);
  border: var(--ag-rule);
  color: var(--ag-ink);
  box-shadow: var(--ag-shadow-pop);
}
.dshAgents .agJumpBottom:hover { background: var(--ag-surface-2); }

/* User Prompt Bubble (Codex flat borderless pill with pure sky/ocean blue) */
.dshAgents .agPromptWrap {
  align-self: flex-end;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 5px;
  max-width: min(76%, 560px);
  min-width: 0;
}
.dshAgents .agPromptWrap:not(:first-child) { margin-top: 18px; }
.dshAgents .agPrompt {
  display: flex;
  flex-direction: column;
  gap: 6px;
  width: fit-content;
  max-width: 100%;
  padding: 10px 16px;
  border-radius: 18px;
  background: var(--ag-user-bubble);
  border: 0;
  box-shadow: none;
}
.dshAgents .agPrompt.isMediaOnly {
  padding: 0;
  background: transparent;
  border: 0;
  box-shadow: none;
}
.dshAgents .agPrompt .agImgGallery { justify-content: flex-end; }
.dshAgents .agPromptText {
  margin: 0;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  user-select: text;
  text-align: start;
  font-family: var(--ag-font);
  font-size: 14px;
  line-height: 1.56;
  color: var(--ag-ink);
}
.dshAgents .agPromptText.isClamped {
  max-height: 220px;
  overflow: hidden;
  -webkit-mask-image: linear-gradient(180deg, #000 72%, transparent 100%);
  mask-image: linear-gradient(180deg, #000 72%, transparent 100%);
}
.dshAgents .agPromptToggle {
  align-self: flex-end;
  font-size: 11px;
  font-weight: 500;
  color: var(--ag-muted);
  padding: 1px 0;
}
.dshAgents .agPromptToggle:hover { color: var(--ag-ink); }
.dshAgents .agReminderTag {
  font-size: 11px;
  color: var(--ag-dim);
  max-width: 100%;
  align-self: flex-end;
  text-align: end;
}
.dshAgents .agReminderTag > summary {
  cursor: pointer;
  list-style: none;
  display: inline-flex;
  align-items: center;
  justify-content: flex-end;
  gap: 5px;
  padding: 1px 0;
  user-select: none;
}
.dshAgents .agReminderTag > summary::-webkit-details-marker { display: none; }
.dshAgents .agReminderTag > summary:hover { color: var(--ag-muted); }
.dshAgents .agReminderBody {
  margin: 4px 0 0;
  padding: 7px 10px;
  border-left: 1.5px solid var(--ag-border);
  text-align: start;
  font-family: var(--ag-mono);
  font-size: 11px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  max-height: 180px;
  overflow: auto;
  color: var(--ag-muted);
  user-select: text;
}

/* Assistant Prose (borderless, high-readability markdown) */
.dshAgents .agProse {
  display: flex;
  flex-direction: column;
  gap: 10px;
  font-size: 14px;
  line-height: 1.68;
  color: var(--ag-ink);
  user-select: text;
  overflow-wrap: anywhere;
  padding: 2px 2px;
}
@media (prefers-reduced-motion: no-preference) {
  .dshAgents .agProse.isStreaming > p:last-child::after,
  .dshAgents .agProse.isStreaming > ul:last-child > li:last-child::after,
  .dshAgents .agProse.isStreaming > ol:last-child > li:last-child::after {
    content: '';
    display: inline-block;
    width: 6px;
    height: 14px;
    margin-left: 3px;
    vertical-align: -2px;
    border-radius: 2px;
    background: var(--ag-brand);
    animation: dshAgCursor 0.9s steps(2, start) infinite;
  }
}
.dshAgents .agProse p { margin: 0; }
.dshAgents .agProse h1, .dshAgents .agProse h2, .dshAgents .agProse h3, .dshAgents .agProse h4 {
  margin: 6px 0 1px;
  font-weight: 600;
  line-height: 1.35;
  letter-spacing: -.012em;
}
.dshAgents .agProse h1 { font-size: 17px; }
.dshAgents .agProse h2 { font-size: 15px; }
.dshAgents .agProse h3, .dshAgents .agProse h4 { font-size: 13.5px; }
.dshAgents .agProse ul, .dshAgents .agProse ol { margin: 0; padding-left: 20px; }
.dshAgents .agProse ul { list-style-type: disc; }
.dshAgents .agProse ol { list-style-type: decimal; }
.dshAgents .agProse li + li { margin-top: 3px; }
.dshAgents .agProse blockquote {
  margin: 0;
  padding: 4px 12px;
  border-left: 2px solid var(--ag-border);
  color: var(--ag-muted);
}
.dshAgents .agProse code {
  font-family: var(--ag-mono);
  font-size: 12px;
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--ag-surface-2);
  border: var(--ag-rule-soft);
}
.dshAgents .agProse a {
  color: var(--ag-brand);
  text-decoration: none;
  border-bottom: 1px solid color-mix(in srgb, var(--ag-brand) 32%, transparent);
}
.dshAgents .agProse a:hover { border-bottom-color: var(--ag-brand); }
.dshAgents .agTruncNote { font-size: 11px; color: var(--ag-warn); font-style: italic; }

/* Code Block */
.dshAgents .agCodeBlock {
  border-radius: 8px;
  border: var(--ag-rule-soft);
  background: var(--ag-surface-2);
  overflow: hidden;
}
.dshAgents .agCodeHead {
  display: flex;
  align-items: center;
  justify-content: space-between;
  height: 28px;
  padding: 0 8px 0 12px;
  border-bottom: var(--ag-rule-soft);
  font-family: var(--ag-mono);
  font-size: 10.5px;
  color: var(--ag-dim);
}
.dshAgents .agCodeCopy {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-family: var(--ag-font);
  font-size: 11px;
  color: var(--ag-muted);
  padding: 2px 6px;
  border-radius: 4px;
}
.dshAgents .agCodeCopy:hover { color: var(--ag-ink); background: var(--ag-hover); }
.dshAgents .agCodeBlock pre {
  margin: 0;
  padding: 10px 12px;
  overflow-x: auto;
  font-family: var(--ag-mono);
  font-size: 12px;
  line-height: 1.56;
  user-select: text;
}
.dshAgents .agCodeBlock pre code { padding: 0; border: 0; background: transparent; font-size: inherit; }

/* GFM Table */
.dshAgents .agTableWrap { overflow-x: auto; border: var(--ag-rule-soft); border-radius: 8px; }
.dshAgents .agTable { border-collapse: collapse; width: 100%; font-size: 12px; line-height: 1.45; }
.dshAgents .agTable th, .dshAgents .agTable td {
  padding: 6px 10px;
  border-bottom: var(--ag-rule-soft);
  text-align: start;
  vertical-align: top;
}
.dshAgents .agTable tr:last-child td { border-bottom: 0; }
.dshAgents .agTable th { background: var(--ag-surface-2); font-weight: 600; color: var(--ag-ink); }
.dshAgents .agTable tbody tr:hover td { background: color-mix(in srgb, currentColor 2.2%, transparent); }

/* Step Group (flat, no nested card box) */
.dshAgents .agSteps > summary {
  cursor: pointer;
  list-style: none;
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 3px 7px;
  margin-left: -7px;
  max-width: calc(100% + 7px);
  border-radius: 6px;
  font-size: 12px;
  font-weight: 500;
  color: var(--ag-muted);
  user-select: none;
  transition: background .1s ease, color .1s ease;
}
.dshAgents .agSteps > summary::-webkit-details-marker { display: none; }
.dshAgents .agSteps > summary:hover { background: var(--ag-hover); color: var(--ag-ink); }
.dshAgents .agStepsBody {
  margin: 4px 0 2px 5px;
  padding-left: 12px;
  border-left: 1.5px solid var(--ag-border-soft);
  display: flex;
  flex-direction: column;
  gap: 3px;
}

/* Flat Single-line Tool Activity Row */
.dshAgents .agTool { min-width: 0; }
.dshAgents .agTool > summary {
  cursor: pointer;
  list-style: none;
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 3.5px 7px;
  margin-left: -7px;
  border-radius: 6px;
  font-size: 12px;
  color: var(--ag-muted);
  user-select: none;
  min-width: 0;
  transition: background .1s ease, color .1s ease;
}
.dshAgents .agTool > summary::-webkit-details-marker { display: none; }
.dshAgents .agTool > summary:hover { background: var(--ag-hover); color: var(--ag-ink); }
.dshAgents .agTool.isFailed > summary { color: var(--ag-danger); }
.dshAgents .agToolLabel { font-weight: 500; color: var(--ag-ink); flex: 0 0 auto; font-size: 12px; }
.dshAgents .agTool.isFailed .agToolLabel { color: var(--ag-danger); }
.dshAgents .agToolSummary {
  font-family: var(--ag-mono);
  font-size: 11.5px;
  color: var(--ag-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  flex: 1;
  min-width: 0;
}
.dshAgents .agDiffStat {
  font-family: var(--ag-mono);
  font-size: 11px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex: 0 0 auto;
}
.dshAgents .agDiffAdd { color: var(--ag-ok); }
.dshAgents .agDiffDel { color: var(--ag-danger); }
.dshAgents .agToolChevron {
  color: var(--ag-dim);
  display: inline-flex;
  transition: transform .12s ease;
  flex: 0 0 auto;
}
.dshAgents .agTool[open] > summary .agToolChevron,
.dshAgents .agSteps[open] > summary .agToolChevron,
.dshAgents .agThought[open] > summary .agToolChevron { transform: rotate(90deg); }
.dshAgents .agToolDetail {
  margin: 4px 0 6px 6px;
  padding-left: 12px;
  border-left: 1.5px solid var(--ag-border);
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}
.dshAgents .agToolPreHead {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.dshAgents .agToolPreLabel {
  font-size: 10px;
  font-weight: 600;
  letter-spacing: .04em;
  text-transform: uppercase;
  color: var(--ag-dim);
}
.dshAgents .agToolPre {
  margin: 0;
  padding: 7px 10px;
  border-radius: 6px;
  background: var(--ag-surface-2);
  font-family: var(--ag-mono);
  font-size: 11.5px;
  line-height: 1.5;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  max-height: 280px;
  overflow: auto;
  user-select: text;
  color: var(--ag-ink);
}

/* Dual-column Line-Number Diff */
.dshAgents .agDiff {
  font-family: var(--ag-mono);
  font-size: 11.5px;
  line-height: 1.52;
  border-radius: 7px;
  border: var(--ag-rule-soft);
  background: var(--ag-surface-1);
  overflow: auto;
  max-height: 360px;
  user-select: text;
}
.dshAgents .agDiffInner { min-width: max-content; width: 100%; }
.dshAgents .agDiffRow {
  display: grid;
  grid-template-columns: 46px 46px 18px minmax(0, 1fr);
  width: 100%;
}
.dshAgents .agDiffRow.isAdd { background: color-mix(in srgb, var(--ag-ok) 12%, transparent); }
.dshAgents .agDiffRow.isDel { background: color-mix(in srgb, var(--ag-danger) 12%, transparent); }
.dshAgents .agDiffRow.isHunk { background: color-mix(in srgb, var(--ag-brand) 8%, transparent); color: var(--ag-muted); }
.dshAgents .agDiffRow.isMeta { color: var(--ag-dim); background: var(--ag-surface-2); }
.dshAgents .agDiffGutter {
  padding: 0 6px 0 4px;
  text-align: right;
  color: var(--ag-dim);
  user-select: none;
  font-size: 10.5px;
  font-variant-numeric: tabular-nums;
}
.dshAgents .agDiffGutter:nth-child(2) {
  border-right: var(--ag-rule-soft);
  margin-right: 2px;
}
.dshAgents .agDiffSign { text-align: center; user-select: none; font-weight: 600; }
.dshAgents .agDiffRow.isAdd .agDiffSign { color: var(--ag-ok); }
.dshAgents .agDiffRow.isDel .agDiffSign { color: var(--ag-danger); }
.dshAgents .agDiffRow.isFullRow { grid-template-columns: minmax(0, 1fr); min-width: 0; }
.dshAgents .agDiffCode { padding-right: 12px; white-space: pre; }
.dshAgents .agDiffFull { grid-column: 1 / -1; padding: 1px 10px; white-space: pre-wrap; overflow-wrap: anywhere; font-size: 11px; }

/* Low-noise Thinking Row (no purple box) */
.dshAgents .agThought > summary {
  cursor: pointer;
  list-style: none;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 2.5px 7px;
  margin-left: -7px;
  border-radius: 6px;
  font-size: 12px;
  font-style: italic;
  color: var(--ag-dim);
  user-select: none;
}
.dshAgents .agThought > summary::-webkit-details-marker { display: none; }
.dshAgents .agThought > summary:hover { color: var(--ag-muted); background: var(--ag-hover); }
.dshAgents .agThoughtPreview { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; min-width: 0; font-style: italic; }
.dshAgents .agThoughtBody {
  margin: 4px 0 6px 6px;
  padding: 2px 0 2px 12px;
  border-left: 1.5px solid var(--ag-border-soft);
  font-size: 12px;
  line-height: 1.56;
  color: var(--ag-muted);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  max-height: 260px;
  overflow: auto;
  user-select: text;
}

/* Context & Turn divider */
.dshAgents .agContextRow > summary {
  cursor: pointer;
  list-style: none;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 11px;
  color: var(--ag-dim);
  padding: 2px 6px;
  margin-left: -6px;
  border-radius: 5px;
  user-select: none;
}
.dshAgents .agContextRow > summary::-webkit-details-marker { display: none; }
.dshAgents .agContextRow > summary:hover { color: var(--ag-muted); background: var(--ag-hover); }
.dshAgents .agTurnDivider {
  display: flex;
  align-items: center;
  gap: 10px;
  font-size: 10.5px;
  color: var(--ag-dim);
  padding: 2px 0;
}
.dshAgents .agTurnDivider::before, .dshAgents .agTurnDivider::after {
  content: '';
  flex: 1;
  height: 1px;
  background: var(--ag-border-soft);
}
.dshAgents .agTurnDivider.isFailed { color: var(--ag-danger); }

/* Live Activity Row */
.dshAgents .agLiveRow {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  color: var(--ag-muted);
  padding: 4px 0;
  max-width: 100%;
  min-width: 0;
}
.dshAgents .agLiveRow.isRetrying {
  color: var(--ag-warn);
  padding: 5px 10px;
  border-radius: 7px;
  background: color-mix(in srgb, var(--ag-warn) 10%, transparent);
  border: 1px solid color-mix(in srgb, var(--ag-warn) 28%, transparent);
  width: fit-content;
}
.dshAgents .agLiveLabel {
  min-width: 0;
  flex: 0 1 auto;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
@media (prefers-reduced-motion: no-preference) and (forced-colors: none) {
  .dshAgents .agLiveRow:not(.isRetrying) .agLiveLabel {
    background: linear-gradient(90deg, var(--ag-muted) 0%, var(--ag-muted) 35%, var(--ag-ink) 50%, var(--ag-muted) 65%, var(--ag-muted) 100%);
    background-size: 220% 100%;
    -webkit-background-clip: text;
    background-clip: text;
    -webkit-text-fill-color: transparent;
    animation: dshAgShimmer 2.1s linear infinite;
  }
}
.dshAgents .agLiveTime {
  font-family: var(--ag-mono);
  font-size: 11px;
  color: var(--ag-dim);
  font-variant-numeric: tabular-nums;
  flex-shrink: 0;
}
.dshAgents .agApprovalInline {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 10px;
  border-radius: 7px;
  border-left: 2px solid var(--ag-warn);
  background: color-mix(in srgb, var(--ag-warn) 8%, transparent);
  font-size: 12px;
  color: var(--ag-warn);
}

/* Images */
.dshAgents .agImgGallery { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 4px; }
.dshAgents .agImgCard {
  padding: 0;
  border-radius: 7px;
  border: var(--ag-rule-soft);
  overflow: hidden;
  background: var(--ag-surface-2);
  max-width: 160px;
  max-height: 120px;
  display: inline-flex;
}
.dshAgents .agImgThumb { display: block; max-width: 160px; max-height: 120px; object-fit: cover; }

/* Docked Bottom Area (Interactions + Composer) */
.dshAgents .agDock {
  padding: 0 24px 14px;
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  gap: 0;
  position: relative;
}
.dshAgents .agDockInner {
  width: 100%;
  max-width: var(--ag-col-max);
  margin: 0 auto;
  display: flex;
  flex-direction: column;
  position: relative;
}
.dshAgents .agDockCards {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-bottom: 8px;
  max-height: 36vh;
  overflow-y: auto;
}
.dshAgents .agInteractionCard {
  padding: 12px 14px;
  border-radius: 12px;
  border: var(--ag-rule);
  background: var(--ag-surface-1);
  box-shadow: var(--ag-shadow-card);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.dshAgents .agInteractionCard.isApproval {
  border-left: 3px solid var(--ag-warn);
}
.dshAgents .agInteractionCard.isQuestion {
  border-left: 3px solid var(--ag-brand);
}
.dshAgents .agInteractionCard.isQuestion .agInteractionTitle {
  color: var(--ag-ink);
}
.dshAgents .agInteractionHead { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 12px; }
.dshAgents .agQuestionCountdown {
  margin-left: auto;
  font-family: var(--ag-mono);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  padding: 1px 7px;
  border-radius: 999px;
  color: var(--ag-muted);
  background: var(--ag-surface-3);
}
.dshAgents .agQuestionCountdown.isUrgent {
  color: var(--ag-warn);
  background: color-mix(in srgb, var(--ag-warn) 16%, transparent);
}
.dshAgents .agInteractionTitle { font-weight: 600; color: var(--ag-warn); display: inline-flex; align-items: center; gap: 5px; }
.dshAgents .agInteractionSummary { font-size: 12.5px; color: var(--ag-ink); overflow-wrap: anywhere; }
.dshAgents .agInteractionActions { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.dshAgents .agInteractionWarn { font-size: 11.5px; color: var(--ag-warn); }
.dshAgents .agInteractionErr { font-size: 11.5px; color: var(--ag-danger); }
.dshAgents .agQuestionField { display: flex; flex-direction: column; gap: 5px; }
.dshAgents .agQuestionLabel { font-size: 12.5px; font-weight: 500; color: var(--ag-ink); }
.dshAgents .agQuestionOpts { display: flex; flex-wrap: wrap; gap: 6px; }
.dshAgents .agQuestionOpt {
  display: inline-flex;
  align-items: flex-start;
  gap: 7px;
  padding: 6px 10px;
  border-radius: 7px;
  border: var(--ag-rule);
  background: var(--ag-surface-1);
  font-size: 12px;
  color: var(--ag-ink);
}
.dshAgents .agQuestionOpt:hover:not(:disabled) { background: var(--ag-hover); }
.dshAgents .agQuestionOpt.isSelected {
  border-color: color-mix(in srgb, var(--ag-brand) 60%, transparent);
  background: color-mix(in srgb, var(--ag-brand) 10%, var(--ag-surface-1));
  color: var(--ag-brand);
}
.dshAgents .agQuestionNum {
  font-family: var(--ag-mono);
  font-size: 10px;
  line-height: 16px;
  min-width: 16px;
  text-align: center;
  border-radius: 4px;
  background: var(--ag-surface-2);
  color: var(--ag-dim);
  flex: 0 0 auto;
}
.dshAgents .agQuestionOpt.isSelected .agQuestionNum { background: var(--ag-brand); color: #fff; }
.dshAgents .agQuestionDesc { display: block; font-size: 11px; color: var(--ag-dim); }
.dshAgents .agNoticeStrip {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  padding: 7px 11px;
  border-radius: 9px;
  border: var(--ag-rule);
  background: var(--ag-surface-2);
  font-size: 12px;
  color: var(--ag-muted);
}
.dshAgents .agNoticeStrip.isOk { border-color: color-mix(in srgb, var(--ag-ok) 36%, transparent); color: var(--ag-ok); background: color-mix(in srgb, var(--ag-ok) 6%, var(--ag-surface-1)); }
.dshAgents .agNoticeStrip.isWarn { border-color: color-mix(in srgb, var(--ag-warn) 42%, transparent); color: var(--ag-warn); background: color-mix(in srgb, var(--ag-warn) 7%, var(--ag-surface-1)); }
.dshAgents .agNoticeStrip.isErr { border-color: color-mix(in srgb, var(--ag-danger) 40%, transparent); color: var(--ag-danger); background: color-mix(in srgb, var(--ag-danger) 6%, var(--ag-surface-1)); }
.dshAgents .agNoticeStrip.isRunning { border-color: color-mix(in srgb, var(--ag-brand) 36%, transparent); color: var(--ag-brand); background: color-mix(in srgb, var(--ag-brand) 6%, var(--ag-surface-1)); }
.dshAgents .agNoticeText { flex: 1; min-width: 120px; }

/* Todo progress thin bar */
.dshAgents .agTodoBar {
  margin-bottom: 6px;
  border-radius: 8px;
  border: var(--ag-rule-soft);
  background: var(--ag-surface-2);
}
.dshAgents .agTodoBar > summary {
  cursor: pointer;
  list-style: none;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 5px 10px;
  font-size: 11.5px;
  color: var(--ag-muted);
  user-select: none;
}
.dshAgents .agTodoBar > summary::-webkit-details-marker { display: none; }
.dshAgents .agTodoTrack { width: 52px; height: 3.5px; border-radius: 999px; background: var(--ag-surface-3); overflow: hidden; flex: 0 0 auto; }
.dshAgents .agTodoFill { height: 100%; background: var(--ag-brand); transition: width .2s ease; }
.dshAgents .agTodoFill.isDone { background: var(--ag-ok); }
.dshAgents .agTodoList { border-top: var(--ag-rule-soft); padding: 6px 10px 8px; display: flex; flex-direction: column; gap: 3px; max-height: 150px; overflow-y: auto; }
.dshAgents .agTodoItem { display: flex; align-items: baseline; gap: 7px; font-size: 12px; color: var(--ag-ink); }
.dshAgents .agTodoItem.isDone { color: var(--ag-dim); text-decoration: line-through; }
.dshAgents .agTodoItem.isActive { color: var(--ag-brand); font-weight: 500; }

/* Queued Follow-ups Dock */
.dshAgents .agQueueDock {
  margin-bottom: 6px;
  border-radius: 9px;
  border: var(--ag-rule-soft);
  background: var(--ag-surface-2);
  overflow: hidden;
}
.dshAgents .agQueueHead {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 5px 10px;
  border-bottom: var(--ag-rule-soft);
  font-size: 11px;
  color: var(--ag-muted);
}
.dshAgents .agQueueTitleWrap { display: flex; align-items: center; gap: 6px; min-width: 0; }
.dshAgents .agQueueTitle { font-weight: 600; color: var(--ag-ink); font-variant-numeric: tabular-nums; }
.dshAgents .agQueuePausedBadge {
  font-size: 10px;
  font-weight: 600;
  color: var(--ag-warn);
  background: color-mix(in srgb, var(--ag-warn) 12%, transparent);
  border: 1px solid color-mix(in srgb, var(--ag-warn) 34%, transparent);
  padding: 1px 6px;
  border-radius: 999px;
}
.dshAgents .agQueueHeadActions { display: flex; align-items: center; gap: 4px; flex: 0 0 auto; }
.dshAgents .agQueueHeadBtn {
  height: 20px;
  padding: 0 7px;
  border-radius: 5px;
  font-size: 10.5px;
  font-weight: 500;
  color: var(--ag-muted);
  border: var(--ag-rule-soft);
  background: var(--ag-surface-1);
}
.dshAgents .agQueueHeadBtn:hover:not(:disabled) { color: var(--ag-ink); background: var(--ag-hover); }
.dshAgents .agQueueHeadBtn.isPrimary {
  color: var(--ag-brand);
  border-color: color-mix(in srgb, var(--ag-brand) 38%, transparent);
  background: color-mix(in srgb, var(--ag-brand) 10%, var(--ag-surface-1));
}
.dshAgents .agQueueRowError {
  padding: 4px 10px;
  font-size: 11px;
  color: var(--ag-danger);
  border-bottom: var(--ag-rule-soft);
  background: color-mix(in srgb, var(--ag-danger) 6%, transparent);
}
.dshAgents .agQueueList { display: flex; flex-direction: column; max-height: 168px; overflow-y: auto; }
.dshAgents .agQueueRow {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 5px 8px 5px 10px;
  min-width: 0;
  font-size: 12px;
  color: var(--ag-ink);
}
.dshAgents .agQueueRow + .agQueueRow { border-top: var(--ag-rule-soft); }
.dshAgents .agQueueRow.isEditing { align-items: flex-start; padding-top: 6px; padding-bottom: 6px; }
.dshAgents .agQueueRow.isUnconfirmed { background: color-mix(in srgb, var(--ag-warn) 6%, transparent); }
.dshAgents .agQueueRow.isErr { background: color-mix(in srgb, var(--ag-danger) 6%, transparent); }
.dshAgents .agQueueIndex {
  min-width: 16px;
  height: 16px;
  border-radius: 999px;
  font-size: 10px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: var(--ag-surface-3);
  color: var(--ag-muted);
  flex: 0 0 auto;
}
.dshAgents .agQueueText { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dshAgents .agQueueMeta {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  font-size: 10.5px;
  color: var(--ag-dim);
  flex: 0 0 auto;
  font-variant-numeric: tabular-nums;
}
.dshAgents .agQueueMeta.isActive { color: var(--ag-brand); }
.dshAgents .agQueueMeta.isWarn { color: var(--ag-warn); font-weight: 500; }
.dshAgents .agQueueMeta.isErr { color: var(--ag-danger); font-weight: 600; }
.dshAgents .agQueueActions { display: flex; align-items: center; gap: 3px; flex: 0 0 auto; }
.dshAgents .agQueueSteerBtn {
  height: 22px;
  padding: 0 7px;
  border-radius: 5px;
  font-size: 10.5px;
  font-weight: 500;
  display: inline-flex;
  align-items: center;
  gap: 3px;
  color: var(--ag-ink);
  border: var(--ag-rule-soft);
  background: var(--ag-surface-1);
}
.dshAgents .agQueueSteerBtn:hover:not(:disabled) {
  background: color-mix(in srgb, var(--ag-brand) 10%, var(--ag-surface-1));
  border-color: color-mix(in srgb, var(--ag-brand) 40%, transparent);
  color: var(--ag-brand);
}
.dshAgents .agQueueSteerBtn:disabled { opacity: .45; cursor: not-allowed; }
.dshAgents .agQueueEditBox { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 3px; }
.dshAgents .agQueueEditInput {
  width: 100%;
  min-height: 40px;
  max-height: 110px;
  resize: vertical;
  padding: 4px 7px;
  border-radius: 6px;
  border: var(--ag-rule);
  background: var(--ag-surface-1);
  color: var(--ag-ink);
  font-size: 12px;
  line-height: 1.45;
  outline: none;
}
.dshAgents .agQueueEditInput:focus {
  border-color: color-mix(in srgb, var(--ag-brand) 52%, transparent);
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--ag-brand) 10%, transparent);
}
.dshAgents .agQueueEditHint { font-size: 10.5px; color: var(--ag-dim); }

/* Unified Floating Composer */
.dshAgents .agComposer {
  position: relative;
  border-radius: 16px;
  border: var(--ag-rule);
  background: var(--ag-surface-1);
  box-shadow: var(--ag-shadow-composer);
  padding: 11px 13px 9px;
  display: flex;
  flex-direction: column;
  gap: 7px;
  transition: border-color .14s ease, background .14s ease, box-shadow .14s ease;
}
.dshAgents .agComposer:focus-within:not(.isDragOver) {
  border-color: color-mix(in srgb, var(--ag-ink) 26%, transparent);
  box-shadow: 0 6px 24px color-mix(in srgb, #000 9%, transparent), 0 0 0 1px color-mix(in srgb, var(--ag-ink) 8%, transparent);
}
body[data-ds-dark-theme]:not([data-ds-dark-theme="false"]) .dshAgents .agComposer {
  background: var(--ag-surface-2);
}
body[data-ds-dark-theme]:not([data-ds-dark-theme="false"]) .dshAgents .agComposer:focus-within:not(.isDragOver) {
  border-color: color-mix(in srgb, var(--ag-ink) 28%, transparent);
  box-shadow: 0 8px 28px color-mix(in srgb, #000 42%, transparent), 0 0 0 1px color-mix(in srgb, var(--ag-ink) 10%, transparent);
}
@media (prefers-color-scheme: dark) {
  :root:not([data-ds-theme-source="light"]) .dshAgents .agComposer {
    background: var(--ag-surface-2);
  }
  :root:not([data-ds-theme-source="light"]) .dshAgents .agComposer:focus-within:not(.isDragOver) {
    border-color: color-mix(in srgb, var(--ag-ink) 28%, transparent);
    box-shadow: 0 8px 28px color-mix(in srgb, #000 42%, transparent), 0 0 0 1px color-mix(in srgb, var(--ag-ink) 10%, transparent);
  }
}
.dshAgents .agComposerTarget {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 10.5px;
  color: var(--ag-dim);
  padding: 0 2px;
}
.dshAgents .agComposerTargetText { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dshAgents .agComposer textarea {
  width: 100%;
  min-height: 44px;
  max-height: 240px;
  resize: none;
  overflow-y: auto;
  padding: 1px 2px;
  line-height: 1.54;
  font-size: 13.5px;
  color: var(--ag-ink);
  outline: none;
}
.dshAgents .agComposer textarea:focus-visible { outline: none; }
.dshAgents .agComposerBar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  flex-wrap: wrap;
}
.dshAgents .agComposerLeft, .dshAgents .agComposerRight {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
  min-width: 0;
}
.dshAgents .agPillBtn {
  height: 26px;
  padding: 0 8px;
  border-radius: 6px;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11.5px;
  font-weight: 500;
  color: var(--ag-muted);
  background: transparent;
  border: 1px solid transparent;
  max-width: 220px;
  white-space: nowrap;
  transition: background .1s ease, color .1s ease, border-color .1s ease;
}
.dshAgents .agPillBtn:hover:not(:disabled) { background: var(--ag-hover); color: var(--ag-ink); }
.dshAgents .agPillBtn.isOpen { background: var(--ag-active); color: var(--ag-ink); }
.dshAgents .agPillBtn.isDanger { color: var(--ag-warn); border-color: color-mix(in srgb, var(--ag-warn) 36%, transparent); background: color-mix(in srgb, var(--ag-warn) 8%, transparent); }
.dshAgents .agPillBtnLabel { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.dshAgents .agPillBtnMeta {
  font-size: 10.5px;
  color: var(--ag-dim);
  padding: 0 4.5px;
  border-radius: 4px;
  background: color-mix(in srgb, currentColor 5%, transparent);
  flex: 0 0 auto;
  white-space: nowrap;
}
.dshAgents .agContextRingBtn {
  height: 26px;
  padding: 0 6px;
  border-radius: 6px;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  color: var(--ag-muted);
}
.dshAgents button.agContextRingBtn:hover:not(:disabled) { background: var(--ag-hover); color: var(--ag-ink); }
.dshAgents .agContextRingBtn.isWarn { color: var(--ag-warn); }
.dshAgents .agContextRingBtn.isDanger { color: var(--ag-danger); }
.dshAgents .agSendBtn {
  width: 30px;
  height: 30px;
  border-radius: 999px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: var(--ag-action-bg);
  color: var(--ag-action-fg);
  flex: 0 0 auto;
  transition: background .12s ease, color .12s ease, transform .1s ease;
}
.dshAgents .agSendBtn:hover:not(:disabled) { background: color-mix(in srgb, var(--ag-action-bg) 84%, var(--ag-action-fg)); }
.dshAgents .agSendBtn.isStop { background: color-mix(in srgb, var(--ag-danger) 14%, transparent); color: var(--ag-danger); border: 1px solid color-mix(in srgb, var(--ag-danger) 32%, transparent); }
.dshAgents .agSendBtn.isStop:hover:not(:disabled) { background: color-mix(in srgb, var(--ag-danger) 22%, transparent); }
.dshAgents .agSendBtn.isQueue { background: var(--ag-action-bg); color: var(--ag-action-fg); }
.dshAgents .agSendBtn:disabled,
.dshAgents .agSendBtn.isQueue:disabled { background: var(--ag-surface-3); color: var(--ag-dim); opacity: 1; }
.dshAgents .agSendBtn.isStop:disabled { opacity: 0.42; }
.dshAgents .agComposer.isDragOver {
  border-color: var(--ag-brand);
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--ag-brand) 22%, transparent);
}
.dshAgents .agUploadFileIcon {
  width: 24px;
  height: 24px;
  border-radius: 4px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: var(--ag-surface-2);
  color: var(--ag-muted);
  flex: 0 0 auto;
}
.dshAgents .agUploadMeta {
  font-family: var(--ag-mono);
  font-size: 10px;
  color: var(--ag-dim);
  flex: 0 0 auto;
}
.dshAgents .agMathBlock {
  margin: 8px 0;
  padding: 10px 14px;
  overflow-x: auto;
  text-align: center;
  border-radius: 8px;
  background: color-mix(in srgb, var(--ag-surface-2) 65%, transparent);
  border: var(--ag-rule-soft);
}
.dshAgents .agMathMl { font-size: 1.05em; color: var(--ag-ink); }
.dshAgents .agMathMl.isDisplay { display: block; margin: 0 auto; }
.dshAgents .agMathFallback { font-family: var(--ag-mono); font-size: 0.9em; color: var(--ag-muted); }
.dshAgents .agMathFallbackBlock {
  margin: 0;
  text-align: start;
  font-family: var(--ag-mono);
  font-size: 12px;
  color: var(--ag-muted);
  white-space: pre-wrap;
}
.dshAgents .agMermaidHeadActions { display: inline-flex; align-items: center; gap: 8px; }
.dshAgents .agMermaidBody {
  padding: 12px;
  overflow-x: auto;
  display: flex;
  justify-content: center;
  background: var(--ag-surface-1);
}
.dshAgents .agMermaidSvg {
  max-width: 100%;
  height: auto;
  display: block;
}
.dshAgents .agQueueBtn {
  height: 28px;
  padding: 0 10px;
  border-radius: 8px;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11.5px;
  font-weight: 500;
  background: var(--ag-brand);
  color: #fff;
}
.dshAgents .agQueueBtn:hover:not(:disabled) { background: color-mix(in srgb, var(--ag-brand) 88%, #000); }
.dshAgents .agUploadStrip { display: flex; flex-wrap: wrap; gap: 6px; padding-bottom: 2px; }
.dshAgents .agUploadChip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 3px 6px 3px 3px;
  border-radius: 7px;
  border: var(--ag-rule-soft);
  background: var(--ag-surface-1);
  font-size: 11.5px;
  max-width: 210px;
}
.dshAgents .agUploadChip.isUnknown { border-color: color-mix(in srgb, var(--ag-warn) 48%, transparent); }
.dshAgents .agUploadChip.isErr { border-color: color-mix(in srgb, var(--ag-danger) 48%, transparent); }
.dshAgents .agUploadThumb { width: 26px; height: 26px; border-radius: 4px; object-fit: cover; flex: 0 0 auto; }
.dshAgents .agUploadName { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 120px; }
.dshAgents .agUploadNote { font-size: 11px; color: var(--ag-dim); }
.dshAgents .agUploadNote.isWarn { color: var(--ag-warn); }
.dshAgents .agUploadNote.isErr { color: var(--ag-danger); }
.dshAgents .agAutocomplete {
  position: absolute;
  left: 0;
  right: 0;
  bottom: calc(100% + 6px);
  z-index: 30;
  background: var(--ag-surface-1);
  border: var(--ag-rule);
  border-radius: 10px;
  box-shadow: var(--ag-shadow-pop);
  max-height: 240px;
  overflow-y: auto;
  padding: 4px;
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.dshAgents .agAcHead { padding: 4px 8px; font-size: 10px; font-weight: 600; color: var(--ag-dim); text-transform: uppercase; letter-spacing: .04em; }
.dshAgents .agAcItem {
  width: 100%;
  border-radius: 6px;
  padding: 6px 8px;
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 10px;
  font-size: 12px;
}
.dshAgents .agAcItem.isSelected, .dshAgents .agAcItem:hover { background: var(--ag-active); color: var(--ag-ink); }
.dshAgents .agAcMain { font-family: var(--ag-mono); font-size: 11.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dshAgents .agAcDesc { font-size: 11px; color: var(--ag-dim); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 55%; }

/* Popover */
.dshAgents .agPopWrap { position: relative; display: inline-flex; }
.dshAgents .agPopover {
  position: absolute;
  z-index: 40;
  min-width: 210px;
  max-width: 320px;
  background: var(--ag-surface-1);
  border: var(--ag-rule);
  border-radius: 11px;
  box-shadow: var(--ag-shadow-pop);
  padding: 4px;
  display: flex;
  flex-direction: column;
  gap: 1px;
  animation: dshAgPopIn .12s ease-out;
}
.dshAgents .agPopover.isUp { bottom: calc(100% + 6px); }
.dshAgents .agPopover.isDown { top: calc(100% + 6px); }
.dshAgents .agPopover.isLeft { left: 0; }
.dshAgents .agPopover.isRight { right: 0; }
.dshAgents .agPopSearch {
  width: 100%;
  padding: 6px 8px;
  border-bottom: var(--ag-rule-soft);
  margin-bottom: 3px;
  font-size: 12px;
  outline: none;
}
.dshAgents .agPopSearch:focus-visible { outline: none; }
.dshAgents .agPopList { max-height: 260px; overflow-y: auto; display: flex; flex-direction: column; gap: 1px; }
.dshAgents .agPopGroupLabel { padding: 5px 8px 2px; font-size: 10px; font-weight: 600; letter-spacing: .04em; text-transform: uppercase; color: var(--ag-dim); }
.dshAgents .agPopSep { height: 1px; background: var(--ag-border-soft); margin: 3px 6px; }
.dshAgents .agPopItem {
  width: 100%;
  padding: 6px 8px;
  border-radius: 6px;
  display: flex;
  align-items: flex-start;
  gap: 8px;
  font-size: 12px;
  color: var(--ag-ink);
}
.dshAgents .agPopItem:hover:not(:disabled), .dshAgents .agPopItem.isActive { background: var(--ag-hover); }
.dshAgents .agPopItem.isSelected { font-weight: 500; }
.dshAgents .agPopItem.isDanger { color: var(--ag-danger); }
.dshAgents .agPopItem.isWarn { color: var(--ag-warn); }
.dshAgents .agPopItemBody { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 1px; }
.dshAgents .agPopItemDesc { font-size: 10.5px; color: var(--ag-dim); line-height: 1.35; }
.dshAgents .agPopCheck { width: 14px; display: inline-flex; justify-content: center; padding-top: 2px; color: var(--ag-brand); flex: 0 0 auto; }
.dshAgents .agEffortBox {
  margin-top: 4px;
  padding: 6px 4px 2px;
  border-top: var(--ag-rule-soft);
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.dshAgents .agEffortLabel {
  padding: 0 4px;
  font-size: 10px;
  font-weight: 600;
  letter-spacing: .04em;
  text-transform: uppercase;
  color: var(--ag-dim);
}
.dshAgents .agEffortSeg {
  display: flex;
  flex-wrap: wrap;
  gap: 2px;
  padding: 3px;
  border-radius: 7px;
  background: var(--ag-surface-2);
}
.dshAgents .agEffortBtn {
  flex: 1 1 auto;
  text-align: center;
  padding: 4px 7px;
  border-radius: 5px;
  font-size: 11px;
  color: var(--ag-muted);
  white-space: nowrap;
}
.dshAgents .agEffortBtn:hover:not(:disabled) { color: var(--ag-ink); }
.dshAgents .agEffortBtn.isSelected { background: var(--ag-surface-1); color: var(--ag-ink); font-weight: 600; box-shadow: 0 1px 2px color-mix(in srgb, #000 10%, transparent); }

/* Workspace Home / Empty Hero */
.dshAgents .agHomeScroll { flex: 1; min-height: 0; overflow-y: auto; padding: 36px 24px 28px; display: flex; flex-direction: column; }
.dshAgents .agHomeInner { width: 100%; max-width: var(--ag-col-max); margin: 0 auto; display: flex; flex-direction: column; gap: 22px; }
.dshAgents .agHomeHero { display: flex; flex-direction: column; align-items: center; text-align: center; gap: 9px; padding-top: 16px; }
.dshAgents .agHomeBadge {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 3px 9px;
  border-radius: 999px;
  border: var(--ag-rule-soft);
  background: var(--ag-surface-2);
  font-size: 11.5px;
  color: var(--ag-muted);
}
.dshAgents .agHomeBadgeSep { color: var(--ag-dim); }
.dshAgents .agHomeTitle { margin: 0; font-size: 22px; font-weight: 600; letter-spacing: -.025em; }
.dshAgents .agHomeMeta { display: inline-flex; align-items: center; gap: 8px; font-size: 12px; color: var(--ag-dim); flex-wrap: wrap; justify-content: center; }
.dshAgents .agHomeHeroActions { display: flex; align-items: center; gap: 6px; margin-top: 2px; }
.dshAgents .agRecentSection { display: flex; flex-direction: column; gap: 8px; }
.dshAgents .agRecentBar { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
.dshAgents .agRecentLabel { font-size: 11px; font-weight: 600; letter-spacing: .04em; text-transform: uppercase; color: var(--ag-dim); display: inline-flex; align-items: center; gap: 6px; }
.dshAgents .agSearchBar { display: flex; align-items: center; gap: 6px; flex: 0 1 360px; min-width: 220px; }
.dshAgents .agSearchWrap { position: relative; display: flex; align-items: center; flex: 1; min-width: 0; }
.dshAgents .agSearchIcon { position: absolute; left: 9px; color: var(--ag-dim); pointer-events: none; display: inline-flex; }
.dshAgents .agSearchInput {
  width: 100%;
  height: 28px;
  padding: 0 26px 0 28px;
  border-radius: 7px;
  border: var(--ag-rule);
  background: var(--ag-surface-1);
  font-size: 12px;
  color: var(--ag-ink);
  transition: border-color .12s ease, box-shadow .12s ease;
}
.dshAgents .agSearchInput:hover { border-color: color-mix(in srgb, currentColor 20%, transparent); }
.dshAgents .agSearchInput:focus {
  outline: none;
  border-color: color-mix(in srgb, var(--ag-brand) 60%, transparent);
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--ag-brand) 12%, transparent);
}
.dshAgents .agSearchClear {
  position: absolute;
  right: 4px;
  width: 20px;
  height: 20px;
  border-radius: 5px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--ag-dim);
}
.dshAgents .agSearchClear:hover { background: var(--ag-hover); color: var(--ag-ink); }
.dshAgents .agRecentList { border: var(--ag-rule-soft); border-radius: 10px; overflow: hidden; display: flex; flex-direction: column; }
.dshAgents .agRecentRow {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 0 8px 0 0;
  border-bottom: var(--ag-rule-soft);
  transition: background .1s ease;
}
.dshAgents .agRecentRow:last-child { border-bottom: 0; }
.dshAgents .agRecentRow:hover { background: var(--ag-hover); }
.dshAgents .agRecentMain {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 9px;
  padding: 9px 12px;
  font-size: 12.5px;
}
.dshAgents .agRecentTitle { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 500; }
.dshAgents .agRecentMeta { font-size: 11px; color: var(--ag-dim); font-variant-numeric: tabular-nums; display: inline-flex; align-items: center; gap: 7px; flex: 0 0 auto; }
.dshAgents .agRecentActions { display: inline-flex; align-items: center; gap: 2px; opacity: 0; transition: opacity .1s ease; }
.dshAgents .agRecentRow:hover .agRecentActions, .dshAgents .agRecentRow:focus-within .agRecentActions { opacity: 1; }
.dshAgents .agTag { font-size: 10px; padding: 1px 5px; border-radius: 4px; background: var(--ag-surface-2); color: var(--ag-muted); border: var(--ag-rule-soft); }

.dshAgents .agEmptyStage {
  margin: auto;
  text-align: center;
  padding: 40px 24px;
  max-width: 420px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
}
.dshAgents .agEmptyEmblem {
  width: 52px;
  height: 52px;
  border-radius: 14px;
  border: var(--ag-rule-soft);
  background: var(--ag-surface-2);
  color: var(--ag-muted);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  margin-bottom: 6px;
  box-shadow: var(--ag-shadow-card);
}
.dshAgents .agEmptyStage h2 { margin: 0; font-size: 16px; font-weight: 600; letter-spacing: -.01em; }
.dshAgents .agEmptyStage p { margin: 0; font-size: 12.5px; color: var(--ag-muted); line-height: 1.55; }
.dshAgents .agEmptyActions { display: flex; gap: 8px; flex-wrap: wrap; justify-content: center; margin-top: 6px; }

/* Command Palette & Modals */
.dshAgents .agBackdrop {
  position: absolute;
  inset: 0;
  z-index: 60;
  background: color-mix(in srgb, #000 38%, transparent);
  -webkit-backdrop-filter: blur(4px);
  backdrop-filter: blur(4px);
  display: flex;
  align-items: flex-start;
  justify-content: center;
  padding: clamp(14px, 8%, 72px) 16px 20px;
}
.dshAgents .agBackdrop.isCenter { align-items: center; padding: 20px; }
.dshAgents .agPalette {
  width: min(560px, 100%);
  max-height: min(76%, 560px);
  display: flex;
  flex-direction: column;
  border-radius: 14px;
  border: var(--ag-rule);
  background: var(--ag-surface-1);
  box-shadow: var(--ag-shadow-modal);
  overflow: hidden;
  animation: dshAgPopIn .14s ease-out;
}
.dshAgents .agPaletteHead {
  display: flex;
  align-items: center;
  gap: 9px;
  padding: 11px 14px;
  border-bottom: var(--ag-rule-soft);
  color: var(--ag-dim);
}
.dshAgents .agPaletteInput { flex: 1; min-width: 0; height: 22px; line-height: 22px; font-size: 13.5px; color: var(--ag-ink); outline: none; }
.dshAgents .agPaletteInput:focus-visible { outline: none; }
.dshAgents .agPaletteList { flex: 1; min-height: 0; overflow-y: auto; padding: 6px; display: flex; flex-direction: column; gap: 1px; }
.dshAgents .agPaletteGroup { padding: 7px 8px 3px; font-size: 10px; font-weight: 600; letter-spacing: .04em; text-transform: uppercase; color: var(--ag-dim); }
.dshAgents .agPaletteRow {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 9px;
  padding: 7px 9px;
  border-radius: 7px;
  font-size: 12.5px;
  color: var(--ag-ink);
}
.dshAgents .agPaletteRow.isActive, .dshAgents .agPaletteRow:hover { background: var(--ag-active); }
.dshAgents .agPaletteMain { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dshAgents .agPaletteSub { font-size: 11px; color: var(--ag-dim); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 42%; }
.dshAgents .agPaletteEmpty { padding: 28px 16px; text-align: center; font-size: 12px; color: var(--ag-dim); }

.dshAgents .agModal {
  width: min(460px, 100%);
  max-height: calc(100% - 32px);
  overflow-y: auto;
  border-radius: 14px;
  border: var(--ag-rule);
  background: var(--ag-surface-1);
  box-shadow: var(--ag-shadow-modal);
  padding: 20px;
  display: flex;
  flex-direction: column;
  gap: 11px;
  animation: dshAgPopIn .14s ease-out;
}
.dshAgents .agModal.isWarning { border-top: 2.5px solid var(--ag-warn); }
.dshAgents .agModal.isDanger { border-top: 2.5px solid var(--ag-danger); }
.dshAgents .agModalHead { display: flex; align-items: center; gap: 9px; }
.dshAgents .agModalHead h3 { margin: 0; font-size: 14.5px; font-weight: 600; }
.dshAgents .agModalMeta {
  font-family: var(--ag-mono);
  font-size: 11px;
  color: var(--ag-muted);
  background: var(--ag-surface-2);
  border: var(--ag-rule-soft);
  border-radius: 7px;
  padding: 8px 10px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.dshAgents .agModalBody { margin: 0; font-size: 12.5px; color: var(--ag-muted); line-height: 1.58; white-space: pre-wrap; overflow-wrap: anywhere; }
.dshAgents .agModalInput {
  width: 100%;
  height: 34px;
  padding: 0 10px;
  border-radius: 7px;
  border: var(--ag-rule);
  background: var(--ag-surface-2);
  font-size: 12.5px;
}
.dshAgents .agModalActions { display: flex; justify-content: flex-end; gap: 7px; margin-top: 4px; }
.dshAgents .agDirList {
  max-height: 210px;
  overflow-y: auto;
  border: var(--ag-rule-soft);
  border-radius: 8px;
  background: var(--ag-surface-2);
  padding: 4px;
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.dshAgents .agDirEntry { width: 100%; padding: 5px 8px; border-radius: 5px; display: flex; align-items: center; gap: 6px; font-size: 12px; }
.dshAgents .agDirEntry:hover:not(:disabled) { background: var(--ag-hover); }
.dshAgents .agDirCrumbs { display: flex; align-items: center; flex-wrap: wrap; gap: 3px; }
.dshAgents .agDirCrumb { padding: 2px 5px; border-radius: 4px; font-size: 11px; color: var(--ag-muted); }
.dshAgents .agDirCrumb:hover:not(:disabled) { background: var(--ag-hover); color: var(--ag-ink); }
.dshAgents .agLightbox {
  max-width: calc(100% - 20px);
  max-height: calc(100% - 20px);
  overflow: hidden;
  background: var(--ag-surface-1);
  border: var(--ag-rule);
  border-radius: 12px;
  padding: 10px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  box-shadow: var(--ag-shadow-modal);
}
.dshAgents .agLightboxImg { max-width: 100%; max-height: 100%; min-height: 0; flex: 0 1 auto; object-fit: contain; border-radius: 6px; }
.dshAgents .agRemoteSearchBox {
  border: var(--ag-rule);
  border-radius: 10px;
  background: var(--ag-surface-1);
  overflow: hidden;
  display: flex;
  flex-direction: column;
}
.dshAgents .agRemoteSearchHead {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 8px 6px 12px;
  background: var(--ag-surface-2);
  border-bottom: var(--ag-rule-soft);
  font-size: 11px;
  font-weight: 500;
  color: var(--ag-muted);
}
.dshAgents .agRemoteSearchList { max-height: 280px; overflow-y: auto; display: flex; flex-direction: column; }
.dshAgents .agRemoteSearchHit {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 8px 12px;
  border-bottom: var(--ag-rule-soft);
  font-size: 12.5px;
  color: var(--ag-ink);
  transition: background .1s ease;
}
.dshAgents .agRemoteSearchHit:last-child { border-bottom: 0; }
.dshAgents .agRemoteSearchHit:hover { background: var(--ag-hover); }
.dshAgents .agRemoteSearchHitMain { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.dshAgents .agRemoteSearchHitTitle { font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--ag-ink); }
.dshAgents .agRemoteSearchSnippet { font-size: 11.5px; color: var(--ag-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; line-height: 1.4; }
.dshAgents .agRemoteSearchId { font-family: var(--ag-mono); font-size: 10.5px; color: var(--ag-dim); flex: 0 0 auto; white-space: nowrap; }
.dshAgents .agRemoteSearchEmpty { padding: 12px; font-size: 12px; color: var(--ag-dim); }

/* Phase 4: Tab Bar, Syntax Highlighting, Message Actions, Search/Outline, Drawer, Archived */
.dshAgents .agTabBar {
  display: flex;
  align-items: stretch;
  gap: 2px;
  min-height: 32px;
  padding: 4px 8px 0;
  background: var(--ag-surface-2);
  border-bottom: var(--ag-rule-soft);
  overflow-x: auto;
  scrollbar-width: none;
  flex: 0 0 auto;
}
.dshAgents .agTabBar::-webkit-scrollbar { display: none; }
.dshAgents .agTab {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 96px;
  max-width: 210px;
  height: 28px;
  padding: 0 8px 0 10px;
  border-radius: 7px 7px 0 0;
  font-size: 11.5px;
  color: var(--ag-muted);
  background: transparent;
  border: 1px solid transparent;
  border-bottom: none;
  cursor: pointer;
  flex: 0 1 auto;
  transition: background .1s ease, color .1s ease;
}
.dshAgents .agTab:hover { background: var(--ag-hover); color: var(--ag-ink); }
.dshAgents .agTab.isActive {
  background: var(--ag-surface-1);
  color: var(--ag-ink);
  font-weight: 500;
  border-color: var(--ag-border-soft);
  box-shadow: inset 0 -1.5px 0 var(--ag-brand);
}
.dshAgents .agTabIcon { display: inline-flex; color: var(--ag-dim); flex: 0 0 auto; }
.dshAgents .agTabLabel { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; min-width: 0; }
.dshAgents .agTabClose {
  width: 16px;
  height: 16px;
  border-radius: 4px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--ag-dim);
  opacity: 0;
  flex: 0 0 auto;
  transition: opacity .1s ease, background .1s ease, color .1s ease;
}
.dshAgents .agTab:hover .agTabClose, .dshAgents .agTab.isActive .agTabClose, .dshAgents .agTab:focus-within .agTabClose { opacity: 1; }
.dshAgents .agTabClose:hover { background: var(--ag-active); color: var(--ag-ink); }

.dshAgents .agTok.isComment { color: #1a7f37; font-style: italic; }
.dshAgents .agTok.isString { color: #b42318; }
.dshAgents .agTok.isKeyword { color: #7c3aed; font-weight: 500; }
.dshAgents .agTok.isNumber { color: #1d4ed8; }
.dshAgents .agTok.isType { color: #0e7490; }
.dshAgents .agTok.isFunction { color: #4338ca; }
.dshAgents .agTok.isProperty { color: #1e40af; }
.dshAgents .agTok.isOperator { color: var(--ag-muted); }
body[data-ds-dark-theme]:not([data-ds-dark-theme="false"]) .dshAgents .agTok.isComment { color: #4ade80; }
body[data-ds-dark-theme]:not([data-ds-dark-theme="false"]) .dshAgents .agTok.isString { color: #f87171; }
body[data-ds-dark-theme]:not([data-ds-dark-theme="false"]) .dshAgents .agTok.isKeyword { color: #c084fc; }
body[data-ds-dark-theme]:not([data-ds-dark-theme="false"]) .dshAgents .agTok.isNumber { color: #60a5fa; }
body[data-ds-dark-theme]:not([data-ds-dark-theme="false"]) .dshAgents .agTok.isType { color: #2dd4bf; }
body[data-ds-dark-theme]:not([data-ds-dark-theme="false"]) .dshAgents .agTok.isFunction { color: #a5b4fc; }
body[data-ds-dark-theme]:not([data-ds-dark-theme="false"]) .dshAgents .agTok.isProperty { color: #93c5fd; }
@media (prefers-color-scheme: dark) {
  :root:not([data-ds-theme-source="light"]) .dshAgents .agTok.isComment { color: #4ade80; }
  :root:not([data-ds-theme-source="light"]) .dshAgents .agTok.isString { color: #f87171; }
  :root:not([data-ds-theme-source="light"]) .dshAgents .agTok.isKeyword { color: #c084fc; }
  :root:not([data-ds-theme-source="light"]) .dshAgents .agTok.isNumber { color: #60a5fa; }
  :root:not([data-ds-theme-source="light"]) .dshAgents .agTok.isType { color: #2dd4bf; }
  :root:not([data-ds-theme-source="light"]) .dshAgents .agTok.isFunction { color: #a5b4fc; }
  :root:not([data-ds-theme-source="light"]) .dshAgents .agTok.isProperty { color: #93c5fd; }
}

.dshAgents .agMsgActions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 2px;
  margin-top: 2px;
  opacity: 0;
  transition: opacity .12s ease;
}
.dshAgents .agProse:hover .agMsgActions,
.dshAgents .agProse:focus-within .agMsgActions,
.dshAgents .agPromptWrap:hover .agMsgActions,
.dshAgents .agPromptWrap:focus-within .agMsgActions { opacity: 1; }
.dshAgents .agPromptWrap .agMsgActions { justify-content: flex-end; }
.dshAgents .agMsgActionBtn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 22px;
  padding: 0 6px;
  border-radius: 5px;
  font-size: 11px;
  color: var(--ag-dim);
}
.dshAgents .agMsgActionBtn:hover:not(:disabled) { background: var(--ag-hover); color: var(--ag-ink); }
.dshAgents .agMsgActionBtn:disabled { opacity: 0.45; cursor: default; }

.dshAgents .agSearchBarFloat {
  position: absolute;
  top: 10px;
  right: 16px;
  z-index: 18;
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 4px 6px 4px 10px;
  border-radius: 8px;
  background: var(--ag-surface-1);
  border: var(--ag-rule);
  box-shadow: var(--ag-shadow-pop);
  max-width: min(360px, calc(100% - 32px));
}
.dshAgents .agSearchFloatInput {
  width: 170px;
  font-size: 12px;
  background: transparent;
  color: var(--ag-ink);
  border: none;
  outline: none;
}
.dshAgents .agSearchFloatCount {
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  color: var(--ag-dim);
  padding: 0 3px;
  white-space: nowrap;
}
.dshAgents .isSearchHit {
  border-radius: 6px;
  box-shadow: inset 2px 0 0 color-mix(in srgb, var(--ag-warn) 75%, transparent);
}
.dshAgents .isSearchActive {
  background: color-mix(in srgb, var(--ag-warn) 10%, transparent);
  box-shadow: inset 3px 0 0 var(--ag-warn);
}

.dshAgents .agOutlineMenu {
  position: absolute;
  top: 10px;
  right: 16px;
  z-index: 18;
  width: min(320px, calc(100% - 32px));
  max-height: 360px;
  display: flex;
  flex-direction: column;
  border-radius: 10px;
  background: var(--ag-surface-1);
  border: var(--ag-rule);
  box-shadow: var(--ag-shadow-pop);
  overflow: hidden;
}
.dshAgents .agOutlineHead {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 7px 8px 7px 12px;
  font-size: 11.5px;
  font-weight: 600;
  color: var(--ag-ink);
  border-bottom: var(--ag-rule-soft);
}
.dshAgents .agOutlineEmpty { padding: 14px; font-size: 12px; color: var(--ag-dim); text-align: center; }
.dshAgents .agOutlineList { overflow-y: auto; padding: 4px; display: flex; flex-direction: column; gap: 1px; }
.dshAgents .agOutlineRow {
  width: 100%;
  display: flex;
  align-items: baseline;
  gap: 8px;
  padding: 6px 8px;
  border-radius: 6px;
  text-align: left;
  font-size: 12px;
  color: var(--ag-ink);
}
.dshAgents .agOutlineRow:hover { background: var(--ag-hover); }
.dshAgents .agOutlineNum { font-family: var(--ag-mono); font-size: 10.5px; color: var(--ag-dim); flex: 0 0 auto; }
.dshAgents .agOutlineText { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; min-width: 0; }

.dshAgents .agBodySplit {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  position: relative;
}
.dshAgents .agBodySplit.hasDrawer {
  grid-template-columns: minmax(0, 1fr) clamp(280px, var(--drawer-w, 440px), 58%);
}
.dshAgents .agBodySplit.isDrawerResizing { user-select: none; }
.dshAgents .agBodyMain {
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  position: relative;
}
.dshAgents .agDrawer {
  position: relative;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  border-left: var(--ag-rule-soft);
  background: var(--ag-surface-1);
}
.dshAgents .agDrawerResizeHandle {
  position: absolute;
  top: 0;
  left: -3px;
  bottom: 0;
  width: 6px;
  cursor: col-resize;
  z-index: 12;
  touch-action: none;
}
.dshAgents .agDrawerResizeHandle::after {
  content: '';
  position: absolute;
  top: 0;
  bottom: 0;
  left: 2px;
  width: 2px;
  background: transparent;
  transition: background .12s ease;
}
.dshAgents .agDrawerResizeHandle:hover::after,
.dshAgents .agBodySplit.isDrawerResizing .agDrawerResizeHandle::after { background: color-mix(in srgb, var(--ag-brand) 60%, transparent); }
.dshAgents .agDrawerSummary {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-family: var(--ag-mono);
  font-size: 10.5px;
  font-variant-numeric: tabular-nums;
  padding: 2px 7px;
  border-radius: 999px;
  border: var(--ag-rule-soft);
  background: var(--ag-surface-2);
  color: var(--ag-muted);
  flex: 0 0 auto;
}
.dshAgents .agDrawerMetaTag {
  font-family: var(--ag-mono);
  font-size: 10px;
  color: var(--ag-dim);
  padding: 1px 5px;
  border-radius: 4px;
  border: var(--ag-rule-soft);
  background: var(--ag-surface-2);
  flex: 0 0 auto;
  white-space: nowrap;
}
.dshAgents .agDrawerHead {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 6px 8px;
  border-bottom: var(--ag-rule-soft);
  background: var(--ag-surface-2);
  flex: 0 0 auto;
}
.dshAgents .agDrawerTabs { display: inline-flex; gap: 2px; }
.dshAgents .agDrawerTab {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 26px;
  padding: 0 9px;
  border-radius: 6px;
  font-size: 11.5px;
  font-weight: 500;
  color: var(--ag-muted);
}
.dshAgents .agDrawerTab:hover { background: var(--ag-hover); color: var(--ag-ink); }
.dshAgents .agDrawerTab.isActive { background: var(--ag-surface-1); color: var(--ag-ink); box-shadow: 0 1px 2px rgba(0, 0, 0, .06); }
.dshAgents .agDrawerHeadActions { display: inline-flex; align-items: center; gap: 2px; }
.dshAgents .agDrawerBody { flex: 1; min-height: 0; display: flex; flex-direction: column; }
.dshAgents .agDrawerControls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  padding: 8px 10px;
  border-bottom: var(--ag-rule-soft);
  flex: 0 0 auto;
}
.dshAgents .agDrawerSubBar {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 6px 8px;
  border-bottom: var(--ag-rule-soft);
  flex: 0 0 auto;
  overflow-x: auto;
}
.dshAgents .agDrawerPath {
  flex: 1;
  min-width: 0;
  font-family: var(--ag-mono);
  font-size: 11px;
  color: var(--ag-ink);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dshAgents .agDrawerScroll { flex: 1; min-height: 0; overflow: auto; padding: 8px; }
.dshAgents .agDrawerState { padding: 20px 12px; text-align: center; font-size: 12px; color: var(--ag-dim); }
.dshAgents .agDrawerState.isErr { color: var(--ag-danger); }
.dshAgents .agDrawerNote {
  padding: 6px 10px;
  font-size: 11px;
  color: var(--ag-warn);
  border-top: var(--ag-rule-soft);
  flex: 0 0 auto;
}
.dshAgents .agDrawerNote.isErr { color: var(--ag-danger); }
.dshAgents .agDrawerList { display: flex; flex-direction: column; gap: 1px; }
.dshAgents .agDrawerMore { display: flex; justify-content: center; padding: 10px 0 4px; }
.dshAgents .agSegGroup {
  display: inline-flex;
  padding: 2px;
  border-radius: 6px;
  background: var(--ag-surface-2);
  border: var(--ag-rule-soft);
}
.dshAgents .agSegBtn {
  height: 22px;
  padding: 0 7px;
  border-radius: 4px;
  font-size: 11px;
  color: var(--ag-muted);
}
.dshAgents .agSegBtn.isActive { background: var(--ag-surface-1); color: var(--ag-ink); font-weight: 500; }
.dshAgents .agGitBranch {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-family: var(--ag-mono);
  font-size: 11px;
  color: var(--ag-muted);
  margin-left: auto;
}
.dshAgents .agTurnPills {
  display: flex;
  flex-wrap: nowrap;
  gap: 4px;
  padding: 6px 10px;
  overflow-x: auto;
  border-bottom: var(--ag-rule-soft);
  flex: 0 0 auto;
}
.dshAgents .agTurnPill {
  height: 22px;
  padding: 0 8px;
  border-radius: 999px;
  font-family: var(--ag-mono);
  font-size: 10.5px;
  color: var(--ag-muted);
  background: var(--ag-surface-2);
  border: var(--ag-rule-soft);
  white-space: nowrap;
}
.dshAgents .agTurnPill.isActive {
  color: var(--ag-brand);
  border-color: color-mix(in srgb, var(--ag-brand) 45%, transparent);
  background: color-mix(in srgb, var(--ag-brand) 10%, transparent);
}
.dshAgents .agGitFileRow {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 8px;
  border-radius: 6px;
  text-align: left;
  font-size: 12px;
}
.dshAgents .agGitFileRow:hover { background: var(--ag-hover); }
.dshAgents .agGitBadge {
  width: 16px;
  height: 16px;
  border-radius: 4px;
  font-family: var(--ag-mono);
  font-size: 10px;
  font-weight: 700;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
}
.dshAgents .agGitBadge.isMod { color: var(--ag-warn); background: color-mix(in srgb, var(--ag-warn) 14%, transparent); }
.dshAgents .agGitBadge.isAdd, .dshAgents .agGitBadge.isUntracked { color: var(--ag-ok); background: color-mix(in srgb, var(--ag-ok) 14%, transparent); }
.dshAgents .agGitBadge.isDel, .dshAgents .agGitBadge.isConflict { color: var(--ag-danger); background: color-mix(in srgb, var(--ag-danger) 14%, transparent); }
.dshAgents .agGitBadge.isRename { color: var(--ag-brand); background: color-mix(in srgb, var(--ag-brand) 14%, transparent); }
.dshAgents .agGitFilePath {
  flex: 1;
  min-width: 0;
  font-family: var(--ag-mono);
  font-size: 11.5px;
  color: var(--ag-ink);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dshAgents .agFileRowWrap {
  display: flex;
  align-items: center;
  gap: 2px;
  border-radius: 6px;
  padding-right: 4px;
}
.dshAgents .agFileRowWrap:hover { background: var(--ag-hover); }
.dshAgents .agFileRow {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 6px 8px;
  text-align: left;
  font-size: 12px;
  color: var(--ag-ink);
}
.dshAgents .agFileRowName { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; min-width: 0; }
.dshAgents .agFileRowSize { font-family: var(--ag-mono); font-size: 10.5px; color: var(--ag-dim); flex: 0 0 auto; }
.dshAgents .agFileCode {
  margin: 0;
  padding: 10px 12px;
  font-family: var(--ag-mono);
  font-size: 11.5px;
  line-height: 1.55;
  overflow-x: auto;
  background: var(--ag-surface-2);
  border-radius: 8px;
  border: var(--ag-rule-soft);
  color: var(--ag-ink);
}
.dshAgents .agFileLines { padding: 6px 0; }
.dshAgents .agFileLine {
  display: grid;
  grid-template-columns: 44px minmax(0, 1fr);
  padding-right: 12px;
}
.dshAgents .agFileLineNum {
  padding: 0 8px 0 6px;
  text-align: right;
  font-variant-numeric: tabular-nums;
  color: var(--ag-dim);
  user-select: none;
}
.dshAgents .agFileLineCode { white-space: pre; }
.dshAgents .agArchivedSection {
  margin-top: 14px;
  border-top: var(--ag-rule-soft);
  padding-top: 10px;
}
.dshAgents .agArchivedSummary {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  cursor: pointer;
  font-size: 12px;
  font-weight: 500;
  color: var(--ag-muted);
  list-style: none;
  padding: 4px 2px;
}
.dshAgents .agArchivedSummary::-webkit-details-marker { display: none; }
.dshAgents .agArchivedSummary:hover { color: var(--ag-ink); }
.dshAgents .agArchivedSection[open] > .agArchivedSummary .agToolChevron { transform: rotate(90deg); }
.dshAgents .agArchivedBody { padding-top: 8px; }
.dshAgents .agBtn.isSm { height: 24px; padding: 0 7px; font-size: 11.5px; }

@keyframes dshAgPulse { 0%, 100% { opacity: 1; } 50% { opacity: .35; } }
@keyframes dshAgCursor { 0%, 49% { opacity: 1; } 50%, 100% { opacity: 0; } }
@keyframes dshAgShimmer { 0% { background-position: 100% 0; } 100% { background-position: -100% 0; } }
@keyframes dshAgPopIn {
  from { opacity: 0; transform: translateY(3px) scale(0.985); }
  to { opacity: 1; transform: translateY(0) scale(1); }
}
@media (hover: none) {
  .dshAgents .agRowHoverAction,
  .dshAgents .agRecentActions,
  .dshAgents .agMsgActions,
  .dshAgents .agTabClose { opacity: 1; }
}
@media (forced-colors: active) {
  .dshAgents .agDot { border: 1px solid CanvasText; }
  .dshAgents .agPrompt:not(.isMediaOnly) { border: 1px solid CanvasText; }
  .dshAgents .agScrollFade { display: none; }
  .dshAgents .agComposer:focus-within { outline: 2px solid Highlight; outline-offset: 0; }
  .dshAgents .agBtn.isPrimary,
  .dshAgents .agBtn.isWarning,
  .dshAgents .agBtn.isDanger,
  .dshAgents .agSendBtn,
  .dshAgents .agQueueBtn,
  .dshAgents .agQueueSteerBtn,
  .dshAgents .agQueueHeadBtn { border: 1px solid ButtonText; }
}
.dshAgents .agDrawerScrim { display: none; }
@media (prefers-reduced-motion: reduce) {
  .dshAgents *, .dshAgents *::before, .dshAgents *::after { animation: none !important; transition: none !important; }
}
@container (max-width: 1080px) {
  .dshAgents .agHeaderToolLabel { display: none; }
  .dshAgents .agHeaderToolBtn { padding: 0 6px; }
}
@container (max-width: 820px) {
  .dshAgents .agShell, .dshAgents .agShell.isSidebarCollapsed { grid-template-columns: minmax(0, 1fr); }
  .dshAgents .agBodySplit.hasDrawer { grid-template-columns: minmax(0, 1fr); }
  .dshAgents .agDrawer {
    position: absolute;
    inset: 0;
    z-index: 22;
    border-left: none;
  }
  .dshAgents .agDrawerResizeHandle { display: none; }
  .dshAgents .agSidebar { display: none; }
  .dshAgents .agSidebar.isDrawer {
    display: flex;
    position: absolute;
    inset: 0 auto 0 0;
    width: min(300px, 86%);
    z-index: 25;
    box-shadow: var(--ag-shadow-modal);
  }
  .dshAgents .agDrawerScrim {
    display: block;
    position: absolute;
    inset: 0;
    z-index: 24;
    background: color-mix(in srgb, #000 32%, transparent);
  }
  .dshAgents .agResizeHandle { display: none; }
  .dshAgents .agHeaderMobileToggle { display: inline-flex; }
  .dshAgents .agScroll { padding: 14px 14px 32px; }
  .dshAgents .agDock { padding: 0 14px 12px; }
  .dshAgents .agHomeScroll { padding: 24px 14px 20px; }
  .dshAgents .agSearchBar { flex: 1 1 100%; }
  .dshAgents .agCrumb, .dshAgents .agCrumbBtn { max-width: 30%; margin-left: 0; }
}
`

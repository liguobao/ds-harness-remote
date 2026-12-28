import type { Translate } from '../client-locale.js'
import type { StatusFeed } from '../status-stream.js'
import type { RemoteStatus } from './types.js'

declare const DSH_REMOTE_SWITCH_STYLE: string

export function installStyle(clientModuleId: string): () => void {
  const style = document.createElement('style')
  style.dataset.plugin = clientModuleId
  style.dataset.pluginCss = 'dsh-remote'
  style.textContent = [
    '.dshRemoteWebFooter{position:fixed;inset-inline:8px;bottom:calc(env(safe-area-inset-bottom,0px) + 4px);z-index:10;display:flex;align-items:center;justify-content:center;gap:3px;font-size:11px;line-height:1.4;color:var(--dsw-alias-label-secondary);pointer-events:none}',
    '.dshRemoteWebFooter a{color:inherit;text-decoration:none;text-underline-offset:2px;pointer-events:auto;white-space:nowrap}',
    '.dshRemoteWebFooter a:is(:hover,:focus-visible){color:var(--dsw-alias-brand-primary,LinkText);text-decoration:underline}',
    '.dshRemoteWebFooter button{appearance:none;display:inline-grid;place-items:center;width:24px;height:24px;padding:0;border:0;border-radius:4px;background:transparent;color:inherit;cursor:pointer;pointer-events:auto}.dshRemoteWebFooter button:hover{background:transparent;color:var(--dsw-alias-label-primary)}.dshRemoteWebFooter button:focus-visible{outline:2px solid currentColor;outline-offset:-2px}',
    '@media(any-pointer:coarse){.dshRemoteWebFooter button{width:44px;height:44px}.dshRemoteWebFooter button svg{width:14px;height:14px}}',
    '.dshRemoteServerNotice{font-size:12px;line-height:1.5;white-space:normal;overflow-wrap:anywhere}.dshRemoteServerNotice.isWarning{color:var(--dsw-alias-state-warning-primary,#946200)}.dshRemoteServerNotice.isError{color:var(--dsw-alias-state-error-primary)}.dshRemoteServerNotice.isRestored{color:var(--dsw-alias-state-success-primary)}',
    // Browser navigation still targets the Desktop machine until Harness exposes
    // a Remote URL resolver. Hide the native guide entry in Remote mode only.
    '[data-dsh-remote-message-file]{cursor:pointer}',
    'html.dshRemoteTargetActive button[aria-label="添加工作区"],html.dshRemoteTargetActive button[aria-label="Add workspace"]{display:none!important}',
    'html.dshRemoteCodexTargetActive [data-composer-card] button[aria-haspopup="listbox"][aria-label="指令"],html.dshRemoteCodexTargetActive [data-composer-card] button[aria-haspopup="listbox"][aria-label="Commands"]{display:none!important}',
    '[data-dsh-remote-hidden-action]{display:none!important}',
    // Reserve room beside long session titles for the native overlay exit.
    'html:has(.dshRemoteSessionHeader:not(.dshRemoteHeaderSeat)) [data-slot="conversation.session.header"] div:has(>[data-slot="conversation.session.header.utilities"]){margin-inline-start:96px}',
    // TerminalRecovery renders a retry action in the conversation header.
    // A failed remote terminal is reported when its tab is opened/closed;
    // keeping this background recovery action out of the top-left header
    // avoids overlapping the session controls.
    '[title^="恢复终端失败"],[title^="Terminal recovery failed"]{display:none!important}',
    '.dshRemoteTerminalUnavailable{box-sizing:border-box;margin:12px;padding:12px 14px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-2);font-size:13px;line-height:1.5}',
    '.dshRemoteModeButton{min-height:36px;border:0;background:transparent;color:var(--dsw-alias-label-primary);display:flex;align-items:center;gap:8px;padding:0 10px;border-radius:8px}.dshRemoteModeButton:is(button){cursor:pointer}',
    '.dshRemoteModeButton:is(button):hover{background:var(--dsw-alias-interactive-bg-hover)}',
    // The official sidebar.footer.action slot owns the surrounding layout.
    // Style only our entry so other footer actions, usage and Settings keep
    // their host-defined geometry, including third-party sidebar variants.
    // Match the shared footer capacity contract (see `footer-lane.ts`): one
    // 42px labelled row per occupant while the row can hold 112px of label per
    // seat, otherwise the 36x36 icon target. Both use the host's 12px radius,
    // 9px inline paint inset and a 2px inline margin (4px between neighbours).
    '.dshRemoteSidebarEntry{box-sizing:border-box;flex:none;width:36px;min-width:36px;display:block;margin:4px 2px}.dshRemoteSidebarEntry .dshRemoteModeButton{box-sizing:border-box;width:36px;height:36px;min-height:36px;justify-content:center;gap:0;padding:0;border-radius:var(--dsw-radius-md,12px)}.dshRemoteSidebarEntry.isWide{flex:0 1 auto;width:fit-content;min-width:36px;max-width:100%;height:42px}.dshRemoteSidebarEntry.isWide .dshRemoteModeButton{width:auto;max-width:100%;min-width:0;height:42px;justify-content:flex-start;gap:var(--dsh-sidebar-label-gap,6px);padding:0 calc(var(--dsh-sidebar-row-padding,12px) - var(--dsh-sidebar-paint-inset,3px));border-inline:var(--dsh-sidebar-paint-inset,3px) solid transparent;background-clip:padding-box;border-radius:var(--dsw-radius-md,12px);font:inherit;font-size:14px;line-height:22px;text-align:start}.dshRemoteSidebarLabel{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.dshRemoteSidebarEntry.isRail{height:36px}.dshRemoteSidebarEntry.isActive .dshRemoteComputerIcon{color:var(--dsw-alias-brand-primary)}.dshRemoteSidebarEntry .dshRemoteModeButton:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:-2px}.dshRemoteSidebarEntry .dshRemoteModeButton:disabled{opacity:.45;cursor:default}',
    '.dshRemoteSidebarEntry.isWide.isActive .dshRemoteSidebarLabel{max-width:170px}',
    // Paint the standard entry above the preceding positioned session scroller
    // and its bottom fade, without changing the host footer or its neighbours.
    '.dshRemoteSidebarEntry:not(.isAccountRow){position:relative;z-index:0}',
    // Share the row with neighbouring actions. In Compact mode the portal
    // wrapper, rather than the entry itself, is the account row's flex item.
    '.dshRemoteSidebarEntry.isWide.isActive:not(.isAccountRow){min-width:76px;flex:1 1 0}',
    'span:has(>.dshRemoteSidebarEntry.isWide.isActive.isAccountRow){min-width:76px;flex:1 1 100%}',
    // Reserve account controls only when the portal shares the row.
    'span:not(:only-child):has(>.dshRemoteSidebarEntry.isWide.isActive.isAccountRow){max-width:calc(100% - 104px)}',
    '.dshRemoteSidebarEntry.isWide.isActive.isAccountRow{width:100%}',
    '.dshRemoteComputerIcon{box-sizing:border-box;width:18px;height:18px;flex:0 0 18px;color:var(--dsw-alias-label-primary)}.dshRemoteSidebarEntry.isWide .dshRemoteComputerIcon{width:16px;height:16px;flex-basis:16px}',
    // Stretch the portal and button to the host account row without setting its height.
    'span:has(>.dshRemoteAccountEntry){display:flex;align-self:stretch;flex:none}',
    '.dshRemoteAccountEntry{display:flex;flex:none}.dshRemoteAccountEntry .dshRemoteAccountEntryButton{box-sizing:border-box;width:42px;border:0;border-radius:var(--dsw-radius-md,12px);background:transparent;color:var(--dsw-alias-label-secondary);display:inline-flex;align-items:center;justify-content:center;padding:0;cursor:pointer}.dshRemoteAccountEntry .dshRemoteAccountEntryButton:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}.dshRemoteAccountEntry .dshRemoteAccountEntryButton:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:0}.dshRemoteAccountEntry .dshRemoteAccountEntryButton:disabled{opacity:.45;cursor:default}.dshRemoteAccountEntry .dshRemoteComputerIcon{width:24px;height:24px;flex-basis:24px}.dshRemoteAccountEntry.isActive .dshRemoteComputerIcon{color:var(--dsw-alias-brand-primary)}',
    // Segmented control for the entry style; scoped through the group because the
    // page body rule for bare buttons outranks a single class.
    '.dshRemoteEntryStyleChoices{box-sizing:border-box;height:30px;flex:0 0 auto;display:inline-flex;align-items:center;gap:2px;padding:2px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-3)}.dshRemoteEntryStyleChoices>button{box-sizing:border-box;height:24px;display:inline-flex;align-items:center;justify-content:center;border:0;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;font-weight:500;line-height:1;padding:0 10px;border-radius:6px;white-space:nowrap;cursor:pointer;transition:color .14s,background .14s}.dshRemoteEntryStyleChoices>button:hover:not(:disabled):not(.isSelected){color:var(--dsw-alias-label-primary)}.dshRemoteEntryStyleChoices>button.isSelected{background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);box-shadow:0 1px 2px rgba(0,0,0,.12)}.dshRemoteEntryStyleChoices>button:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}.dshRemoteEntryStyleChoices>button:disabled{opacity:.45;cursor:default}',
    // Keep Exit in flow: an absolute action and reserved padding can overlap
    // the icon or adjacent plugins when the host shrinks this flex item.
    '.dshRemoteSidebarEntry.isWide.isActive{display:flex;align-items:center}.dshRemoteSidebarEntry.isWide.isActive .dshRemoteModeButton{flex:1 1 auto;width:auto;overflow:hidden;justify-content:flex-end;padding:0;padding-inline-end:8px}.dshRemoteSidebarEntry.isWide.isActive .dshRemoteComputerIcon{margin-inline-start:calc(var(--dsh-sidebar-row-padding,12px) - var(--dsh-sidebar-paint-inset,3px))}.dshRemoteSidebarEntry.isAccountRow{margin:0}.dshRemoteExitLink{margin-inline-start:auto;flex:0 0 36px;min-width:36px;height:42px;border:0;border-radius:var(--dsw-radius-md,12px);background:transparent;color:var(--dsw-alias-label-secondary);padding:0;font:inherit;font-size:12px;line-height:22px;white-space:nowrap;cursor:pointer}.dshRemoteExitLink:hover:not(:disabled){color:var(--dsw-alias-label-primary);text-decoration:underline}.dshRemoteExitLink:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:-2px}.dshRemoteExitLink:disabled{opacity:.45;cursor:default}',
    // The strip sits inside the 40px Windows caption row, which the shell declares as the
    // window drag region. Without an explicit opt-out every press starts a window drag and
    // never reaches these buttons; the shell's own caption controls (sidebar toggle, new
    // session, the caption menus) opt out of that region the same way.
    '.dshRemoteSessionHeader{position:fixed;z-index:25;-webkit-app-region:no-drag;top:12px;left:50%;transform:translateX(-50%);max-width:calc(100vw - 360px);height:28px;display:inline-flex;align-items:center;gap:7px;color:var(--dsw-alias-label-secondary);font-size:12px;white-space:nowrap}.dshRemoteSessionHeader>svg{width:15px;height:15px;flex:0 0 auto}.dshRemoteSessionTarget{min-width:0;max-width:260px;overflow:hidden;text-overflow:ellipsis}.dshRemoteNetwork{flex:0 0 auto;border:0;background:transparent;color:inherit;font:inherit;padding:3px 2px;display:inline-flex;align-items:center;gap:5px;cursor:pointer}.dshRemoteNetwork:hover:not(:disabled){color:var(--dsw-alias-label-primary);text-decoration:underline}.dshRemoteNetwork:disabled{cursor:default}.dshRemoteNetwork>i{width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-label-tertiary)}.dshRemoteNetwork.isOnline>i{background:var(--dsw-alias-state-success-primary)}.dshRemoteNetwork.isOffline{color:var(--dsw-alias-state-error-primary)}.dshRemoteNetwork.isOffline>i{background:currentColor}.dshRemoteEncrypted{flex:0 0 auto;color:var(--dsw-alias-label-tertiary)}.dshRemoteHeaderExitLink{flex:0 0 auto;border:0;background:transparent;color:var(--dsw-alias-label-secondary);padding:3px 2px;font:inherit;text-decoration:none;cursor:pointer}.dshRemoteHeaderExitLink:hover{text-decoration:underline;color:var(--dsw-alias-label-primary)}.dshRemoteHeaderExitLink:disabled{opacity:.45;cursor:default;text-decoration:none}.dshRemoteNetwork:focus-visible,.dshRemoteHeaderExitLink:focus-visible,.dshRemoteRoutePanel>header button:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}.dshRemoteRouteBackdrop{position:fixed;inset:0;z-index:26;-webkit-app-region:no-drag}.dshRemoteRoutePanel{box-sizing:border-box;position:absolute;top:48px;right:28px;width:min(680px,calc(100vw - 32px));max-height:calc(100vh - 72px);overflow:auto;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:12px;padding:16px;white-space:normal}.dshRemoteRoutePanel>header{position:sticky;top:-16px;z-index:1;display:flex;align-items:center;justify-content:space-between;margin:-16px -16px 0;padding:16px;background:var(--dsw-alias-bg-layer-1)}.dshRemoteRoutePanel>header strong{font-size:14px}.dshRemoteRoutePanel>header button{width:28px;height:28px;border:0;border-radius:7px;background:transparent;color:inherit;font-size:20px;cursor:pointer}.dshRemoteRoutePanel>header button:hover{background:var(--dsw-alias-interactive-bg-hover)}.dshRemoteRouteContent ol{display:flex;align-items:stretch;margin:12px 0 0;padding:0 0 16px;border-bottom:1px solid var(--dsw-alias-border-l2);list-style:none}.dshRemoteRouteContent li{position:relative;min-width:0;flex:1;display:flex;flex-direction:column;gap:4px;padding-right:20px}.dshRemoteRouteContent li:not(:last-child)::after{content:"→";position:absolute;right:7px;top:21px;color:var(--dsw-alias-label-tertiary)}.dshRemoteRouteContent li small{color:var(--dsw-alias-label-tertiary)}.dshRemoteRouteContent li strong,.dshRemoteRouteContent li span{overflow:hidden;text-overflow:ellipsis}.dshRemoteRouteContent li strong{font-size:13px}.dshRemoteRouteContent li span{color:var(--dsw-alias-label-secondary);font-size:11px}.dshRemoteRouteSection{padding-top:16px}.dshRemoteRouteSection h3{margin:0 0 10px;font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary)}.dshRemoteRouteSection dl{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:0 24px;margin:0}.dshRemoteRouteSection dl>div{min-width:0;display:grid;grid-template-columns:minmax(104px,auto) minmax(0,1fr);gap:10px;padding:7px 0;border-bottom:1px solid var(--dsw-alias-border-l2);font-size:12px;line-height:1.45}.dshRemoteRouteSection dt{color:var(--dsw-alias-label-tertiary)}.dshRemoteRouteSection dd{min-width:0;margin:0;text-align:right;overflow-wrap:anywhere}.dshRemoteRouteSection dd.isMono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px}.dshRemoteRoutePanel>p,.dshRemoteRouteContent>p{margin:16px 0 0;padding-top:12px;border-top:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary);font-size:12px;line-height:1.5}@media(max-width:620px){.dshRemoteSessionHeader{top:8px;max-width:calc(100vw - 112px)}.dshRemoteSessionHeader>svg{display:none}.dshRemoteSessionTarget{max-width:130px}.dshRemoteEncrypted{display:none}.dshRemoteRoutePanel{top:42px;right:12px;max-height:calc(100vh - 56px)}.dshRemoteRouteContent ol{flex-direction:column;gap:18px}.dshRemoteRouteContent li:not(:last-child)::after{content:"↓";top:auto;right:auto;bottom:-16px;left:3px}.dshRemoteRouteSection dl{grid-template-columns:1fr}.dshRemoteRouteSection dl>div{grid-template-columns:1fr;gap:2px}.dshRemoteRouteSection dd{text-align:left}}',
    '.dshRemoteBorrowStatusLink{appearance:none;box-sizing:border-box;align-self:center;display:inline-flex;align-items:center;min-height:26px;max-width:100%;padding:0;border:0;border-radius:0;background:transparent;color:var(--dsw-alias-brand-primary);font:inherit;font-size:12px;font-weight:400;line-height:1.45;text-align:left;white-space:nowrap;cursor:pointer;text-decoration:none}.dshRemoteBorrowStatusLink>span{overflow:hidden;text-overflow:ellipsis;border-bottom:1px solid currentColor;padding-bottom:1px}.dshRemoteBorrowStatusLink:hover{opacity:.8}.dshRemoteBorrowStatusLink:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}',
    // Native Desktop titlebars park session utilities (后台任务, more, sidebar)
    // on the same band as this overlay. A fixed 148px inset only cleared the
    // Windows caption buttons, so the strip ran under that cluster.
    '.dshRemoteSessionHeader:not(.dshRemoteHeaderSeat){left:auto;right:var(--dsh-remote-header-right,148px);transform:none;max-width:calc(100vw - var(--dsh-remote-header-right,148px) - var(--dsh-remote-header-left,120px))}.dshRemoteSessionHeader:not(.dshRemoteHeaderSeat) .dshRemoteNetwork{min-width:0;flex-shrink:1;overflow:hidden}@media(max-width:760px){.dshRemoteSessionHeader:not(.dshRemoteHeaderSeat){left:auto;right:var(--dsh-remote-header-right,104px);transform:none;max-width:calc(100vw - var(--dsh-remote-header-right,104px) - var(--dsh-remote-header-left,16px))}}',
    '.dshRemoteSessionHeader.dshRemoteHeaderSeat{position:static;inset:auto;transform:none;max-width:min(40vw,360px);min-width:0;flex:0 1 auto}.dshRemoteHeaderSeat .dshRemoteSessionTarget{max-width:140px}.dshRemoteHeaderSeat .dshRemoteNetwork{min-width:0;overflow:hidden;text-overflow:ellipsis}@container(max-width:760px){.dshRemoteHeaderSeat .dshRemoteSessionTarget{display:none}}@container(max-width:480px){.dshRemoteHeaderSeat>svg{display:none}.dshRemoteSessionHeader.dshRemoteHeaderSeat{gap:4px}}',

    '.dshRemoteHostReferencePanel{position:fixed;z-index:2147483000;top:56px;right:20px;bottom:auto;width:min(380px,calc(100vw - 40px));box-sizing:border-box;padding:16px;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:12px;box-shadow:0 12px 36px var(--dsw-alias-shadow-l2);}.dshRemoteHostReferencePanel header{display:flex;align-items:center;justify-content:space-between;margin-bottom:12px}.dshRemoteHostReferencePanel header button{border:0;background:transparent;color:inherit;font-size:20px;cursor:pointer}.dshRemoteHostReferencePanel dl{margin:0}.dshRemoteHostReferencePanel dl>div{display:grid;grid-template-columns:80px minmax(0,1fr);gap:12px;padding:8px 0;border-bottom:1px solid var(--dsw-alias-border-l2)}.dshRemoteHostReferencePanel dt{color:var(--dsw-alias-label-tertiary)}.dshRemoteHostReferencePanel dd{margin:0;overflow-wrap:anywhere}.dshRemoteHostReferencePanel .isMono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px}',

    '.dshRemoteModeButton:focus-visible,.dshRemotePage button:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}',
    '.dshRemotePage{box-sizing:border-box;width:min(780px,100%);max-height:min(760px,calc(100vh - 40px));display:flex;flex-direction:column;background:var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base,#fff));color:var(--dsw-alias-label-primary);border:1px solid var(--dsw-alias-border-l2);border-radius:18px;box-shadow:var(--dsw-shadow-lv3,0 24px 64px rgba(0,0,0,.28));overflow:hidden;animation:dshRemotePageIn .18s cubic-bezier(.25,1,.5,1);-webkit-app-region:no-drag}',
    '.dshRemotePageHeader{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;column-gap:14px;box-sizing:border-box;min-height:76px;padding:16px 20px;border-bottom:1px solid var(--dsw-alias-border-l2);-webkit-app-region:no-drag}',
    '.dshRemotePageHeader strong{overflow:hidden;text-overflow:ellipsis;white-space:normal;overflow-wrap:anywhere;font-size:17px;line-height:1.4;font-weight:600}.dshRemotePageHeader p{grid-column:1/-1;margin:0;overflow-wrap:anywhere;color:var(--dsw-alias-label-secondary);font-size:13px;line-height:20px}',
    '.dshRemotePageActions{grid-column:2;grid-row:1;display:flex;align-items:center;gap:6px}.dshRemotePageActions>button{height:34px;min-width:34px;padding:0 8px;display:inline-flex;align-items:center;justify-content:center;gap:6px;border:0;border-radius:8px;background:transparent;color:inherit;font:inherit;font-size:13px;line-height:20px;cursor:pointer;-webkit-app-region:no-drag}',
    '.dshRemotePageActions>button:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}.dshRemotePageActions>button:active:not(:disabled){background:var(--dsw-alias-border-l2)}.dshRemotePageActions>button:disabled{opacity:.5;cursor:default}',
    `.dshRemotePage:focus { outline:none }
    .dshRemotePageActions>button { color:var(--dsw-alias-label-secondary); border-radius:10px }
    .dshRemotePageRefresh span { display:none }`,
    '@keyframes dshRemoteRefresh{to{transform:rotate(360deg)}}@media(prefers-reduced-motion:no-preference){.dshRemotePageRefresh[aria-busy=true] svg{animation:dshRemoteRefresh 1s linear infinite}}',
    '.dshRemotePageBody{padding:20px 22px 22px;overflow:auto;display:flex;flex-direction:column;gap:18px}.dshRemotePageBody button{font:inherit;color:inherit}',
    '.dshRemotePageTitleRow{display:flex;align-items:center;gap:10px;min-width:0}.dshRemotePageTitleRow>strong{min-width:0;flex:0 1 auto}.dshRemoteStarLink{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-secondary);font-size:12px;font-weight:400;text-decoration:none}.dshRemoteStarLink:hover{color:var(--dsw-alias-label-primary);text-decoration:underline;text-underline-offset:3px}.dshRemoteStarLink:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:3px;border-radius:3px}',
    // Update affordances in the host's own update-indicator look: the labeled
    // sidebar entry button (full width again, as before cab95ec) carries the
    // DesktopUpdateIndicator palette (8% brand fill, 20% brand border, 12px/500
    // suffix); icon-only rail/compact entries get the official 6px brand dot.
    '.dshRemoteSidebarEntry.isWide.hasUpdate .dshRemoteModeButton{box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--dsw-alias-brand-primary-new-colorprimary-new-color,var(--dsw-alias-brand-primary)) 20%,transparent);background:color-mix(in srgb,var(--dsw-alias-brand-primary-new-colorprimary-new-color,var(--dsw-alias-brand-primary)) 8%,transparent);color:var(--dsw-alias-brand-primary-new-colorprimary-new-color,var(--dsw-alias-brand-primary));font-weight:500}.dshRemoteSidebarEntry .dshRemoteModeButton,.dshRemoteAccountEntry .dshRemoteAccountEntryButton{position:relative}.dshRemoteUpdateSuffix{flex:0 0 auto;margin-left:auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;line-height:18px;font-weight:500}.dshRemoteUpdateDot{position:absolute;inset-inline-end:2px;top:2px;width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-brand-primary-new-colorprimary-new-color,var(--dsw-alias-brand-primary))}',
    '.dshRemoteSectionHeading{display:flex;align-items:center;justify-content:space-between;gap:16px;margin-bottom:10px}.dshRemoteSectionActions{display:flex;align-items:center;gap:14px}.dshRemoteSectionActions>button{border:0;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;padding:5px 0;font-size:12px}.dshRemoteSectionActions>button:hover:not(:disabled){color:var(--dsw-alias-label-primary);text-decoration:underline}',
    '.dshRemoteAcpSetting{display:block!important;width:100%}.dshRemoteAcpSetting>summary{display:flex;align-items:center;justify-content:space-between;gap:16px;width:100%;cursor:pointer;list-style:none}.dshRemoteAcpSetting>summary::-webkit-details-marker{display:none}.dshRemoteAcpSummaryText{min-width:0;flex:1}.dshRemoteAcpSummaryText strong{display:block;line-height:1.45}.dshRemoteAcpSummaryText p{margin:4px 0 0;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:1.45}.dshRemoteDocLink{color:var(--dsw-alias-brand-primary);font-weight:500;text-decoration:none}.dshRemoteDocLink:hover{text-decoration:underline;text-underline-offset:3px}.dshRemoteDocLink:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px;border-radius:3px}.dshRemoteAcpSummaryMeta{flex:0 0 auto;display:inline-flex;align-items:center;gap:10px}.dshRemoteAcpCountText{font-size:12px;font-weight:500;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-tertiary)}.dshRemoteAcpChevron{flex:0 0 auto;width:20px;height:20px;display:inline-flex;align-items:center;justify-content:center;color:var(--dsw-alias-label-tertiary);transition:transform .18s ease-out,color .15s}.dshRemoteAcpSetting>summary:hover .dshRemoteAcpChevron{color:var(--dsw-alias-label-primary)}.dshRemoteAcpSetting[open]>summary .dshRemoteAcpChevron{transform:rotate(180deg)}',
    '.dshRemoteAcpList{display:flex;flex-direction:column;margin-top:10px;padding-left:16px;border-top:1px solid var(--dsw-alias-border-l3)}.dshRemoteAcpRow{display:flex;flex-direction:column;gap:4px;padding:10px 0}.dshRemoteAcpRow+.dshRemoteAcpRow{border-top:1px solid var(--dsw-alias-border-l3)}.dshRemoteAcpRowMain{display:grid;grid-template-columns:minmax(0,1fr) auto 38px;align-items:center;column-gap:16px;min-width:0}.dshRemoteAcpRowInfo{display:flex;align-items:center;gap:12px;min-width:0}.dshRemoteAcpName{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px;font-weight:500;line-height:1.45;color:var(--dsw-alias-label-primary)}',
    '.dshRemoteAcpSetting .dshRemoteAgentList{padding:0;border:1px solid var(--dsw-alias-border-l2);border-radius:10px}.dshRemoteAgentList>.dshRemoteAcpRow{padding:12px}.dshRemoteAgentList>.dshRemoteAcpRow+.dshRemoteAcpRow{border-top:1px solid var(--dsw-alias-border-l2)}',
    `.dshRemoteAgentList { container-type: inline-size; }
    .dshRemoteAcpRowInfo:has(>.dshRemoteAcpImplementation) { display: grid; grid-template-columns: 100px minmax(0, 1fr); }
    .dshRemoteAcpResult {
      display: grid;
      grid-column: 1 / -1;
      grid-row: 2;
      gap: 4px;
      min-width: 0;
    }
    .dshRemoteAcpResult:not(:empty) { margin-top: 4px; }
    .dshRemoteAcpResult .dshRemoteAcpStatus { white-space: normal; overflow-wrap: anywhere; }
    @media (prefers-reduced-motion: no-preference) {
      .dshRemoteAcpStatus.isChecking::before { animation: dshRemoteLoginPulse 750ms ease-in-out infinite; }
    }
    @container (min-width: 740px) {
      .dshRemoteAgentList .dshRemoteAcpRowMain { grid-template-columns: 46% minmax(0, 1fr) auto 38px; }
      .dshRemoteAgentList .dshRemoteAcpResult { grid-column: 2; grid-row: 1; margin-top: 0; }
    }
    @container (max-width: 520px) {
      .dshRemoteAgentList .dshRemoteAcpRowInfo { grid-template-columns: minmax(0, 1fr); gap: 2px; }
    }
    .dshRemoteAcpImplementation {
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font-size: 12px;
      color: var(--dsw-alias-label-tertiary);
    }`,
    '.dshRemoteAcpStatus{display:inline-flex;align-items:center;gap:6px;min-width:0;font-size:12px;font-weight:400;line-height:1.45;color:var(--dsw-alias-label-tertiary);white-space:nowrap}.dshRemoteAcpStatus::before{content:"";width:5px;height:5px;border-radius:50%;background:var(--dsw-alias-label-dimmed);flex:0 0 auto}.dshRemoteAcpStatus.isPassed{color:var(--dsw-alias-label-secondary)}.dshRemoteAcpStatus.isPassed::before{background:var(--dsw-alias-state-success-primary)}.dshRemoteAcpStatus.isFailed{color:var(--dsw-alias-state-danger-primary)}.dshRemoteAcpStatus.isFailed::before{background:var(--dsw-alias-state-danger-primary)}.dshRemoteAcpStatus.isChecking{color:var(--dsw-alias-label-secondary)}.dshRemoteAcpStatus.isChecking::before{background:var(--dsw-alias-brand-primary)}',
    '.dshRemoteAcpRowActions{display:inline-flex;align-items:center;justify-content:flex-end;gap:4px;justify-self:end}.dshRemoteAcpActionBtn,.dshRemoteAcpRemoveBtn,.dshRemoteAcpAddTrigger{appearance:none;box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;gap:5px;height:28px;padding:0 8px;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;font-weight:500;line-height:1;white-space:nowrap;cursor:pointer;transition:color .14s,background .14s}.dshRemoteAcpActionBtn:hover:not(:disabled){color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover)}.dshRemoteAcpActionBtn.isConfigure{color:var(--dsw-alias-brand-primary)}.dshRemoteAcpActionBtn.isConfigure:hover:not(:disabled){color:var(--dsw-alias-brand-primary);background:color-mix(in srgb,var(--dsw-alias-brand-primary) 10%,transparent)}.dshRemoteAcpActionBtn:disabled,.dshRemoteAcpRemoveBtn:disabled,.dshRemoteAcpAddTrigger:disabled{opacity:.45;cursor:default}.dshRemoteAcpRemoveBtn{color:var(--dsw-alias-label-tertiary)}.dshRemoteAcpRemoveBtn:hover:not(:disabled){color:var(--dsw-alias-state-danger-primary);background:color-mix(in srgb,var(--dsw-alias-state-danger-primary) 10%,transparent)}',
    '.dshRemoteAcpDiag{margin:0;font-size:12px;line-height:1.45;color:var(--dsw-alias-label-tertiary);overflow-wrap:anywhere}.dshRemoteAcpAddTrigger{margin-top:6px;margin-left:8px;align-self:flex-start;color:var(--dsw-alias-label-tertiary)}.dshRemoteAcpAddTrigger:hover:not(:disabled){color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover)}.dshRemoteAcpAddForm{margin-top:8px;padding:12px 0 2px 16px;border-top:1px solid var(--dsw-alias-border-l3)}.dshRemoteAcpAddInputs{display:grid;grid-template-columns:minmax(90px,.85fr) minmax(130px,1.15fr) minmax(90px,.9fr) auto auto;gap:8px;align-items:center}.dshRemoteAcpAddInputs input{box-sizing:border-box;width:100%;min-width:0;height:32px;border:1px solid var(--dsw-alias-border-l2);border-radius:7px;background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-primary);padding:0 10px;font:inherit;font-size:12px}.dshRemoteAcpAddInputs input:focus-visible{border-color:var(--dsw-alias-brand-primary);outline:none}.dshRemoteAcpAddInputs button{box-sizing:border-box;height:32px;border:1px solid var(--dsw-alias-border-l2);border-radius:7px;background:transparent;color:var(--dsw-alias-label-primary);padding:0 12px;cursor:pointer;font:inherit;font-size:12px;font-weight:500;white-space:nowrap;transition:border-color .15s,background .15s}.dshRemoteAcpAddInputs button.isGhost{border-color:transparent;color:var(--dsw-alias-label-tertiary)}.dshRemoteAcpAddInputs button:hover:not(:disabled){border-color:var(--dsw-alias-label-dimmed);background:var(--dsw-alias-interactive-bg-hover)}.dshRemoteAcpAddInputs button.isGhost:hover:not(:disabled){border-color:transparent;color:var(--dsw-alias-label-primary)}.dshRemoteAcpAddInputs button:disabled{opacity:.45;cursor:default}@media(prefers-reduced-motion:reduce){.dshRemoteAcpChevron{transition:none}}',
    `.dshRemoteRpcAccess {
      display: grid;
      grid-template-columns: minmax(0, 1fr);
      margin-top: 10px;
      gap: 10px;
    }
    .dshRemoteRpcAccess p { margin: 0; }
    .dshRemoteRpcRow {
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto;
      align-items: center;
      gap: 16px;
      padding: 12px;
    }
    .dshRemoteRpcRow + .dshRemoteRpcRow { border-top: 1px solid var(--dsw-alias-border-l2); }
    .dshRemoteRpcMethods {
      display: grid;
      gap: 4px;
      overflow-wrap: anywhere;
      font-size: 12px;
      line-height: 1.5;
      color: var(--dsw-alias-label-tertiary);
    }
    .dshRemoteRpcMethods code { font: 12px/1.5 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
    .dshRemoteRpcMethods code:empty { display: none; }
    .dshRemoteRpcPending { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; }
    .dshRemoteRpcPending button { height: auto; min-height: 28px; white-space: normal; }
    .dshRemoteRpcAdvanced > summary {
      display: flex;
      align-items: center;
      gap: 4px;
      list-style: none;
      width: fit-content;
      padding: 4px 0;
      font-size: 12px;
      color: var(--dsw-alias-label-secondary);
      cursor: pointer;
    }
    .dshRemoteRpcAdvanced > summary::-webkit-details-marker { display: none; }
    .dshRemoteRpcAdvanced:not([open]) > summary .dshRemoteAcpChevron { transform: rotate(-90deg); }
    .dshRemoteRpcAdvanced > summary:hover { color: var(--dsw-alias-label-primary); }
    .dshRemoteHiveList { gap: 8px; }
    .dshRemoteHiveList > .dshRemoteAgentList + .dshRemoteAgentList { margin-top: 8px; }
    .dshRemoteHiveToolbar, .dshRemoteHiveHeader, .dshRemoteHiveRow {
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto;
      align-items: center;
      gap: 12px;
    }
    .dshRemoteHiveToolbar p { margin: 0; }
    .dshRemoteHiveHeader {
      padding: 6px 12px;
      border-top-left-radius: inherit;
      border-top-right-radius: inherit;
      background: color-mix(in srgb, var(--dsw-alias-label-primary) 5%, transparent);
    }
    .dshRemoteHiveTitle { display: flex; align-items: center; gap: 12px; }
    .dshRemoteHiveTitle strong { font-weight: 600; }
    .dshRemoteHiveTitle .dshRemoteAcpCountText {
      padding-inline-start: 12px;
      border-inline-start: 1px solid var(--dsw-alias-border-l2);
      white-space: nowrap;
    }
    .dshRemoteHiveRow { padding: 8px 12px; }
    .dshRemoteHiveRow + .dshRemoteHiveRow { border-top: 1px solid var(--dsw-alias-border-l3); }
    .dshRemoteHiveAgent, .dshRemoteHiveIdentity {
      display: grid;
      grid-template-columns: minmax(0, 1fr) min(148px, 34%);
      align-items: center;
      column-gap: 12px;
    }
    .dshRemoteHiveIdentity { grid-template-columns: min(180px, 42%) minmax(0, 1fr); }
    @container (max-width: 440px) {
      .dshRemoteHiveRow, .dshRemoteHiveHeader { padding-inline: 8px; }
      .dshRemoteHiveRow, .dshRemoteHiveHeader, .dshRemoteHiveTitle,
      .dshRemoteHiveAgent, .dshRemoteHiveIdentity { column-gap: 6px; }
      .dshRemoteHiveTitle .dshRemoteAcpCountText { padding-inline-start: 6px; }
    }
    .dshRemoteHiveModeText {
      padding-inline-start: 11px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .dshRemoteRpcAllowlist {
      display: grid;
      grid-template-columns: minmax(0, 1fr);
      margin-top: 12px;
      gap: 10px;
      overflow-wrap: anywhere;
    }
    .dshRemoteRpcAllowlist p { margin: 4px 0 0; }
    .dshRemoteRpcAllowlist textarea {
      box-sizing: border-box;
      width: 100%;
      min-width: 0;
      min-height: 84px;
      resize: vertical;
      border: 1px solid var(--dsw-alias-border-l2);
      border-radius: 7px;
      background: var(--dsw-alias-bg-layer-3);
      color: var(--dsw-alias-label-primary);
      padding: 8px 10px;
      font: 12px/1.5 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    }
    .dshRemoteRpcAllowlist textarea::placeholder { color: var(--dsw-alias-label-tertiary); }
    .dshRemoteRpcAllowlist textarea:disabled { opacity: .45; }
    .dshRemoteRpcFooter, .dshRemoteRpcActions {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px 12px;
    }
    .dshRemoteRpcFooter p { flex: 1 1 320px; }
    .dshRemoteRpcActions { margin-inline-start: auto; justify-content: flex-end; }
    .dshRemoteRpcFooter button { margin-inline-start: auto; }`,
    // Align model sharing controls with the surrounding native settings rows.
    `.dshRemoteModelShareSections {
      container-type: inline-size;
      --model-share-inset: 16px;
      --model-share-border: 1px;
      --model-share-action: 32px;
    }
    .dshRemoteModelShareSetting .dshRemoteBorrowHeading { margin-top: 16px; }
    .dshRemoteModelShareSetting .dshRemoteAcpList {
      box-sizing: border-box;
      width: 100%;
      margin-top: 10px;
      padding: 0 var(--model-share-inset);
      border: var(--model-share-border) solid var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l2));
      border-radius: var(--dsw-radius-xl, 10px);
      background: var(--dsw-alias-settings-card-fill, transparent);
    }
    .dshRemoteModelShareSetting .dshRemoteAcpRow {
      padding: 12px 0;
      gap: 8px;
    }
    .dshRemoteModelShareSetting .dshRemoteAcpRowMain {
      grid-template-columns: minmax(0, 1fr) auto;
      gap: 16px;
    }
    .dshRemoteModelShareSetting .dshRemoteAcpRowInfo>.dshRemoteAcpName { max-width: 100%; }
    .dshRemoteModelShareSetting .dshRemoteAcpRowActions { gap: 10px; }
    .dshRemoteBorrowRow .dshRemoteAcpRowMain { min-height: 28px; }
    .dshRemoteBorrowRow .dshRemoteAcpActionBtn.isPlaceholder { visibility: hidden; }
    .dshRemoteModelShareSetting .dshRemoteBorrowRow .dshRemoteAcpRowInfo {
      display: grid;
      grid-template-columns: 240px minmax(64px, 1fr) minmax(0, 1fr);
      gap: 12px;
    }
    .dshRemoteBorrowRow + .dshRemoteBorrowRow,
    .dshRemoteModelShareRow + .dshRemoteModelShareRow {
      border-top: .5px solid var(--dsw-alias-border-l2);
    }
    .dshRemoteBorrowRow .dshRemoteAcpName { grid-column: 1; }
    .dshRemoteBorrowRow .dshRemoteBorrowPresence { grid-column: 2; display: inline-flex; align-items: center; gap: 6px; color: var(--dsw-alias-label-secondary); font-size: 12px; white-space: nowrap; }
    .dshRemoteBorrowRow .dshRemoteBorrowPresence { min-width: 0; }
    .dshRemoteBorrowPresence>span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .dshRemoteBorrowRow .dshRemoteBorrowPresence.isFailed { color: var(--dsw-alias-label-secondary); }
    .dshRemoteBorrowPresence>i { box-sizing: border-box; width: 8px; height: 8px; flex: 0 0 8px; border: 1.5px solid currentColor; border-radius: 50%; }
    .dshRemoteBorrowPresence.isOnline { color: var(--dsw-alias-state-success-primary); }
    .dshRemoteBorrowPresence.isOnline>i { background: currentColor; }
    .dshRemoteBorrowRow .dshRemoteBorrowStatusLink { justify-self: start; color: var(--dsw-alias-state-success-primary); }
    .dshRemoteBorrowRow .dshRemoteModelShareLabels { grid-column: 3; }

    .dshRemoteAcpSetting>summary:focus-visible,
    .dshRemoteRpcAccess :is(textarea, button, summary, select):focus-visible,
    .dshRemoteModelShareSetting :is(.dshRemoteSwitch, button):focus-visible {
      outline: 2px solid var(--dsw-alias-brand-primary);
      outline-offset: 2px;
    }
    .dshRemoteModelShareSetting>summary.dshRemoteModelShareHeading {
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto auto;
      column-gap: 12px;
    }
    .dshRemoteModelShareHeading>.dshRemoteAcpSummaryMeta { justify-self: end; }
    .dshRemoteModelShareControls {
      display: inline-flex;
      align-items: center;
      justify-content: flex-end;
      gap: 16px;
    }
    .dshRemoteModelShareSwitch,
    .dshRemoteModelShareConcurrency {
      display: inline-flex;
      align-items: center;
      gap: 8px;
    }
    .dshRemoteModelShareSetting .dshRemoteModelShareConcurrency strong {
      white-space: normal;
      color: var(--dsw-alias-label-secondary);
      font-size: 12px;
      font-weight: 400;
    }
    .dshRemoteModelShareSetting :is(input[type=number], input[type=text], select) {
      box-sizing: border-box;
      height: 32px;
      min-width: 0;
      margin: 0;
      padding: 0 10px;
      border: .5px solid var(--dsw-alias-border-l4, var(--dsw-alias-border-l2));
      border-radius: var(--dsw-radius-md, 7px);
      background: var(--dsw-alias-bg-layer-3);
      color: var(--dsw-alias-label-primary);
      font: inherit;
      font-size: 13px;
    }
    .dshRemoteModelShareSetting :is(input[type=number], input[type=text], select):focus {
      outline: none;
      border-color: var(--dsw-alias-state-business-primary, var(--dsw-alias-brand-primary));
      box-shadow: inset 0 0 0 .5px var(--dsw-alias-state-business-primary, var(--dsw-alias-brand-primary));
    }
    .dshRemoteModelShareSetting .dshRemoteModelShareConcurrency input {
      flex: none;
      width: 64px;
      padding: 0 6px;
      text-align: center;
    }
    .dshRemoteModelShareAdd {
      align-self: flex-start;
    }
    .dshRemoteModelSharePicker {
      display: grid;
      grid-template-columns: minmax(0, 1fr);
      align-items: center;
      min-width: 0;
      max-width: 420px;
    }
    .dshRemoteModelSharePicker>* { grid-area: 1/1; }
    :is(.dshRemoteModelShareSetting, .dshRemoteHiveAgent) .dshRemoteModelSharePicker select {
      appearance: none;
      width: 100%;
      padding-inline-end: 32px;
      text-overflow: ellipsis;
      cursor: pointer;
    }
    .dshRemoteHiveAgent select {
      box-sizing: border-box;
      min-width: 0;
      height: 28px;
      padding: 0 10px;
      border: 1px solid var(--dsw-alias-border-l2);
      border-radius: 6px;
      background: var(--dsw-alias-bg-layer-3);
      color: var(--dsw-alias-label-primary);
      font: inherit;
    }
    .dshRemoteHiveAgent .dshRemoteModelSharePicker:has(select:disabled) { opacity: .45; }
    .dshRemoteHiveAgent .dshRemoteModelSharePicker select:disabled { cursor: default; }
    .dshRemoteModelSharePicker .dshRemoteHiveModeText { display: none; }
    @supports (appearance: base-select) {
      .dshRemoteHiveAgent .dshRemoteModelSharePicker select,
      .dshRemoteHiveAgent select::picker(select) {
        appearance: base-select;
      }
      .dshRemoteHiveAgent select::picker-icon { display: none; }
      .dshRemoteHiveAgent select { color: transparent; }
      .dshRemoteModelSharePicker .dshRemoteHiveModeText {
        display: block;
        padding-inline-end: 32px;
        color: var(--dsw-alias-label-primary);
        pointer-events: none;
      }
      .dshRemoteHiveAgent select::picker(select) {
        box-sizing: border-box;
        position-try-order: normal;
        width: anchor-size(width);
        max-height: min(280px, 40vh);
        margin-block: 4px;
        padding: 4px;
        border: 1px solid var(--dsw-alias-border-l2);
        border-radius: 8px;
        background: var(--dsw-alias-bg-layer-2);
        color: var(--dsw-alias-label-primary);
        box-shadow: 0 4px 16px rgba(0,0,0,.2);
      }
      .dshRemoteHiveAgent option {
        box-sizing: border-box;
        min-height: 28px;
        padding: 4px 6px;
        border-radius: 4px;
        white-space: normal;
        overflow-wrap: anywhere;
        cursor: pointer;
      }
      .dshRemoteHiveAgent option::checkmark { order: 1; margin-inline-start: auto; }
      .dshRemoteHiveAgent option:is(:hover, :focus-visible) { background: var(--dsw-alias-interactive-bg-hover); }
    }
    .dshRemoteModelSharePicker .dshRemoteAcpChevron {
      justify-self: end;
      margin-inline-end: 10px;
      width: 16px;
      height: 16px;
      pointer-events: none;
    }
    .dshRemoteModelShareAdd button {
      box-sizing: border-box;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      height: 32px;
      border: .5px solid var(--dsw-alias-border-l2);
      border-radius: var(--dsw-radius-md, 7px);
      background: transparent;
      color: var(--dsw-alias-label-primary);
      padding: 0 12px;
      font: inherit;
      font-size: 13px;
      white-space: nowrap;
      cursor: pointer;
    }
    .dshRemoteModelShareAdd button:hover:not(:disabled) {
      background: var(--dsw-alias-interactive-bg-hover);
    }
    .dshRemoteModelShareAdd button span { font-size: 18px; line-height: 1; }
    .dshRemoteModelShareSetting :is(input, select, button):disabled { opacity: .45; cursor: default; }
    .dshRemoteModelShareLabels {
      display: flex;
      flex-wrap: wrap;
      min-width: 0;
      max-width: 100%;
      gap: 6px;
      margin: 0;
      padding: 0;
      list-style: none;
    }
    .dshRemoteModelShareLabels>li {
      max-width: 100%;
      padding: 3px 8px;
      border-radius: 5px;
      background: var(--dsw-alias-bg-layer-3);
      color: var(--dsw-alias-label-secondary);
      font-size: 12px;
      line-height: 1.4;
      overflow-wrap: anywhere;
    }
    .dshRemoteModelShareList { padding: 0; margin: 0; list-style: none; }
    .dshRemoteModelShareRow {
      display: grid;
      grid-template-columns: minmax(0, 1fr) min(45%, 360px) var(--model-share-action);
      align-items: center;
      gap: 8px;
      padding: 8px 0;
      font-size: 13px;
    }
    .dshRemoteModelShareRow:first-child { padding-top: 0; }
    .dshRemoteModelShareRow>.dshRemoteModelSharePicker { max-width: none; }
    .dshRemoteModelShareRow>span {
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .dshRemoteModelShareRow input { width: 100%; }
    .dshRemoteModelShareRow input::placeholder { color: var(--dsw-alias-label-tertiary); }
    .dshRemoteModelShareRow .dshRemoteAcpRemoveBtn {
      width: var(--model-share-action);
      height: 32px;
      padding: 0;
      font-size: 18px;
    }
    @container (max-width: 660px) {
      .dshRemoteModelShareSetting .dshRemoteBorrowRow .dshRemoteAcpRowMain { grid-template-columns: 36% minmax(0, 1fr) auto; gap: 8px; }
      .dshRemoteModelShareSetting .dshRemoteBorrowRow .dshRemoteAcpRowInfo { display: contents; }
      .dshRemoteBorrowRow .dshRemoteAcpName { grid-column: 1; grid-row: 1; }
      .dshRemoteBorrowRow .dshRemoteBorrowPresence { grid-column: 2; grid-row: 1; }
      .dshRemoteBorrowRow .dshRemoteAcpRowActions { grid-column: 3; grid-row: 1; }
      .dshRemoteBorrowRow .dshRemoteModelShareLabels { grid-column: 1 / -1; grid-row: 2; }

      .dshRemoteModelShareSetting>summary.dshRemoteModelShareHeading { grid-template-columns: minmax(0, 1fr) auto; }
      .dshRemoteModelShareHeading>.dshRemoteAcpSummaryMeta { grid-column: 2; grid-row: 1; }
      .dshRemoteModelShareConcurrency { flex: auto; justify-content: flex-end; }
      .dshRemoteModelShareControls {
        grid-column: 1 / -1;
        grid-row: 2;
        flex-wrap: wrap;
        justify-content: flex-start;
        gap: 8px;
        padding-inline-end: 0;
      }
    }
    @container (max-width: 420px) {
      .dshRemoteModelShareControls { padding-inline-end: 0; }
      .dshRemoteModelShareSetting .dshRemoteBorrowRow .dshRemoteAcpRowMain { grid-template-columns: minmax(0, 1fr) auto; }
      .dshRemoteBorrowRow .dshRemoteBorrowPresence { grid-column: 1; grid-row: 2; }
      .dshRemoteBorrowRow .dshRemoteAcpRowActions { grid-column: 2; grid-row: 1 / 3; }
      .dshRemoteBorrowRow .dshRemoteModelShareLabels { grid-row: 3; }
      .dshRemoteModelShareRow { grid-template-columns: minmax(0, 1fr) var(--model-share-action); gap: 6px 8px; }
      .dshRemoteModelShareRow>span, .dshRemoteModelShareRow>.dshRemoteModelSharePicker { grid-column: 1; }
      .dshRemoteModelShareRow input { grid-column: 1 / -1; grid-row: 2; }
      .dshRemoteModelShareRow button { grid-column: 2; grid-row: 1; }
    }`,
    `.dshRemotePageBody>.dshRemoteHint { margin:0; line-height:1.5; }
    .dshRemoteHosts { container-type: inline-size; position: relative; font-size: 13px; line-height: 20px; overflow-wrap: anywhere; }
    .dshRemoteHosts .dshRemoteHostAccount { grid-template-columns: minmax(0,1fr); padding: 16px; margin-bottom: 16px; border: 0; border-radius: 12px; background: var(--dsw-alias-bg-layer-2); }
    .dshRemoteHostRegister { display: flex; flex-wrap: wrap; gap: 8px; }
    .dshRemoteHostRegister input, .dshRemoteHostRegister button { box-sizing: border-box; min-height: 38px; min-width: 0; padding: 8px 12px; border-radius: 8px; border: 1px solid var(--dsw-alias-border-l2); font: inherit; color: inherit; background: transparent; }
    .dshRemoteHostRegister input { flex: 1 1 180px; background: var(--dsw-alias-bg-layer-1); }
    .dshRemoteHostRegister input::placeholder { color: var(--dsw-alias-label-secondary); }
    .dshRemoteHostRegister button { cursor: pointer; }
    .dshRemoteHostRegister button:last-child { flex: 0 1 32%; background: var(--dsw-alias-label-primary); color: var(--dsw-alias-bg-layer-1); border-color: transparent; }
    .dshRemoteHostRegister button:hover:enabled { opacity: .85; }
    .dshRemoteHostRegister button:active:enabled { opacity: .7; }
    .dshRemoteHostRegister :disabled { cursor: default; opacity: .5; }
    @container (max-width: 580px) {
      .dshRemoteHostRegister { flex-direction: column; }
      .dshRemoteHostRegister input, .dshRemoteHostRegister button:last-child { flex: auto; }
      .dshRemoteHostRegister + .dshRemoteHostRegister { margin-top: 8px; }
    }

    .dshRemoteHostToolbar, .dshRemoteHostList { scrollbar-width: thin; }
    .dshRemoteHostToolbar { scrollbar-gutter: stable; }
    .dshRemoteHostToolbar { display: flex; flex-wrap: wrap; gap: 4px 16px; align-items: center; padding: 0 12px 8px 0; overflow: hidden; }
    .dshRemoteDeviceActions { display:flex; align-items:center; justify-content:space-between; gap:8px 20px; flex-wrap:wrap; margin-top:14px; }
    .dshRemoteDeviceActions:empty { display:none; }
    .dshRemoteSectionTitle, .dshRemoteHostControlToggle { display: flex; align-items: center; gap: 12px; min-height: 30px; min-width: 0; }
    .dshRemoteSectionTitle { flex-wrap: wrap; }
    .dshRemoteSectionTitle>strong, .dshRemoteHosts .dshRemoteHostAccount>strong { font-size: 15px; font-weight: 600; line-height: 22px; }
    .dshRemoteManageHosts { margin-inline-start:auto; color: var(--dsw-alias-label-secondary); text-decoration: none; padding-block: 5px; }
    .dshRemoteManageHosts:hover { color: var(--dsw-alias-label-primary); text-decoration: underline; text-underline-offset: 3px; }
    .dshRemoteHostControlToggle { gap: 8px; color: var(--dsw-alias-label-secondary); }
    .dshRemoteHostControlToggle>span { min-width: 0; }
    .dshRemoteHostControlToggle>:last-child { flex-shrink: 0; }
    .dshRemoteConnectedMenu { margin-inline-start: auto; min-width: 0; }
    .dshRemoteConnectedMenu>button { min-height: 30px; padding: 5px 0; background: transparent; border: 0; color: var(--dsw-alias-state-success-primary); font-weight: 500; cursor: pointer; text-decoration: underline; text-decoration-color: color-mix(in srgb,currentColor 45%,transparent); text-underline-offset: 3px; }
    .dshRemoteConnectedCount:is(:hover,[aria-expanded=true]) { text-decoration-color: currentColor; }
    .dshRemoteConnectedCount:disabled { color: var(--dsw-alias-label-secondary); text-decoration: none; cursor: default; }
    .dshRemoteHostList { max-height: 320px; overflow-y: auto; overscroll-behavior: contain; scrollbar-gutter:stable both-edges; padding-block:8px; border-radius: 12px; background: var(--dsw-alias-bg-layer-2); }
    .dshRemoteHostList.isCollapsed { max-height: none; }
    .dshRemoteHostList>p { margin: 8px 12px; color: var(--dsw-alias-label-secondary); }
    .dshRemoteHostList>button { width: 100%; box-sizing: border-box; display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 12px; text-align: start; background: transparent; border: 0; border-radius: 10px; cursor: pointer; overflow-wrap: anywhere; }
    .dshRemoteHostList>button:focus-visible { outline-offset: -2px; }
    .dshRemoteHostList>button:disabled { cursor: default; }
    .dshRemoteHostList>button:disabled:not([aria-current]) { color: var(--dsw-alias-label-secondary); }
    .dshRemoteHostList>button>span, .dshRemoteClientRow>span { min-width: 0; display: flex; flex-direction: column; gap: 2px; }
    .dshRemoteHostList strong, .dshRemoteClientRow strong { font-size: 14px; font-weight: 500; line-height: 22px; }
    .dshRemoteHostList small, .dshRemoteClientRow small { color: var(--dsw-alias-label-secondary); font-size: 13px; line-height: 20px; }
    .dshRemoteHostList>button>small, .dshRemoteClientRow>small { flex: none; max-width: 45%; text-align: end; }
    .dshRemoteHostList>button:enabled>small, .dshRemoteHostList>button[aria-current]>small { color: var(--dsw-alias-state-success-primary); }


    .dshRemoteConnectedPanel { box-sizing: border-box; position: absolute; inset-inline-end: 0; z-index: 4; width: min(340px,100%); max-height: min(280px,40vh); overflow: auto; overscroll-behavior: contain; border: 1px solid var(--dsw-alias-border-l2); border-radius: 12px; background: var(--dsw-alias-bg-layer-2); box-shadow: 0 10px 28px var(--dsw-alias-shadow-l2); padding: 12px 14px 4px; }
    .dshRemoteConnectedPanelHeader { display: flex; align-items: baseline; justify-content: space-between; flex-wrap: wrap; gap: 4px 12px; padding-bottom: 4px; }
    .dshRemoteConnectedPanelTitle { font-size: 14px; font-weight: 600; }
    .dshRemoteClientRow { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 8px 0; }
    .dshRemoteClientRow + .dshRemoteClientRow { border-top: 1px solid var(--dsw-alias-border-l2); }
    .dshRemoteClientRow .dshRemoteClientOnline { display: inline-flex; align-items: center; gap: 6px; color: var(--dsw-alias-state-success-primary); }
    .dshRemoteClientOnline::before { content: ''; flex: none; width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
    .dshRemoteFooterStatus { display:flex; align-items:center; justify-content:center; gap:8px; flex:1 1 88px; min-width:24px; min-height:16px; text-align:center; }
    .dshRemoteAccountProfile { display:flex; flex-wrap:wrap; align-items:center; flex:1 1 220px; gap:4px 16px; min-width:0; overflow-wrap:anywhere; }
    .dshRemoteAccountFooter, .dshRemoteAccountActions { display:flex; align-items:center; flex-wrap:wrap; min-width:0; overflow-wrap:anywhere; }
    .dshRemotePage .dshRemoteAccountFooter{display:flex;align-items:center;justify-content:space-between;gap:12px 16px;flex-wrap:wrap;margin:2px 0 0;padding:14px 0 0;border:0;border-top:1px solid var(--dsw-alias-border-l2);border-radius:0;background:transparent;color:var(--dsw-alias-label-secondary);font-size:12px}
    .dshRemotePage .dshRemoteAccountActions{display:flex;align-items:center;justify-content:flex-end;gap:8px;flex-wrap:wrap;margin:0;min-width:0}

    .dshRemoteAccountFooter button, .dshRemoteAccountFooter a { padding: 6px 0; border: 0; background: transparent; cursor: pointer; text-underline-offset: 3px; }
    .dshRemoteAccountFooter .dshRemoteAccountUpdate { color: var(--dsw-alias-brand-primary); font-weight: 500; text-decoration: none; }
    .dshRemoteAccountPlan { color: var(--dsw-alias-label-primary); text-decoration: underline; }
    @media (max-width: 760px) { .dshRemoteAccountPlanCopy { display: none; } }
    .dshRemoteAccountFooter :is(a,button:enabled):hover { color: var(--dsw-alias-label-primary); text-decoration: underline; }
    .dshRemotePage :is(.dshRemoteAccountSettings,.dshRemoteAccountExit,.dshRemotePageBack) {
      display:inline-flex; align-items:center; justify-content:center; min-height:34px; padding:0 12px;
      border:1px solid transparent; border-radius:9px; color:var(--dsw-alias-label-secondary);
      font-size:13px; font-weight:500; line-height:1.2; white-space:nowrap; transition:background .16s,color .16s;
    }
    .dshRemotePage :is(.dshRemoteAccountSettings,.dshRemotePageBack):enabled:hover {
      background:var(--dsw-alias-interactive-bg-hover); color:var(--dsw-alias-label-primary); text-decoration:none;
    }
    .dshRemotePage .dshRemoteAccountExit { color:var(--dsw-alias-state-error-primary); }
    .dshRemotePage .dshRemoteAccountExit:hover:not(:disabled){border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 26%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 9%,transparent);color:var(--dsw-alias-state-error-primary);text-decoration:none}
    .dshRemoteAccountFooter button:disabled { opacity: .6; cursor: default; }
    .dshRemoteHosts :is(input,a,.dshRemoteConnectedPanel):focus-visible, .dshRemoteAccountFooter a:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
    .dshRemoteHosts :is(a,button:enabled):active, .dshRemoteAccountFooter :is(a,button:enabled):active { opacity: .8; }`,
    '.dshRemoteProgressStatus{display:inline-flex;align-items:center;gap:8px}',
    '.dshRemoteProgress{display:flex;flex-direction:column;gap:8px;margin:12px 0;padding:12px 14px;border:1px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-bg-layer-2)}.dshRemoteProgressHeader{display:flex;align-items:center;justify-content:space-between;gap:12px}.dshRemoteProgressHeader strong{font-size:13px;font-weight:600}.dshRemoteProgressHeader span{color:var(--dsw-alias-label-secondary);font-size:12px}.dshRemoteProgressBar{height:6px;overflow:hidden;border-radius:999px;background:var(--dsw-alias-bg-layer-3)}.dshRemoteProgressBar>span{display:block;width:100%;height:100%;border-radius:inherit;background:var(--dsw-alias-brand-primary);transform-origin:left center;transition:transform .22s ease-out}[dir="rtl"] .dshRemoteProgressBar>span{transform-origin:right center}.dshRemoteProgress p{margin:0;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:1.45}.dshRemoteProgressRoute{font-weight:500}.dshRemoteProgressRoute .isActive{color:var(--dsw-alias-state-success-primary);font-weight:700}.dshRemoteProgressRouteArrow{color:var(--dsw-alias-label-tertiary)}@media(prefers-reduced-motion:reduce){.dshRemoteProgressBar>span{transition:none}}',
    '.dshRemoteHint{margin:12px 0;color:var(--dsw-alias-label-secondary);font-size:13px}',
    '.dshRemotePage.hasSelectedHost>.dshRemotePageHeader{flex-shrink:0}',
    `
    .dshRemotePage.hasSelectedHost>.dshRemotePageBody { min-height:0; gap:12px; overflow-wrap:anywhere }
    .dshRemotePage.hasSelectedHost .dshRemotePageBody>p { flex:none; font-size:13px; line-height:1.5 }
    .dshRemoteBrowser { display:flex; flex-direction:column; min-height:0; flex:1 1 auto; font-size:14px; line-height:1.5 }
    .dshRemoteWorkspaceLists {
      overflow:auto; min-height:120px; overscroll-behavior:contain;
      margin-inline-end:-12px; padding-inline-end:12px;
    }
    .dshRemoteBrowser :is(button,input):focus-visible { outline:2px solid var(--dsw-alias-brand-primary); outline-offset:-2px }
    .dshRemoteBrowser :is(button,input):disabled { opacity:.55; cursor:default }
    .dshRemoteBrowser :is(.dshRemoteWorkspaceHeading,.dshRemoteWorkspaceSourceHeading) {
      display:flex; flex-direction:row; align-items:center; justify-content:space-between; gap:12px; margin-bottom:6px;
    }
    .dshRemoteBrowser strong { font-weight:600 }
    .dshRemoteCodexWorkspaceGroup { margin-top:16px; padding-top:10px; border-top:1px solid var(--dsw-alias-border-l2) }
    .dshRemoteWorkspaceLists button { border:0; border-radius:8px; background:transparent; cursor:pointer; padding:8px 12px }
    .dshRemoteWorkspaceLists button:enabled:hover { background:var(--dsw-alias-interactive-bg-hover) }
    .dshRemoteWorkspaceLists button:enabled:active { background:var(--dsw-alias-interactive-bg-active,var(--dsw-alias-interactive-bg-hover)) }
    .dshRemoteWorkspaceLists .dshRemoteAddWorkspace { width:32px; height:32px; display:grid; place-items:center; flex:none; padding:0; border:1px solid var(--dsw-alias-border-l2); border-radius:9px }
    .dshRemoteAddWorkspaceIcon { width:20px; height:20px }
    .dshRemoteWorkspaceLists .dshRemoteCancelWorkspace { flex:none; color:var(--dsw-alias-label-secondary); font-size:13px }
    .dshRemoteDirectoryList,.dshRemoteFolderList { display:grid; grid-template-columns:minmax(0,1fr); gap:2px }
    .dshRemoteDirectoryList:not(:empty),.dshRemoteFolderList:not(:empty) {
      gap:0; border:1px solid var(--dsw-alias-border-l2); border-radius:12px; overflow:hidden;
    }
    .dshRemoteWorkspaceLists :is(.dshRemoteDirectoryList,.dshRemoteFolderList)>button {
      border-radius:0; border-bottom:1px solid var(--dsw-alias-border-l3);
    }
    .dshRemoteWorkspaceLists :is(.dshRemoteDirectoryList,.dshRemoteFolderList)>button:last-child { border-bottom:0 }
    .dshRemoteDirectoryList>button:not(.dshRemoteWorkspaceMore) {
      min-height:52px; padding:10px 14px;
      display:grid; grid-template-columns:22px minmax(0,1fr); gap:2px 10px; text-align:start;
    }
    .dshRemoteDirectoryList>button.isSelected {
      background:var(--dsw-alias-interactive-bg-hover); box-shadow:inset 3px 0 0 var(--dsw-alias-label-primary);
    }
    .dshRemoteWorkspaceIcon { grid-row:1/3; align-self:center; width:22px; height:22px; object-fit:contain; border-radius:6px }
    .dshRemoteWorkspaceIcon.isBrand { border-radius:0; color:var(--dsw-alias-label-primary) }
    .dshRemoteWorkspaceIcon.isHarness { color:#7188ff }
    .dshRemoteDirectoryList>button>span { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-weight:500 }
    .dshRemoteDirectoryList>button>small { display:flex; gap:4px; white-space:nowrap; color:var(--dsw-alias-label-secondary); font-size:13px }
    .dshRemotePathTail { overflow:hidden; text-overflow:ellipsis; direction:rtl; text-align:left }
    .dshRemoteWorkspaceLists .dshRemoteWorkspaceMore { width:100%; min-height:36px; padding:6px; font-size:13px; color:var(--dsw-alias-label-secondary) }
    .dshRemoteWorkspaceLists .dshRemoteWorkspaceMore:hover { color:var(--dsw-alias-label-primary) }
    .dshRemoteWorkspaceLists p { margin:12px 0; color:var(--dsw-alias-label-secondary); font-size:13px }
    .dshRemoteDirectoryLoading { display:flex; align-items:center; justify-content:center; gap:8px; min-height:64px }
    .dshRemoteDirectoryLoading .dshRemoteLoginSpinner { order:0 }
    .dshRemoteFolderBrowser { min-height:min(280px,36vh) }
    .dshRemotePathBar { display:flex; gap:8px; margin-bottom:8px }
    .dshRemotePathBar input,.dshRemotePathBar button { min-height:40px; color:inherit; background:transparent; border:1px solid var(--dsw-alias-border-l2); border-radius:8px }
    .dshRemotePathBar input { flex:1; min-width:0; padding:7px 10px; font:inherit }
    .dshRemoteCrumbs { display:flex; flex-wrap:wrap; align-items:center; gap:2px; margin-bottom:8px }
    .dshRemoteCrumbs>button { max-width:100%; min-height:32px; padding:5px 7px; color:var(--dsw-alias-label-secondary); font-size:13px; overflow-wrap:anywhere }
    .dshRemoteCrumbs>button:not(:last-child)::after { content:" /"; color:var(--dsw-alias-label-tertiary) }
    .dshRemoteBrowser .dshRemoteCrumbs>button[aria-current] { opacity:1; color:var(--dsw-alias-label-primary); font-weight:600 }
    .dshRemoteFolderList>button { min-height:40px; display:flex; align-items:center; gap:10px; text-align:start; overflow-wrap:anywhere }
    .dshRemoteFolderList svg { flex:none; color:var(--dsw-alias-label-secondary) }
    .dshRemoteFolderBrowser>small { display:block; margin-top:8px; color:var(--dsw-alias-state-warning-primary,var(--dsw-alias-label-secondary)); font-size:13px }
    .dshRemoteOpenBar { display:flex; flex:none; align-items:center; flex-wrap:wrap; gap:20px; margin-top:20px; padding:12px 14px; border:1px solid var(--dsw-alias-border-l2); border-radius:12px; background:var(--dsw-alias-bg-layer-2) }
    .dshRemoteOpenBar>div { min-width:0; flex:1 1 200px; display:flex; flex-direction:column; gap:3px }
    .dshRemoteOpenBar span { color:var(--dsw-alias-label-secondary); font-size:13px }
    .dshRemoteOpenBar strong { overflow:auto; max-height:4.5em; overflow-wrap:anywhere; user-select:text; font-size:13px; font-weight:500 }
    .dshRemoteOpenBar>button { max-width:100%; margin-inline-start:auto; overflow-wrap:anywhere }
    .dshRemoteOpenBar>button:enabled:hover { opacity:.88 }
    .dshRemoteOpenBar>button:enabled:active { opacity:.75 }
    @media(max-width:460px) { .dshRemoteOpenBar>button { width:100% } }
    @media(max-height:440px) {
      .dshRemotePage.hasSelectedHost .dshRemoteBrowser { flex:none }
      .dshRemoteWorkspaceLists { overflow:visible; min-height:0; margin-inline-end:0; padding-inline-end:0 }
    }`,
    '.dshRemoteDevelopmentSettings{width:100%;margin:0}.dshRemoteDevelopmentSettings .dshRemotePathField{display:flex;flex-direction:column;gap:6px;margin:8px 0}.dshRemoteDevelopmentSettings .dshRemotePathField>label{color:var(--dsw-alias-label-primary);font-size:13px;font-weight:500;line-height:1.5}',
    '.dshRemotePathField{display:flex;flex-direction:column;gap:6px;margin-top:20px}.dshRemotePathField>span{font-size:13px;font-weight:600}.dshRemotePathField>input{min-height:40px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-3);color:inherit;padding:0 12px;font:inherit}.dshRemotePathField>small{color:var(--dsw-alias-label-secondary)}',
    '.dshRemoteOpenBar>button,.dshRemoteEnable>button{min-height:40px;flex:0 0 auto;border:0;border-radius:8px;background:var(--dsw-alias-label-primary);color:var(--dsw-alias-bg-layer-1);padding:8px 16px;cursor:pointer}.dshRemoteOpenBar>button:disabled,.dshRemoteEnable>button:disabled{opacity:.5;cursor:default}',
    `
      .dshRemoteEnable,.dshRemoteInlineSignIn {
        box-sizing:border-box; width:min(760px,calc(100% - 32px)); min-width:0; margin:0 auto; container-type:inline-size;
        display:flex; flex-direction:column; flex:none; gap:10px; line-height:1.5; overflow-wrap:anywhere;
      }
      .dshRemoteInlineSignIn { margin-bottom:24px; }
      .dshRemoteLoginHeading { max-width:480px; margin-inline:auto; color:var(--dsw-alias-label-primary); font-weight:700; text-align:center; font-size:14px; }
      .dshRemoteLoginHeading>a { color:inherit; font-weight:inherit; text-decoration:none; }
      .dshRemoteLoginHeading>a:hover { text-decoration:underline; text-underline-offset:3px; }
      .dshRemoteLoginTabs,.dshRemoteLoginContent { width:min(400px,calc(100% - 32px)); margin-inline:auto; }
      .dshRemoteEnable>.dshRemoteLoginTabs,.dshRemoteEnable>.dshRemoteLoginContent,
      .dshRemoteInlineSignIn>.dshRemoteLoginTabs,.dshRemoteInlineSignIn>.dshRemoteLoginContent { width:min(480px,100%); }
      .dshRemoteLoginTabs { display:flex; flex-wrap:wrap; border-bottom:1px solid var(--dsw-alias-border-l2); }
      .dshRemoteLoginTabs>button {
        min-width:0; flex:1 0 auto; max-width:100%; min-height:38px; padding:6px 10px; border:0; border-radius:6px 6px 0 0;
        background:transparent; color:var(--dsw-alias-label-secondary); font:inherit; font-size:13px; font-weight:600; cursor:pointer;
      }
      .dshRemoteLoginTabs>button:hover:not(:disabled) { color:var(--dsw-alias-label-primary); background-color:var(--dsw-alias-interactive-bg-hover); }
      .dshRemoteLoginTabs>button.isActive { color:var(--dsw-alias-label-primary); font-weight:600; background-image:linear-gradient(var(--dsw-alias-brand-primary) 0 0); background-size:100% 2px; background-position:bottom; background-repeat:no-repeat; }
      .dshRemoteLoginTabs>button:disabled { cursor:default; }
      .dshRemoteLoginTabs>button:only-child { flex:none; padding-inline:0; text-align:start; }
      .dshRemoteLoginContent {
        display:flex; flex-direction:column; align-items:center; justify-content:flex-start; gap:14px;
        overflow:auto; scrollbar-gutter:stable both-edges; overscroll-behavior:contain;
        box-sizing:border-box; height:338px; min-height:338px; padding:12px 0 0; font-size:13px; text-align:center;
      }
      .dshRemoteLoginContent>* { flex-shrink:0; }
      .dshRemoteLoginHeading+.dshRemoteLoginContent,.dshRemoteInlineSignIn>.dshRemoteLoginContent:first-child { height:387px; min-height:387px; }
      .dshRemoteLoginContent:has(.dshRemoteClientLogin) { justify-content:flex-start; align-items:stretch; text-align:start; }
      .dshRemoteLoginContent:has(.dshRemoteQrOpen,.dshRemoteQrPlaceholder,.dshRemotePairingQr) { justify-content:flex-start; }
      .dshRemoteLoginContent:has(.dshRemoteClientLogin)>p { justify-content:flex-start; }
      .dshRemoteLoginContent>[role=tabpanel] { width:100%; min-width:0; }
      .dshRemoteLoginContent p { margin:0; line-height:1.5; }
      .dshRemoteLoginContent>p { display:flex; align-items:center; justify-content:center; flex-wrap:wrap; gap:6px; color:var(--dsw-alias-label-secondary); }
      .dshRemoteLoginContent>p>button { border:0; border-radius:6px; background:transparent; color:var(--dsw-alias-brand-primary); padding:4px; cursor:pointer; }
      .dshRemoteLoginContent>p>button:hover:not(:disabled) { text-decoration:underline; }
      .dshRemoteLoginContent button:disabled,.dshRemoteServiceAddress button:disabled { opacity:.5; cursor:default; }
      :is(.dshRemoteEnable,.dshRemoteInlineSignIn) :is(input,button,a):focus-visible { outline:2px solid var(--dsw-alias-brand-primary); outline-offset:2px; }
      .dshRemoteLoginTabs>button:focus-visible { outline-offset:-2px; }
      .dshRemoteClientLogin { width:100%; display:flex; flex-direction:column; gap:12px; font-size:14px; }
      .dshRemoteClientLogin input::placeholder { color:var(--dsw-alias-label-secondary); opacity:1; }
      .dshRemoteClientLogin input,.dshRemoteLoginServer input,.dshRemotePairing input {
        box-sizing:border-box; min-width:0; width:100%; min-height:40px; padding:0 12px; font:inherit; border-radius:8px;
        border:1px solid var(--dsw-alias-border-l2); color:var(--dsw-alias-label-primary); background:var(--dsw-alias-bg-layer-3);
      }
      .dshRemoteClientLogin button { min-height:40px; border:0; border-radius:8px; background:var(--dsw-alias-label-primary); color:var(--dsw-alias-bg-layer-1); padding:8px 16px; cursor:pointer; }
      .dshRemoteClientLogin input[autocomplete=one-time-code]+button { background:transparent; border:1px solid var(--dsw-alias-border-l2); color:var(--dsw-alias-label-primary); }
      .dshRemoteClientLogin input[autocomplete=one-time-code]+button:hover:enabled { background:var(--dsw-alias-interactive-bg-hover); }
      .dshRemotePasswordHint { color:var(--dsw-alias-label-secondary); font-size:13px; text-wrap:pretty; }
      .dshRemoteLoginLoader { box-sizing:border-box; flex:none; width:14px; height:14px; border:2px solid currentColor; border-right-color:transparent; border-radius:50%; animation:dshRemoteLoginSpin .8s linear infinite; }
      @keyframes dshRemoteLoginSpin { to { transform:rotate(360deg); } }
      @media(prefers-reduced-motion:reduce) { .dshRemoteLoginLoader { animation:none; } }
    `,
    '.dshRemoteLoginProgress{display:flex;align-items:center;justify-content:center;gap:8px;min-height:24px;color:var(--dsw-alias-label-secondary);font-size:12px}.dshRemoteLoginSpinner{order:1;display:inline-flex;align-items:center;justify-content:center;gap:12px;width:24px;height:16px;flex:0 0 auto}.dshRemoteLoginSpinner::before,.dshRemoteLoginSpinner::after{content:"";width:4px;height:4px;border-radius:50%;background:currentColor;animation:dshRemoteLoginPulse 1.2s ease-in-out infinite}.dshRemoteLoginSpinner::after{animation-delay:.2s}.dshRemoteLoginSpinner{background:radial-gradient(circle,currentColor 2px,transparent 2.5px) center/4px 4px no-repeat;animation:dshRemoteLoginPulse 1.2s ease-in-out .1s infinite}@keyframes dshRemoteLoginPulse{0%,80%,100%{opacity:.35}40%{opacity:1}}@media(prefers-reduced-motion:reduce){.dshRemoteLoginSpinner,.dshRemoteLoginSpinner::before,.dshRemoteLoginSpinner::after{animation:none;opacity:.65}}',
    `
      .dshRemoteQrLogin,.dshRemotePairing { display:flex; flex-direction:column; width:100%; align-items:center; gap:14px; text-align:center; }
      .dshRemoteQrLogin { --browser-link-space:28px; }
      .dshRemoteQrOpen {
        display:flex; flex-direction:column; align-items:center; width:min(200px,100%); border-radius:12px;
        color:var(--dsw-alias-label-secondary); text-decoration:none;
      }
      .dshRemoteQrOpen>span { display:flex; align-items:flex-end; min-height:var(--browser-link-space); }
      .dshRemoteQrOpen:hover>span { color:var(--dsw-alias-label-primary); text-decoration:underline; text-underline-offset:3px; }
      .dshRemoteQrLogin>.dshRemoteQrPlaceholder { margin-bottom:var(--browser-link-space); }
      .dshRemoteQrOpen>img,.dshRemotePairingQr,.dshRemoteQrPlaceholder {
        display:block; box-sizing:border-box; flex:none; width:min(200px,100%); height:auto; aspect-ratio:1;
        border:1px solid var(--dsw-alias-border-l2); border-radius:12px; padding:8px; background:#fff;
      }
      .dshRemoteQrOpen:hover,.dshRemoteQrOpen:hover>img,.dshRemotePairingQr:hover { transform:none; scale:none; }
      .dshRemoteQrPlaceholder { display:grid; place-items:center; background:var(--dsw-alias-bg-layer-2); }
      .dshRemoteQrInstructions { display:grid; gap:4px; }
      .dshRemoteQrInstructions>strong { font-size:14px; font-weight:600; }
      .dshRemoteQrLogin p,.dshRemotePairingCodeWarning,.dshRemotePairingInstructions>span+span { color:var(--dsw-alias-label-secondary); }
      .dshRemoteQrLogin p.dshRemoteError { color:var(--dsw-alias-state-error-primary); }
      .dshRemoteLoginContent .dshRemoteLoginProgress { font-size:13px; }
      .dshRemoteServiceAddress {
        display:grid; grid-template-columns:minmax(0,1fr) auto 146px 32px minmax(0,1fr); align-items:center; column-gap:6px; min-height:36px;
        font-size:13px; font-weight:400; line-height:20px; color:var(--dsw-alias-label-secondary);
      }
      .dshRemoteServiceAddress>span { grid-column:2; text-align:end; }
      .dshRemoteServiceAddress>a,.dshRemoteLoginServer>input {
        box-sizing:border-box; width:100%; min-width:0; padding:0 6px; border:1px solid transparent;
      }
      .dshRemoteServiceAddress>a { overflow-wrap:anywhere; color:inherit; text-decoration:none; }
      .dshRemoteServiceAddress>a:hover { color:var(--dsw-alias-label-primary); text-decoration:underline; }
      .dshRemoteLoginServer { display:contents; font:inherit; }
      .dshRemoteLoginServer>input { height:30px; min-height:30px; font:inherit; border-color:var(--dsw-alias-border-l2); border-radius:6px; }
      .dshRemoteServiceAddress .dshRemoteLoginServer>input:focus-visible {
        outline:1px solid var(--dsw-alias-label-secondary); outline-offset:-1px;
      }
      .dshRemoteLoginServerActions { grid-column:4/-1; display:flex; flex-wrap:wrap; align-items:center; gap:6px; }
      .dshRemoteServiceAddress button {
        display:inline-flex; align-items:center; justify-content:center; box-sizing:border-box; min-height:30px;
        padding:4px 6px; border:1px solid var(--dsw-alias-border-l2); border-radius:7px;
        color:inherit; background:transparent; font:inherit; cursor:pointer;
      }
      .dshRemoteServiceAddress .dshRemoteServiceAddressEdit { width:32px; height:30px; padding:0; border:0; background:transparent; }
      .dshRemoteServiceAddress button:hover:not(:disabled) { background:var(--dsw-alias-interactive-bg-hover); }
      .dshRemoteLoginServer button[type=submit]:enabled { color:var(--dsw-alias-label-primary); background:var(--dsw-alias-bg-layer-3); }
      @container (min-width:480px) and (max-width:550px) {
        .dshRemoteLoginServerActions { gap:4px; }
        .dshRemoteLoginServer button { padding-inline:3px; font-size:12px; }
      }
      @container (max-width:479px) {
        .dshRemoteServiceAddress { grid-template-columns:1fr fit-content(35%) minmax(0,146px) 32px 1fr; row-gap:6px; }
        .dshRemoteLoginServerActions { grid-column:1/-1; justify-content:center; }
      }
      .dshRemotePairingHeading,.dshRemotePairingQrActions,.dshRemotePairingActions,.dshRemotePairingCodeActions {
        display:flex; align-items:center; justify-content:center; gap:6px 12px; flex-wrap:wrap; max-width:100%;
      }
      .dshRemotePairingActions:empty { display:none; }
      .dshRemotePairing:has(.dshRemotePairingQrActions) { gap:3px; }
      .dshRemotePairingQrActions { min-height:36px; }
      .dshRemotePairingCountdown { font-size:12px; font-variant-numeric:tabular-nums; color:var(--dsw-alias-label-secondary); }
      .dshRemotePairingInstructions,.dshRemotePairingIdentity { display:grid; gap:4px; min-width:0; max-width:100%; }
      .dshRemotePairingInstructionPrimary,.dshRemotePairingIdentity>strong { font-size:14px; font-weight:500; color:var(--dsw-alias-label-primary); }
      .dshRemotePairingInstructions a { color:inherit; text-underline-offset:3px; }
      .dshRemotePairingIdentity code { font:13px/1.5 var(--dsw-font-mono,ui-monospace,monospace); color:var(--dsw-alias-label-secondary); }
      .dshRemotePairing:has(.dshRemotePairingIdentity) { align-items:stretch; gap:8px; text-align:start; }
      .dshRemotePairing:has(.dshRemotePairingIdentity) .dshRemotePairingHeading { flex-direction:column; justify-content:flex-start; gap:2px; text-align:center; }
      .dshRemotePairing:has(.dshRemotePairingIdentity) .dshRemotePairingInstructions { justify-items:center; text-align:center; }
      .dshRemotePairing:has(.dshRemotePairingIdentity) .dshRemotePairingInstructionPrimary { font-size:15px; font-weight:600; line-height:22px; }
      .dshRemotePairing:has(.dshRemotePairingIdentity) .dshRemotePairingIdentity { display:flex; flex-wrap:wrap; align-items:baseline; justify-content:center; gap:2px 10px; padding:0; border-radius:0; background:transparent; text-align:center; }
      .dshRemotePairing:has(.dshRemotePairingIdentity) .dshRemotePairingIdentity>strong { font-size:14px; font-weight:600; line-height:22px; }
      .dshRemotePairing:has(.dshRemotePairingIdentity) .dshRemotePairingIdentity code { font-size:12px; line-height:18px; }
      .dshRemotePairing:has(.dshRemotePairingIdentity) .dshRemotePairingCodeForm { gap:6px; text-align:center; }
      .dshRemotePairing:has(.dshRemotePairingIdentity) .dshRemotePairingCodeForm label { justify-items:center; gap:4px; }
      .dshRemotePairing:has(.dshRemotePairingIdentity) .dshRemotePairingCodeWarning { font-size:12px; text-align:center; line-height:18px; }
      .dshRemotePairing:has(.dshRemotePairingIdentity) :is(.dshRemotePairingActions,.dshRemotePairingCodeActions) { margin-top:0; }
      .dshRemotePairingIdentity { padding:12px 14px; border-radius:10px; background:var(--dsw-alias-bg-layer-2); }
      .dshRemotePairingCodeForm { width:100%; display:grid; gap:10px; text-align:start; }
      .dshRemotePairingCodeForm label { display:grid; gap:6px; font-weight:500; }
      .dshRemotePairingCodeForm input { text-align:center; font-size:18px; letter-spacing:.18em; font-variant-numeric:tabular-nums; }
      .dshRemotePairingCodeForm input::placeholder { font-size:13px; letter-spacing:normal; color:var(--dsw-alias-label-secondary); opacity:1; }
      .dshRemotePairingCodeActions,.dshRemotePairing:has(.dshRemotePairingIdentity) .dshRemotePairingActions { justify-content:flex-start; margin-top:4px; }
      .dshRemotePairingCodeActions button { flex:1; }
      .dshRemotePairing button,.dshRemoteLoginContent .dshRemoteReconnect { min-height:36px; white-space:normal; font-size:13px; line-height:1.5; }
      .dshRemotePairing .dshRemoteSave { background:var(--dsw-alias-label-primary); color:var(--dsw-alias-bg-layer-1); }
      .dshRemoteQrLogin button.dshRemoteSave { background:var(--dsw-alias-label-primary); color:var(--dsw-alias-bg-layer-1); border:0; }
      .dshRemoteLoginContent :is(.dshRemoteSave,.dshRemoteClientLogin button):hover:not(:disabled) { opacity:.88; }
      .dshRemoteLoginContent button:active:not(:disabled),.dshRemoteServiceAddress button:active:not(:disabled) { opacity:.75; }
      .dshRemotePairing .dshRemoteError { white-space:pre-line; }
    `,
    `
      .dshRemoteHosts { --dsh-remote-status-ok: color-mix(in srgb, var(--dsw-alias-state-success-primary) 58%, var(--dsw-alias-label-primary)); }
      .dshRemoteHostToolbar {
        display:flex; flex-wrap:wrap; align-items:center; gap:8px 10px;
        padding:0 0 14px; overflow:visible; scrollbar-gutter:auto;
      }
      .dshRemoteHostToolbar>.dshRemoteHostTitle { font-size:13px; font-weight:600; line-height:22px; white-space:nowrap; }
      .dshRemoteHostToolbar .dshRemoteManageHosts {
        margin-inline-start:0; color:var(--dsw-alias-label-secondary); font-size:12px; font-weight:500; line-height:20px;
        padding-block:5px; white-space:nowrap;
      }
      .dshRemoteHostToolbar .dshRemoteManageHosts:hover { color:var(--dsw-alias-label-primary); }
      .dshRemoteHostToolbar .dshRemoteHostControlToggle {
        display:flex; align-items:center; gap:8px; min-height:30px; min-width:0;
        color:var(--dsw-alias-label-secondary); font-size:12px; line-height:20px;
      }
      .dshRemoteHostToolbar .dshRemoteHostControlToggle>span:first-child { white-space:nowrap; }
      .dshRemoteHostToolbar .dshRemoteConnectedMenu { margin-inline-start:auto; }
      .dshRemoteHostToolbar .dshRemoteConnectedMenu>button { color:var(--dsh-remote-status-ok); font-size:12px; }
      .dshRemoteHostToolbar .dshRemoteConnectedMenu>button:disabled { color:var(--dsw-alias-label-secondary); text-decoration:none; }
      .dshRemoteHostList {
        --host-row-height:52px; container:host-list / inline-size;
        display:flex; flex-direction:column; box-sizing:border-box; max-height:calc(5 * var(--host-row-height) + 2px); padding-block:0;
        border:1px solid var(--dsw-alias-border-l2); border-radius:14px; background:var(--dsw-alias-bg-layer-1);
        overflow-y:auto; overscroll-behavior:contain; scrollbar-gutter:auto;
      }
      .dshRemoteHostList[aria-busy=true]:empty { min-height:180px; }
      .dshRemoteHostList.isCollapsed { max-height:none; overflow-y:visible; }
      .dshRemoteHostList>p { margin:12px 4px; }
      .dshRemoteHostList:has(>p:only-child) { box-sizing:border-box; min-height:180px; padding:24px 16px; display:flex; align-items:center; justify-content:center; }
      .dshRemoteHostList:has(>p:only-child)>p { max-width:100%; margin:0; text-align:center; }
      .dshRemoteHostList>button {
        position:relative; width:100%; min-height:var(--host-row-height); flex:0 0 auto; box-sizing:border-box;
        display:flex; align-items:center; justify-content:space-between; gap:12px;
        padding:11px 16px; border:0; border-radius:0;
        background:transparent; text-align:left; cursor:pointer; overflow-wrap:anywhere;
      }
      .dshRemoteHostList>button:first-child { border-start-start-radius:13px; border-start-end-radius:13px; }
      .dshRemoteHostList>button:last-child { border-end-start-radius:13px; border-end-end-radius:13px; }
      .dshRemoteHostList>button+button::before {
        content:''; position:absolute; inset-inline:0; top:0; height:1px; background:var(--dsw-alias-border-l2);
      }
      .dshRemoteHostList>button:is(:hover,:focus-visible):enabled,
      .dshRemoteHostList>button[aria-current=true] { background-color:var(--dsw-alias-interactive-bg-hover); }
      .dshRemoteHostList>button:enabled:active { background-color:var(--dsw-alias-interactive-bg-active); }
      .dshRemoteHostList>button:focus-visible { outline-offset:-2px; }
      .dshRemoteHostList>button:disabled { cursor:default; }

      .dshRemoteHostList>button:disabled:not(.isOffline):not([aria-current]) { color:inherit; }
      .dshRemoteHostList>button>span { min-width:0; display:flex; flex-direction:column; gap:1px; }
      .dshRemoteHostList>button strong { font-size:14px; font-weight:500; line-height:22px; }
      .dshRemoteHostList>button small { color:var(--dsw-alias-label-secondary); font-size:12px; line-height:18px; }
      .dshRemoteHostList>button>.dshRemoteHostDetails {
        flex:1; display:grid; grid-template-columns:minmax(0,1fr) 8ch 20ch 15ch; align-items:center; gap:12px;
        container:host-details / inline-size;
      }
      .dshRemoteHostDetails>strong { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
      .dshRemoteHostMetadata { display:contents; font-variant-numeric:tabular-nums; }
      .dshRemoteHostMetadata>span { min-width:0; }
      .dshRemoteHostPluginVersion { display:flex; align-items:center; gap:5px; }
      .dshRemoteHostUpdate { flex:none; font-weight:600; }
      @container host-list (max-width:680px) {
        .dshRemoteHostList>button>.dshRemoteHostDetails { display:flex; align-items:stretch; gap:2px; }
        .dshRemoteHostMetadata { display:grid; grid-template-columns:8ch minmax(0,21ch) minmax(0,1fr); gap:2px 12px; }
      }
      @container host-details (max-width:360px) {
        .dshRemoteHostMetadata { grid-template-columns:minmax(0,1fr); }
        .dshRemoteHostMetadata>span:empty { display:none; }
      }
      .dshRemoteHostList>button>small {
        flex:0 0 auto; min-width:52px; max-width:45%; display:inline-flex; align-items:center; justify-content:flex-end;
        gap:6px; text-align:end; white-space:nowrap;
      }
      .dshRemoteHostList>button>small::before {
        content:''; flex:none; width:6px; height:6px; border-radius:50%; background:currentColor;
      }
      .dshRemoteHostList>button:not(.isOffline)>small { color:var(--dsh-remote-status-ok); }
      .dshRemoteHostList>button>small::after {
        content:''; flex:none; width:6px; height:6px; margin-inline:4px 2px;
        border:solid var(--dsw-alias-label-tertiary); border-width:1.5px 1.5px 0 0;
        transform:rotate(45deg); visibility:hidden;
      }
      .dshRemoteHostList>button:enabled>small::after { visibility:visible; }
      .dshRemoteHostList>button:enabled:is(:hover,:focus-visible)>small::after {
        border-color:var(--dsw-alias-label-primary); transform:translateX(2px) rotate(45deg);
      }

      .dshRemoteConnectedPanel {
        position:fixed; inset:auto; z-index:2147483000; box-sizing:border-box;
        width:min(340px,calc(100vw - 16px)); max-height:280px; overflow:auto; overscroll-behavior:contain;
        border:1px solid var(--dsw-alias-border-l2); border-radius:12px; background:var(--dsw-alias-bg-layer-1);
        box-shadow:0 10px 28px rgba(0,0,0,.28); padding:12px 14px 4px;
      }
      .dshRemoteClientRow .dshRemoteClientOnline { color:var(--dsh-remote-status-ok); }
      .dshRemoteClientOnline::before { background:var(--dsw-alias-state-success-primary); }

      .dshRemoteLoginTabs:has(>button:only-child) { justify-content:center; border-bottom-color:transparent; }
      .dshRemoteLoginTabs>button:only-child { flex:none; padding-inline:10px; justify-content:center; text-align:center; }
      .dshRemoteLoginTabs>button:only-child.isActive { background-image:none; }
      .dshRemoteLoginContent>p.dshRemoteLoginNote { justify-content:center; text-align:center; }
      .dshRemoteLoginContent>p.dshRemoteLoginFailure { flex-direction:column; gap:10px; }
      .dshRemoteLoginContent:has(.dshRemoteClientLogin)>p.dshRemoteLoginNote { justify-content:center; text-align:center; }
      .dshRemoteEnable.isSinglePassword>.dshRemoteLoginContent,
      .dshRemoteInlineSignIn.isSinglePassword>.dshRemoteLoginContent { height:auto; min-height:0; padding-block:10px 6px; }
      .dshRemoteClientLogin>input[autocomplete=one-time-code]+button {
        background:var(--dsw-alias-label-primary); border:0; color:var(--dsw-alias-bg-layer-1);
      }
      .dshRemoteClientLogin>input[autocomplete=one-time-code]+button:hover:enabled {
        background:var(--dsw-alias-label-primary); opacity:.88;
      }
      .dshRemoteSecondFactorHeader { display:flex; flex-direction:column; align-items:center; gap:4px; text-align:center; }
      .dshRemoteSecondFactorTitle { font-size:15px; font-weight:600; line-height:22px; color:var(--dsw-alias-label-primary); }
      .dshRemoteSecondFactorHint { margin:0; max-width:44ch; color:var(--dsw-alias-label-secondary); font-size:13px; line-height:1.5; }
      .dshRemoteClientLogin>button.dshRemoteSecondaryAction {
        align-self:center; min-height:32px; padding:4px 8px; border:0; border-radius:6px; background:transparent;
        color:var(--dsw-alias-label-secondary); font-size:13px; font-weight:400; line-height:1.5;
      }
      .dshRemoteLoginContent .dshRemoteClientLogin>button.dshRemoteSecondaryAction:hover:enabled {
        background:transparent; color:var(--dsw-alias-label-primary); opacity:1; text-decoration:underline; text-underline-offset:3px;
      }
      .dshRemoteQrReload { display:flex; flex-direction:column; align-items:center; gap:12px; width:100%; }
      .dshRemoteQrReload>p { margin:0; color:var(--dsw-alias-state-error-primary); font-size:13px; line-height:1.5; text-align:center; }

      .dshRemotePairing:has(.dshRemotePairingIdentity) .dshRemotePairingActions,
      .dshRemotePairingCodeActions {
        display:grid; grid-auto-flow:column; grid-auto-columns:minmax(0,1fr); gap:10px;
        width:100%; margin:0; justify-content:stretch; align-items:stretch;
      }
      .dshRemotePairing:has(.dshRemotePairingIdentity) .dshRemotePairingActions>button,
      .dshRemotePairingCodeActions>button { width:100%; min-width:0; flex:none; }
    `,
    typeof DSH_REMOTE_SWITCH_STYLE === 'string' ? `@scope (.dshRemoteHostControlToggle) { ${DSH_REMOTE_SWITCH_STYLE} }` : '',
    '.dshRemoteLocalLink{align-self:flex-start;border:0;background:transparent;color:var(--dsw-alias-label-secondary);padding:4px 0;cursor:pointer}.dshRemoteLocalLink:hover{color:var(--dsw-alias-label-primary)}',
    '.dshRemoteBackdrop{position:fixed;inset:0;z-index:1000;background:var(--dsw-alias-bg-mask-3);display:grid;grid-template-columns:minmax(0,1fr);place-items:center;padding:20px;-webkit-app-region:no-drag}',
    `@keyframes dshRemotePageIn { from { opacity:0;transform:translateY(6px) } to { opacity:1;transform:none } }
    @media(prefers-reduced-motion:reduce) { .dshRemotePage { animation:none } }
    .dshRemoteStarSlot { flex:auto; min-width:0; max-width:100%; container-type:inline-size; display:flex; align-items:center; min-height:34px }
    .dshRemoteStarLink { flex:0 1 auto; min-width:0; max-width:100%; display:flex; align-items:center; min-height:34px }
    .dshRemoteStarLink span { overflow:hidden; text-overflow:ellipsis; white-space:nowrap }
    .dshRemoteStarLink svg { display:none; flex:0 0 auto }
    .dshRemotePageTitleRow>strong:has(+.dshRemoteStarSlot) { flex-shrink:0; max-width:calc(100% - 44px); white-space:normal; overflow-wrap:anywhere; text-wrap:balance }
    @container (max-width:240px) {
      .dshRemoteStarLink { margin-inline-start:auto }
      .dshRemoteStarLink span { display:none }
      .dshRemoteStarLink svg { display:block; margin-inline:8px }
    }
    @media(max-width:620px) {
      .dshRemoteBackdrop { padding:12px }
      .dshRemotePage { max-height:calc(100vh - 24px) }
      .dshRemotePageHeader { column-gap:8px; padding:14px 16px; min-height:0 }
      .dshRemotePageHeader strong { font-size:16px }
      .dshRemotePageActions span { display:none }
      .dshRemoteSectionHeading { align-items:flex-start; flex-direction:column; gap:8px }
      .dshRemoteWorkspaceHeading { align-items:center; flex-direction:row }
      .dshRemoteSectionActions { width:100%; justify-content:space-between }
      .dshRemotePageBody { padding:16px }
      .dshRemoteAccountProfile { flex-basis:100% }
      .dshRemotePage .dshRemoteAccountActions { justify-content:flex-start }
      .dshRemotePathBar input,.dshRemoteOpenBar>button { min-height:48px }
    }`,
    '.dshRemoteDialog{width:min(460px,100%);max-height:80vh;overflow:auto;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);border:1px solid var(--dsw-alias-border-l2);border-radius:14px;padding:18px;display:grid;gap:12px;box-shadow:var(--dsw-shadow-lv2)}',
    '.dshRemoteDialog button,.dshRemoteDialog input{font:inherit;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;padding:9px 10px;background:transparent;color:inherit}',
    '.dshRemoteDialog button:not(:disabled){cursor:pointer}.dshRemoteDialog button:disabled{opacity:.5}',
    '.dshRemoteHeader{display:flex;align-items:center;justify-content:space-between}.dshRemoteHeader button{border:0;font-size:22px;padding:0 6px}',
    '.dshRemoteDevices{display:grid;gap:8px}.dshRemoteDevices p{margin:4px 0;color:var(--dsw-alias-label-secondary)}',
    `.dshRemoteError{margin:0;color:var(--dsw-alias-state-error-primary)}
    .dshRemotePageBody p.dshRemoteError { color:var(--dsw-alias-state-error-primary); font-size:13px; line-height:20px; overflow-wrap:anywhere; }`,
    '.dshRemoteHostAccount{display:grid;gap:8px;border-top:1px solid var(--dsw-alias-border-l3);padding-top:12px}.dshRemoteHostAccount p{margin:0;color:var(--dsw-alias-label-secondary);font-size:13px}',
    '.dshRemoteLogin{display:grid;grid-template-columns:1fr 1fr;gap:8px}.dshRemoteLogin button{grid-column:1/-1}',
    // The plugin manager already supplies DSH's detail page chrome and
    // spacing for `view: page`. Keep the legacy card only for older hosts;
    // current DSH must not get a second, old-style card inside that page.
    '.dshRemotePluginCard{list-style:none;border:.5px solid var(--dsw-alias-border-l4);background:var(--dsw-alias-bg-layer-3);border-radius:var(--dsw-radius-xl,16px);transition:border-color .16s,background .16s}',
    '.dshRemoteDetailSettingsAction{appearance:none;display:inline-flex;align-items:center;gap:6px;font:inherit;font-size:13px;line-height:1.4;color:inherit;cursor:pointer;background:transparent;border:.5px solid var(--dsw-alias-border-l4);border-radius:8px;padding:5px 10px;transition:border-color .16s,background .16s}.dshRemoteDetailSettingsAction:hover{border-color:var(--dsw-alias-label-dimmed);background:var(--dsw-alias-bg-layer-2)}.dshRemoteDetailSettingsAction:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}',
    '.dshRemotePluginModern{box-sizing:border-box;width:100%;max-width:none;box-shadow:none;border:0;background:transparent;border-radius:0}.dshRemotePluginModern>.dshRemotePluginCardHeader{display:none}.dshRemotePluginModern>.dshRemotePluginCardBody{border-top:0;margin:0;padding:0}',
    '.dshRemotePluginCard:hover{border-color:var(--dsw-alias-label-dimmed)}.dshRemotePluginCard.isOpen{background:var(--dsw-alias-bg-layer-2);border-color:var(--dsw-alias-label-dimmed)}',
    '.dshRemotePluginCard.dshRemotePluginModern:hover,.dshRemotePluginCard.dshRemotePluginModern.isOpen{border-color:transparent;background:transparent}',
    '.dshRemotePluginCardHeader{display:flex;align-items:center}.dshRemotePluginCardToggle{appearance:none;width:100%;min-width:0;font:inherit;color:inherit;text-align:left;cursor:pointer;background:transparent;border:0;border-radius:12px;display:flex;align-items:center;gap:12px;padding:14px 16px}.dshRemotePluginCardToggle:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:-2px}',
    '.dshRemotePluginCardHeading{display:flex;flex-direction:column;gap:4px;min-width:0;flex:1}.dshRemotePluginCardHeading>strong{color:var(--dsw-alias-label-primary);font-size:15px;font-weight:600;line-height:1.4}.dshRemotePluginCardHeading>span{color:var(--dsw-alias-label-tertiary);font-size:13px;line-height:1.5}.dshRemotePluginCardStatus{white-space:nowrap;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary);border-radius:999px;padding:1px 8px;font-size:11px;font-weight:500;line-height:17px}.dshRemotePluginCardStatus.isOnline{color:var(--dsw-alias-state-success-primary)}.dshRemotePluginCardStatus.isReconnecting{color:var(--dsw-alias-state-warn-label)}.dshRemotePluginCardStatus.isOffline{color:var(--dsw-alias-state-error-primary)}.dshRemotePluginCardChevron{color:var(--dsw-alias-label-tertiary);font-size:18px;line-height:14px;transition:transform .16s}.dshRemotePluginCard.isOpen .dshRemotePluginCardChevron{transform:rotate(180deg)}',
    '.dshRemotePluginCardBody{border-top:1px solid var(--dsw-alias-border-l2);margin:0 16px;padding-bottom:8px}.dshRemoteSettings{display:flex;flex-direction:column;max-width:none}.dshRemoteSettingsTop{display:flex;align-items:flex-start;justify-content:space-between;gap:16px;padding:2px 0 14px}.dshRemoteSettingsState{margin:0;color:var(--dsw-alias-label-tertiary);font-size:13px;line-height:1.5}',
    '.dshRemotePluginModern .dshRemoteField input{border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md,8px);height:40px}.dshRemotePluginModern .dshRemoteSettingsFooter button{border-radius:var(--dsw-radius-md,8px);min-height:32px}',
    '.dshRemoteSettingsSignIn{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px;padding:14px 0 12px;border-top:1px solid var(--dsw-alias-border-l2)}.dshRemoteSettingsSignIn p{max-width:70ch;margin:0;font-size:13px;line-height:1.5}.dshRemoteSettingsSignIn button{flex-shrink:0}',
    '.dshRemoteHostIdentity{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px 20px;padding:14px 0;border-top:1px solid var(--dsw-alias-border-l2);border-bottom:1px solid var(--dsw-alias-border-l2)}.dshRemoteSettings>.dshRemoteHostIdentity:first-child{border-top:0;padding-top:2px}.dshRemoteHostIdentity>div{min-width:0;display:flex;flex-direction:column;gap:4px}.dshRemoteHostIdentity span{color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:1.4}.dshRemoteHostIdentity strong,.dshRemoteHostIdentity code{min-width:0;overflow-wrap:anywhere;color:var(--dsw-alias-label-primary);font-size:13px;font-weight:500;line-height:1.45}.dshRemoteHostIdentity code{font-family:var(--dsw-font-mono,ui-monospace,SFMono-Regular,Menlo,monospace);font-size:12.5px;font-weight:400;color:var(--dsw-alias-label-secondary)}',
    '.dshRemoteField{display:flex;flex-direction:column;gap:6px;padding:12px 0}.dshRemoteField+.dshRemoteField{border-top:1px solid var(--dsw-alias-border-l2)}.dshRemoteField label{color:var(--dsw-alias-label-primary);font-size:13px;font-weight:500;line-height:1.5}.dshRemoteField input{border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-3);height:34px;font:inherit;color:var(--dsw-alias-label-primary);border-radius:8px;padding:0 12px;font-size:13px;line-height:1.5}.dshRemoteField input:focus-visible{border-color:var(--dsw-alias-brand-primary);outline:none}.dshRemoteField input:disabled{color:var(--dsw-alias-label-tertiary);cursor:default}.dshRemoteFieldValue{min-width:0;color:var(--dsw-alias-label-secondary);font-size:13px;line-height:1.5;overflow-wrap:anywhere}.dshRemoteField p{color:var(--dsw-alias-label-tertiary);margin:0;font-size:12px;line-height:1.5}',
    `
    .dshRemoteAuthorizationSetting:has(> .dshRemoteEntryStyleChoices) {
      flex-wrap: wrap;
      row-gap: 8px;
    }
    .dshRemoteAuthorizationSetting:has(> .dshRemoteEntryStyleChoices) > div:first-child { flex-basis: 120px; }
    .dshRemoteDevelopmentSettings { container-type: inline-size; }
    .dshRemoteSwitchCard {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      margin-top: 10px;
    }
    @container (max-width: 520px) {
      .dshRemoteSwitchCard { grid-template-columns: minmax(0, 1fr); }
    }
    .dshRemoteSwitchCard > .dshRemoteAuthorizationSetting {
      padding: 12px;
      gap: 16px;
      border-top: 0;
      overflow-wrap: anywhere;
    }
    .dshRemoteSwitchCard > .dshRemoteAuthorizationSetting > div:first-child { align-self: flex-start; }
    `,
    '.dshRemoteAuthorizationSetting{border-top:1px solid var(--dsw-alias-border-l2);display:flex;align-items:center;justify-content:space-between;gap:24px;padding:14px 0}.dshRemoteAuthorizationSetting>div:first-child{min-width:0;flex:1}.dshRemoteAuthorizationSetting strong{font-size:13px;font-weight:500;line-height:1.45;color:var(--dsw-alias-label-primary)}.dshRemoteAuthorizationSetting p{margin:4px 0 0;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:1.45}.dshRemoteAuthorizationSetting>input,.dshRemoteDebugLogControls>input,.dshRemoteSwitch{appearance:none;box-sizing:border-box;position:relative;width:38px;height:22px;flex:0 0 auto;margin:0;border:1px solid var(--dsw-alias-label-secondary);border-radius:999px;background:var(--dsw-alias-bg-layer-3);cursor:pointer;box-shadow:inset 0 0 0 1px var(--dsw-alias-border-l2);transition:background .16s ease-out,border-color .16s ease-out,box-shadow .16s ease-out}.dshRemoteAuthorizationSetting>input::after,.dshRemoteDebugLogControls>input::after,.dshRemoteSwitch::after{content:"";position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:50%;background:var(--dsw-alias-label-secondary);transition:transform .16s ease-out,background .16s ease-out}.dshRemoteAuthorizationSetting>input:checked,.dshRemoteDebugLogControls>input:checked,.dshRemoteSwitch:checked{border-color:var(--dsw-alias-state-success-primary);background:var(--dsw-alias-state-success-primary);box-shadow:none}.dshRemoteAuthorizationSetting>input:checked::after,.dshRemoteDebugLogControls>input:checked::after,.dshRemoteSwitch:checked::after{transform:translateX(16px);background:var(--dsw-alias-bg-layer-1)}.dshRemoteAuthorizationSetting>input:focus-visible,.dshRemoteDebugLogControls>input:focus-visible,.dshRemoteSwitch:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}.dshRemoteAuthorizationSetting>input:disabled,.dshRemoteDebugLogControls>input:disabled,.dshRemoteSwitch:disabled{opacity:.45;cursor:default}@media(prefers-reduced-motion:reduce){.dshRemoteAuthorizationSetting>input,.dshRemoteAuthorizationSetting>input::after,.dshRemoteDebugLogControls>input,.dshRemoteDebugLogControls>input::after,.dshRemoteSwitch,.dshRemoteSwitch::after{transition:none}}',
    '.dshRemoteAssociation{min-width:0;flex:1;display:grid;grid-template-columns:repeat(2,minmax(0,1fr));align-items:baseline;column-gap:20px;row-gap:4px}.dshRemoteAssociation>span{grid-column:1;grid-row:1;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:1.45}.dshRemoteAssociation strong{grid-column:1;grid-row:2;min-width:0;color:var(--dsw-alias-label-primary);font-size:14px;font-weight:600;line-height:1.45;overflow-wrap:anywhere}.dshRemoteAssociation p{grid-column:2;grid-row:2;color:var(--dsw-alias-label-tertiary);margin:0;font-size:12px;line-height:1.45;overflow-wrap:anywhere}',
    '.dshRemoteConnection{border-top:1px solid var(--dsw-alias-border-l2);display:flex;align-items:center;justify-content:space-between;gap:16px;padding:14px 0}.dshRemoteConnectionSummary{min-width:0;display:flex;flex-direction:column;gap:4px}.dshRemoteConnectionSummary>span{color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:1.45}.dshRemoteConnectionSummary strong{display:flex;align-items:center;gap:7px;color:var(--dsw-alias-label-primary);font-size:13.5px;font-weight:500;line-height:1.45}.dshRemoteConnectionSummary p,.dshRemoteConnectionIssue{color:var(--dsw-alias-label-tertiary);margin:0;font-size:12px;line-height:1.45}.dshRemoteConnectionDot{width:8px;height:8px;flex:0 0 auto;border-radius:999px;background:var(--dsw-alias-label-tertiary)}.dshRemoteConnectionDot.isOnline{background:var(--dsw-alias-state-success-primary)}.dshRemoteConnectionDot.isReconnecting{background:var(--dsw-alias-state-warn-primary)}.dshRemoteConnectionDot.isOffline{background:var(--dsw-alias-state-error-primary)}.dshRemoteConnectionIssue{color:var(--dsw-alias-state-error-primary);padding:0 0 12px}.dshRemoteReconnect,.dshRemoteAuthorizationSetting>.dshRemoteDiscard{appearance:none;box-sizing:border-box;flex:0 0 auto;display:inline-flex;align-items:center;justify-content:center;font:inherit;cursor:pointer;border:1px solid var(--dsw-alias-border-l2);border-radius:7px;background:transparent;color:var(--dsw-alias-label-secondary);min-height:30px;padding:0 12px;font-size:12px;font-weight:500;line-height:1;white-space:nowrap;transition:color .15s,border-color .15s,background .15s}.dshRemoteReconnect:hover:not(:disabled),.dshRemoteAuthorizationSetting>.dshRemoteDiscard:hover:not(:disabled){color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-label-dimmed);background:var(--dsw-alias-interactive-bg-hover)}.dshRemoteReconnect:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}.dshRemoteReconnect:disabled{opacity:.4;cursor:default}',
    '.dshRemoteSettingsFooter{border-top:1px solid var(--dsw-alias-border-l2);display:flex;justify-content:flex-end;align-items:center;gap:12px;padding:14px 0 4px}.dshRemoteSettingsFooter .dshRemoteError,.dshRemoteNotice{min-width:0;flex:1;margin:0;font-size:12px;line-height:1.5}.dshRemoteNotice{color:var(--dsw-alias-label-tertiary)}.dshRemoteDiscard,.dshRemoteSave{appearance:none;box-sizing:border-box;font:inherit;cursor:pointer;border:1px solid transparent;border-radius:7px;padding:5px 14px;font-size:12.5px;font-weight:500;line-height:1.5;transition:color .15s,border-color .15s,background .15s}.dshRemoteDiscard{border-color:var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary);background:transparent}.dshRemoteDiscard:hover:not(:disabled){color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-label-dimmed);background:var(--dsw-alias-interactive-bg-hover)}.dshRemoteSave{background:var(--dsw-alias-label-primary);color:var(--dsw-alias-bg-layer-3)}.dshRemoteDiscard:disabled,.dshRemoteSave:disabled{opacity:.4;cursor:default}.dshRemoteDiscard:focus-visible,.dshRemoteSave:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}',
    '.dshRemoteDebugLogGroup{border-top:1px solid var(--dsw-alias-border-l2);padding:14px 0}.dshRemoteDevelopmentSettings>.dshRemoteDebugLogGroup:first-child{border-top:0}.dshRemoteError+.dshRemoteDevelopmentSettings>.dshRemoteDebugLogGroup:first-child{border-top:1px solid var(--dsw-alias-border-l2)}.dshRemoteDebugLogHeader{display:flex;align-items:center;justify-content:space-between;gap:24px}.dshRemoteDebugLogTrigger{appearance:none;border:0;border-radius:6px;background:transparent;padding:0;margin:0;text-align:left;color:inherit;font:inherit;cursor:pointer;min-width:0;flex:1;white-space:normal}.dshRemoteDebugLogTrigger:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:4px;border-radius:6px}.dshRemoteDebugLogTitleRow{display:flex;align-items:center;gap:10px;flex-wrap:wrap}.dshRemoteDebugLogTitleRow strong{font-size:13px;font-weight:500;line-height:1.45;color:var(--dsw-alias-label-primary)}.dshRemoteDebugLogTrigger p{margin:4px 0 0;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:1.45;white-space:normal}.dshRemoteDebugLogLevelBadge{display:inline-flex;align-items:center;gap:5px;font-size:11.5px;font-weight:500;line-height:1.45;color:var(--dsw-alias-label-tertiary)}.dshRemoteDebugLogLevelBadge::before{content:"";width:5px;height:5px;border-radius:50%;background:var(--dsw-alias-label-dimmed);flex:0 0 auto}.dshRemoteDebugLogLevelBadge.isDebug{color:var(--dsw-alias-label-secondary)}.dshRemoteDebugLogLevelBadge.isDebug::before{background:var(--dsw-alias-state-success-primary)}.dshRemoteDebugLogControls{display:flex;align-items:center;gap:10px;flex:0 0 auto}',
    '.dshRemoteLogToggleBtn,.dshRemoteLogActionBtn,.dshRemoteLogFilterBtn{appearance:none;box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;gap:4px;font:inherit;cursor:pointer;border:1px solid var(--dsw-alias-border-l2);border-radius:7px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);min-height:28px;padding:0 10px;font-size:12px;font-weight:500;line-height:1;white-space:nowrap;transition:color .14s,border-color .14s,background .14s}.dshRemoteLogToggleBtn{border-color:transparent;background:transparent;padding:0 8px}.dshRemoteLogToggleChevron{flex:0 0 auto;transition:transform .18s ease-out}.dshRemoteLogToggleBtn[aria-expanded="true"] .dshRemoteLogToggleChevron{transform:rotate(180deg)}.dshRemoteLogToggleBtn:hover:not(:disabled){color:var(--dsw-alias-label-primary);border-color:transparent;background:var(--dsw-alias-interactive-bg-hover)}.dshRemoteLogActionBtn:hover:not(:disabled),.dshRemoteLogFilterBtn:hover:not(:disabled){color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-label-dimmed);background:var(--dsw-alias-interactive-bg-hover)}.dshRemoteLogToggleBtn:disabled,.dshRemoteLogActionBtn:disabled,.dshRemoteLogFilterBtn:disabled{opacity:.45;cursor:default}.dshRemoteLogFilterBtn.isActive{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-3);border-color:var(--dsw-alias-label-secondary);font-weight:500}.dshRemoteLogDrawer{margin-top:12px;padding:12px;border:1px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-layer-1));display:flex;flex-direction:column;gap:8px}.dshRemoteLogToolbar{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}.dshRemoteLogFilterGroup,.dshRemoteLogActions{display:flex;align-items:center;gap:6px;flex-wrap:wrap}.dshRemoteLogMeta{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;font-size:11px;color:var(--dsw-alias-label-tertiary);line-height:1.4}.dshRemoteLogMeta code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}.dshRemoteLogFallback{color:var(--dsw-alias-state-warn-primary)}.dshRemoteLogViewport{box-sizing:border-box;width:100%;max-height:260px;min-height:120px;overflow:auto;padding:10px 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-3);font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11.5px;line-height:1.55;margin:0;white-space:pre-wrap;overflow-wrap:break-word;word-break:normal}.dshRemoteLogLine{display:block;color:var(--dsw-alias-label-primary);margin-bottom:3px}.dshRemoteLogLine:last-child{margin-bottom:0}.dshRemoteLogLine.isDebug{color:var(--dsw-alias-label-tertiary)}.dshRemoteLogLine.isWarn{color:var(--dsw-alias-state-warn-primary)}.dshRemoteLogLine.isError{color:var(--dsw-alias-state-error-primary)}.dshRemoteLogEmpty{color:var(--dsw-alias-label-tertiary);font-size:12px;margin:0;padding:16px 0;text-align:center}',
    '@media(max-width:620px){.dshRemotePluginCardStatus{display:none}.dshRemoteSettingsTop{gap:10px}.dshRemoteAssociation{grid-template-columns:1fr}.dshRemoteAssociation p{grid-column:1;grid-row:3}.dshRemoteHostIdentity{grid-template-columns:1fr}.dshRemoteConnection{align-items:flex-start}.dshRemoteReconnect{min-height:36px}.dshRemoteAcpList{padding-left:8px}.dshRemoteAcpRowMain{column-gap:10px}.dshRemoteAcpAddInputs{grid-template-columns:1fr}.dshRemoteAcpAddInputs button{min-height:36px}}',
    '.dshRemoteTaskNotice{position:fixed;right:16px;bottom:16px;z-index:2147483001;pointer-events:auto;-webkit-app-region:no-drag;box-sizing:border-box;overflow-wrap:anywhere;display:grid;gap:8px;width:min(328px,calc(100vw - 32px));padding:14px 16px;border:1px solid var(--dsw-alias-border-l2,#dedede);border-radius:12px;background:var(--dsw-alias-bg-layer-3,Canvas);color:var(--dsw-alias-label-primary,CanvasText);box-shadow:0 8px 24px rgba(0,0,0,.18)}.dshRemoteTaskNotice strong{font-size:13px;font-weight:600;line-height:1.4}.dshRemoteTaskNotice p{margin:0;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:1.45}.dshRemoteTaskNotice div{display:flex;justify-content:flex-end;gap:8px}.dshRemoteTaskNotice button:hover{background:var(--dsw-alias-interactive-bg-hover)}.dshRemoteTaskNotice button{appearance:none;border:1px solid var(--dsw-alias-border-l2);border-radius:7px;background:transparent;color:var(--dsw-alias-label-primary);padding:4px 10px;font:inherit;font-size:12px;cursor:pointer}',
    '.dshRemoteFederation{display:flex;align-items:center;justify-content:space-between;gap:16px;margin:0 0 14px;padding:12px 14px;border:1px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-bg-layer-2)}.dshRemoteFederationText{min-width:0;display:flex;flex-direction:column;gap:3px}.dshRemoteFederationText>strong{font-size:13px;font-weight:500}.dshRemoteFederationText>p{margin:0;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:1.45}.dshRemoteFederationText>small{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-tertiary);font-size:11px}.dshRemoteFederation>button{flex:0 0 auto;min-height:32px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:transparent;color:var(--dsw-alias-label-primary);padding:6px 10px;font:inherit;font-size:12px;cursor:pointer}.dshRemoteFederation>button:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}.dshRemoteFederation>button:disabled{opacity:.5;cursor:default}',
    // Native remote Workspace folders stay in the Workspace model so the
    // composer can select them, but the sidebar presents only the flat
    // remote-Session section below.
    'html[data-dsh-remote-federated-section] [data-sidebar-list-area] [data-row-key^="workspace:remote~"],html[data-dsh-remote-federated-section] [data-sidebar-list-area] [data-row-key^="session:remote~"]{display:none!important}',
    '.dshRemoteFederatedSessions{margin:0 0 8px;padding:2px 8px 10px;border-bottom:1px solid var(--dsw-alias-border-l1,var(--dsw-alias-border-l2));flex:none}',
    '.dshRemoteFederatedSessionsHeader{display:flex;align-items:center;justify-content:space-between;gap:8px;min-height:30px;padding:0 8px;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px;font-weight:500}',
    '.dshRemoteFederatedSessionsCount{color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary));font-weight:400;font-variant-numeric:tabular-nums}',
    '.dshRemoteFederatedSessionsEmpty{margin:2px 8px 4px;color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary));font-size:12px;line-height:1.5}',
    '.dshRemoteFederatedSessionsError{margin:2px 8px 6px;color:var(--dsw-alias-label-danger,var(--dsw-alias-label-secondary));font-size:12px;line-height:1.5}',
    '.dshRemoteFederatedSessionList{display:flex;flex-direction:column;gap:2px;max-height:min(42vh,360px);overflow-y:auto;overscroll-behavior:contain;scrollbar-width:thin}',
    '.dshRemoteFederatedProject{display:flex;flex-direction:column;gap:1px}',
    '.dshRemoteFederatedProjectHeader{box-sizing:border-box;display:flex;align-items:center;gap:5px;width:100%;height:30px;min-height:30px;padding:0 6px;border:0;border-radius:7px;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:20px;text-align:left;cursor:pointer}',
    '.dshRemoteFederatedProjectHeader:hover,.dshRemoteFederatedProjectHeader:focus-visible{background:var(--dsw-alias-interactive-bg-hover);outline:none}',
    '.dshRemoteFederatedProjectHeader:focus-visible{box-shadow:inset 0 0 0 1px var(--dsw-alias-brand-primary)}',
    '.dshRemoteFederatedProjectChevron{display:inline-flex;align-items:center;justify-content:center;flex:0 0 10px;width:10px;color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary))}',
    '.dshRemoteFederatedProjectFolder{display:inline-flex;align-items:center;justify-content:center;flex:0 0 16px;width:16px;color:var(--dsw-alias-label-secondary)}',
    '.dshRemoteFederatedProjectTitle{min-width:0;flex:1 1 auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500}',
    '.dshRemoteFederatedProjectCount{flex:0 0 auto;color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary));font-size:11px;font-variant-numeric:tabular-nums}',
    '.dshRemoteFederatedProjectSessions{display:flex;flex-direction:column;gap:1px;padding-left:16px}',
    '.dshRemoteFederatedSessionRow{box-sizing:border-box;display:flex;align-items:center;gap:8px;width:100%;height:34px;min-height:34px;padding:0 8px;border:0;border-radius:8px;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:14px;line-height:22px;text-align:left;cursor:pointer}',
    '.dshRemoteFederatedSessionRow:hover,.dshRemoteFederatedSessionRow:focus-visible{background:var(--dsw-alias-interactive-bg-hover);outline:none}',
    '.dshRemoteFederatedSessionRow:focus-visible{box-shadow:inset 0 0 0 1px var(--dsw-alias-brand-primary)}',
    '.dshRemoteFederatedSessionTitle{min-width:0;flex:1 1 auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.dshRemoteFederatedSessionDevice{display:inline-flex;align-items:center;justify-content:center;flex:0 0 auto;color:var(--dsw-alias-brand-primary,#4d6bfe)}',
    '.dshRemoteFederatedSessionDevice svg{display:block}',
    '.dshRemoteFederatedRowActions{display:none;align-items:center;gap:1px;flex:0 0 auto}',
    '.dshRemoteFederatedSessionRow:hover .dshRemoteFederatedRowActions,.dshRemoteFederatedSessionRow:focus-within .dshRemoteFederatedRowActions{display:inline-flex}',
    '.dshRemoteFederatedSessionRow:hover>.dshRemoteFederatedSessionDevice,.dshRemoteFederatedSessionRow:focus-within>.dshRemoteFederatedSessionDevice{display:none}',
    '.dshRemoteFederatedRowAction{display:inline-grid;place-items:center;width:24px;height:24px;padding:0;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary));cursor:pointer}',
    '.dshRemoteFederatedRowAction:hover,.dshRemoteFederatedRowAction:focus-visible{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary);outline:none}',
    '.dshRemoteFederatedRowAction:focus-visible{box-shadow:inset 0 0 0 1px var(--dsw-alias-brand-primary)}',
    '.dshRemoteFederatedRowAction.isPinned{color:var(--dsw-alias-brand-primary)}',
    '.dshRemoteFederatedRowAction:disabled{opacity:.45;cursor:default}',
    '@media(hover:none){.dshRemoteFederatedSessionRow .dshRemoteFederatedRowActions{display:inline-flex}.dshRemoteFederatedSessionRow>.dshRemoteFederatedSessionDevice{display:none}}',
    '.dshRemoteFederatedSessionHoverCard{width:300px;max-width:calc(100vw - 16px);box-sizing:border-box;z-index:1000;padding:14px 16px 13px;border:1px solid rgba(255,255,255,.08);border-radius:16px;background:#202020;color:#f5f5f5;box-shadow:0 12px 32px rgba(0,0,0,.24);pointer-events:none;font-size:13px;line-height:1.45}',
    '.dshRemoteFederatedSessionHoverTitle{display:block;font-size:15px;font-weight:600;color:#f5f5f5;overflow-wrap:anywhere}',
    '.dshRemoteFederatedSessionHoverPath{margin-top:5px;color:#bcbcbc;font-size:12px;line-height:18px;overflow-wrap:anywhere}',
    '.dshRemoteFederatedSessionHoverMeta{display:flex;align-items:center;gap:9px;margin-top:9px;color:#a6a6a6;font-size:12px;line-height:18px}',
    '.dshRemoteFederatedSessionHoverStatus{display:inline-flex;align-items:center;gap:6px;color:#b6b6b6}',
    '.dshRemoteFederatedSessionHoverDot{display:inline-block;width:6px;height:6px;border-radius:50%;background:#b8b8b8}',
    '.dshRemoteFederatedSessionHoverDot.isRunning{background:#58c879}',
    '.dshRemoteFederatedSessionSource{display:flex;align-items:center;gap:7px;min-height:24px;color:#b8b8b8;font-size:12px;line-height:19px}',
    '.dshRemoteFederatedSessionSource>svg{flex:0 0 15px;color:#a8a8a8}',
    '.dshRemoteFederatedSessionSource .dshRemoteFederatedSessionDevice{color:#9f9f9f}',
    '.dshRemoteDirectoryList>button[data-federation-backend]{position:relative;padding-left:32px}',
    '.dshRemoteDirectoryList>button[data-federation-backend]::before{content:"";position:absolute;left:7px;top:50%;box-sizing:border-box;width:16px;height:16px;margin-top:-8px;border:1.5px solid var(--dsw-alias-border-l2);border-radius:4px;background:var(--dsw-alias-bg-layer-1,#fff);pointer-events:none}',
    '.dshRemoteDirectoryList>button[data-federation-backend][data-federation-checked="true"]::before{border-color:var(--dsw-alias-brand-primary,#4d6bfe);background:var(--dsw-alias-brand-primary,#4d6bfe)}',
    '.dshRemoteDirectoryList>button[data-federation-backend]::after{content:"";display:none;position:absolute;left:11px;top:50%;width:4px;height:8px;margin-top:-5px;border:solid #fff;border-width:0 1.8px 1.8px 0;transform:rotate(45deg);pointer-events:none}',
    '.dshRemoteDirectoryList>button[data-federation-backend][data-federation-checked="true"]::after{display:block}',
    '.dshRemoteFederatedSessionSource>.dshRemoteFederatedSessionDevice{width:15px;height:15px}',
  ].join('')
  document.head.append(style)
  return () => style.remove()
}

export function installTerminalAvailabilityNotice(
  feed: StatusFeed<RemoteStatus>,
  t: Translate,
): () => void {
  let latest: RemoteStatus | undefined
  let notice: HTMLElement | undefined
  const update = (): void => {
    const terminal = document.querySelector<HTMLElement>('[data-sidebar-terminal]')
    const unavailable = latest?.mode === 'remote' && latest.remoteFeatures?.terminal !== true
    if (!terminal || !unavailable) {
      notice?.remove()
      notice = undefined
      return
    }
    if (notice !== undefined && notice.isConnected) return
    notice = document.createElement('div')
    notice.className = 'dshRemoteTerminalUnavailable'
    notice.setAttribute('role', 'alert')
    notice.textContent = t('terminalRemoteUnavailable')
    terminal.prepend(notice)
  }
  const unsubscribe = feed.subscribe(status => { latest = status; update() })
  const observer = new MutationObserver(update)
  observer.observe(document.body, { childList: true, subtree: true })
  update()
  return () => { unsubscribe(); observer.disconnect(); notice?.remove() }
}

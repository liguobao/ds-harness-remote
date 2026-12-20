import type { Translate } from '../client-locale.js'
import type { StatusFeed } from '../status-stream.js'
import type { RemoteStatus } from './types.js'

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
    '.dshRemoteConnectedPanelHeader{display:flex;align-items:baseline;justify-content:space-between;flex-wrap:wrap;gap:6px 12px;margin-bottom:6px}.dshRemoteConnectedPanelHeader .dshRemoteConnectedPanelTitle{margin-bottom:0}',
    '.dshRemoteHostNameLine{display:flex;align-items:center;flex-wrap:wrap;gap:8px}',
    '.dshRemoteServerNotice{font-size:12px;line-height:1.5;white-space:normal;overflow-wrap:anywhere}.dshRemoteServerNotice.isWarning{color:var(--dsw-alias-state-warning-primary,#946200)}.dshRemoteServerNotice.isError{color:var(--dsw-alias-state-error-primary)}.dshRemoteServerNotice.isRestored{color:var(--dsw-alias-state-success-primary)}',
    // Browser navigation still targets the Desktop machine until Harness exposes
    // a Remote URL resolver. Hide the native guide entry in Remote mode only.
    '[data-dsh-remote-message-file]{cursor:pointer}',
    'html.dshRemoteTargetActive button[aria-label="添加工作区"],html.dshRemoteTargetActive button[aria-label="Add workspace"]{display:none!important}',
    'html.dshRemoteCodexTargetActive [data-composer-card] button[aria-haspopup="listbox"][aria-label="指令"],html.dshRemoteCodexTargetActive [data-composer-card] button[aria-haspopup="listbox"][aria-label="Commands"]{display:none!important}',
    '[data-dsh-remote-hidden-action]{display:none!important}',
    // The 0.1.6 right sidebar occupies the same shell header area as the
    // remote status strip. Hide the strip while that sidebar is expanded;
    // the sidebar itself remains the active context for terminal/files.
    ':has([data-sidebar-right-open]) .dshRemoteSessionHeader{display:none!important}',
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
    // Share the row with neighbouring actions. In Compact mode the portal
    // wrapper, rather than the entry itself, is the account row's flex item.
    '.dshRemoteSidebarEntry.isWide.isActive:not(.isAccountRow),span:has(>.dshRemoteSidebarEntry.isWide.isActive.isAccountRow){min-width:0;max-width:50%}',
    '.dshRemoteComputerIcon{box-sizing:border-box;width:18px;height:18px;flex:0 0 18px;color:var(--dsw-alias-label-primary)}.dshRemoteSidebarEntry.isWide .dshRemoteComputerIcon{width:16px;height:16px;flex-basis:16px}',
    // Compact entry: the same button portalled to the end of the host account row.
    '.dshRemoteAccountEntry{display:inline-flex;align-items:center;flex:none}.dshRemoteAccountEntry .dshRemoteAccountEntryButton{box-sizing:border-box;width:26px;height:26px;min-width:26px;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary);display:inline-flex;align-items:center;justify-content:center;padding:0;cursor:pointer}.dshRemoteAccountEntry .dshRemoteAccountEntryButton:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}.dshRemoteAccountEntry .dshRemoteAccountEntryButton:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:0}.dshRemoteAccountEntry .dshRemoteAccountEntryButton:disabled{opacity:.45;cursor:default}.dshRemoteAccountEntry.isActive .dshRemoteComputerIcon{color:var(--dsw-alias-brand-primary)}',
    // Segmented control for the entry style; scoped through the group because the
    // page body rule for bare buttons outranks a single class.
    '.dshRemoteEntryStyleChoices{box-sizing:border-box;height:30px;flex:0 0 auto;display:inline-flex;align-items:center;gap:2px;padding:2px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-3)}.dshRemoteEntryStyleChoices>button{box-sizing:border-box;height:24px;display:inline-flex;align-items:center;justify-content:center;border:0;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;font-weight:500;line-height:1;padding:0 10px;border-radius:6px;white-space:nowrap;cursor:pointer;transition:color .14s,background .14s}.dshRemoteEntryStyleChoices>button:hover:not(:disabled):not(.isSelected){color:var(--dsw-alias-label-primary)}.dshRemoteEntryStyleChoices>button.isSelected{background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);box-shadow:0 1px 2px rgba(0,0,0,.12)}.dshRemoteEntryStyleChoices>button:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}.dshRemoteEntryStyleChoices>button:disabled{opacity:.45;cursor:default}',
    // Keep Exit in flow: an absolute action and reserved padding can overlap
    // the icon or adjacent plugins when the host shrinks this flex item.
    '.dshRemoteSidebarEntry.isWide.isActive{display:flex;align-items:center}.dshRemoteSidebarEntry.isWide.isActive .dshRemoteModeButton{flex:1 1 auto;width:auto;overflow:hidden;padding:0}.dshRemoteSidebarEntry.isWide.isActive .dshRemoteComputerIcon{margin-inline-start:calc(var(--dsh-sidebar-row-padding,12px) - var(--dsh-sidebar-paint-inset,3px))}.dshRemoteSidebarEntry.isAccountRow{margin:0}.dshRemoteExitLink{margin-inline-start:auto;flex:0 0 36px;min-width:36px;height:42px;border:0;border-radius:var(--dsw-radius-md,12px);background:transparent;color:var(--dsw-alias-label-secondary);padding:0;font:inherit;font-size:12px;line-height:22px;white-space:nowrap;cursor:pointer}.dshRemoteExitLink:hover:not(:disabled){color:var(--dsw-alias-label-primary);text-decoration:underline}.dshRemoteExitLink:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:-2px}.dshRemoteExitLink:disabled{opacity:.45;cursor:default}',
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
    // Remote popup (page-scoped): chrome, host list, footer, login and workspace picker.
    `.dshRemotePage{box-sizing:border-box;width:min(780px,100%);max-height:min(760px,calc(100vh - 40px));display:flex;flex-direction:column;background:var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base,#fff));color:var(--dsw-alias-label-primary);border:1px solid var(--dsw-alias-border-l2);border-radius:18px;box-shadow:var(--dsw-shadow-lv3,0 24px 64px rgba(0,0,0,.28));overflow:hidden;animation:dshRemotePageIn .18s cubic-bezier(.25,1,.5,1);-webkit-app-region:no-drag}
.dshRemoteBackdrop{position:fixed;inset:0;z-index:1000;background:var(--dsw-alias-bg-mask-3);-webkit-backdrop-filter:blur(10px) saturate(1.08);backdrop-filter:blur(10px) saturate(1.08);display:grid;place-items:center;padding:20px;-webkit-app-region:no-drag}
.dshRemotePage .dshRemotePageHeader{min-height:76px;display:flex;align-items:center;justify-content:space-between;gap:14px;padding:16px 20px;border-bottom:1px solid var(--dsw-alias-border-l2);-webkit-app-region:no-drag}
.dshRemotePage .dshRemotePageIntro{min-width:0;flex:1;-webkit-app-region:no-drag}
.dshRemotePage .dshRemotePageTitleRow{display:flex;align-items:center;gap:10px;flex-wrap:wrap;row-gap:4px;min-width:0}
.dshRemotePage .dshRemotePageTitleRow>strong{min-width:0;flex:0 1 auto}
.dshRemotePage .dshRemotePageHeader strong{display:block;overflow:visible;text-overflow:clip;font-size:17px;font-weight:600;line-height:1.4;white-space:normal;word-break:keep-all;overflow-wrap:anywhere}
.dshRemotePage .dshRemotePageHeader p{min-width:0;max-width:72ch;margin:4px 0 0;overflow:visible;text-overflow:clip;white-space:normal;overflow-wrap:anywhere;color:var(--dsw-alias-label-secondary);font-size:13px;line-height:1.5}
.dshRemotePage .dshRemoteStarLink{flex:0 0 auto;max-width:100%;min-width:0;overflow:visible;text-overflow:clip;white-space:normal;overflow-wrap:anywhere;color:var(--dsw-alias-label-tertiary);font-size:12px;font-weight:400;line-height:1.5;text-decoration:none;-webkit-app-region:no-drag}
.dshRemotePage .dshRemoteStarLink:hover{color:var(--dsw-alias-label-primary);text-decoration:underline;text-underline-offset:3px}
.dshRemotePage .dshRemoteStarLink:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:3px;border-radius:3px}
.dshRemotePage .dshRemoteStatusPill{display:inline-flex;align-items:center;gap:6px;width:fit-content;margin-top:8px;padding:2px 9px;border-radius:999px;background:color-mix(in srgb,var(--dsw-alias-label-primary) 5%,transparent);color:var(--dsw-alias-label-secondary);font-size:11px;font-weight:500;line-height:1.65}
.dshRemotePage .dshRemoteStatusPill>i{width:6px;height:6px;flex:0 0 auto;border-radius:50%;background:currentColor}
.dshRemotePage .dshRemoteStatusPill.isOnline{color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 55%,var(--dsw-alias-label-primary));background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 12%,transparent)}
.dshRemotePage .dshRemoteStatusPill.isUnavailable{color:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 55%,var(--dsw-alias-label-primary));background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 14%,transparent)}
.dshRemotePage .dshRemoteStatusPill.isOffline{color:var(--dsw-alias-label-tertiary)}
.dshRemotePage .dshRemotePageActions{flex:0 0 auto;display:flex;align-items:center;gap:4px;-webkit-app-region:no-drag;pointer-events:auto}
.dshRemotePage .dshRemotePageActions>button{width:34px;height:34px;min-width:34px;display:inline-flex;align-items:center;justify-content:center;flex:0 0 auto;border:1px solid transparent;border-radius:10px;background:transparent;color:var(--dsw-alias-label-secondary);line-height:1;cursor:pointer;-webkit-app-region:no-drag;pointer-events:auto}
.dshRemotePage .dshRemotePageActions>button:hover:not(:disabled){border-color:var(--dsw-alias-border-l2);background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dshRemotePage .dshRemotePageActions>button:disabled{opacity:.45;cursor:default}
.dshRemotePage .dshRemotePageActions>.dshRemotePageBack{width:auto;min-width:0;padding:0 12px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);font:inherit;font-size:13px;font-weight:500}
.dshRemotePage .dshRemotePageActions>.dshRemotePageBack:hover:not(:disabled){border-color:var(--dsw-alias-label-dimmed);color:var(--dsw-alias-label-primary)}
.dshRemotePage .dshRemotePageRefresh{min-width:34px;padding:0;font:inherit;font-size:13px}
.dshRemotePage .dshRemotePageClose{width:34px;padding:0;font-size:24px}
.dshRemotePage .dshRemoteRefreshIcon{width:16px;height:16px}
.dshRemotePage .dshRemotePageBody{padding:20px 22px 22px;overflow:auto;display:flex;flex-direction:column;gap:18px}
.dshRemotePage .dshRemotePageBody button{font:inherit;color:inherit}
.dshRemotePage .dshRemotePageBody>.dshRemoteError,.dshRemotePage .dshRemotePageBody>.dshRemoteNotice{box-sizing:border-box;margin:0;padding:10px 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:10px;font-size:12px;line-height:1.5;overflow-wrap:anywhere}
.dshRemotePage .dshRemotePageBody>.dshRemoteError{color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 88%,var(--dsw-alias-label-primary));border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 26%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 7%,transparent)}
.dshRemotePage .dshRemotePageBody>.dshRemoteNotice{color:var(--dsw-alias-label-secondary);background:color-mix(in srgb,var(--dsw-alias-label-primary) 4%,transparent)}
.dshRemotePage .dshRemoteLocalLink{display:inline-flex;align-items:center;align-self:flex-start;gap:8px;min-height:34px;padding:0 14px;border:1px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font-size:13px;font-weight:500}
.dshRemotePage .dshRemoteLocalLink:hover:not(:disabled){border-color:var(--dsw-alias-label-dimmed);background:var(--dsw-alias-interactive-bg-hover)}
.dshRemotePage .dshRemoteLocalLink:disabled{opacity:.5;cursor:default}
.dshRemotePage .dshRemoteHint{margin:0;color:var(--dsw-alias-label-secondary);font-size:13px;line-height:1.5}
.dshRemotePage .dshRemoteHosts{display:flex;flex-direction:column;gap:14px;min-width:0}
.dshRemotePage .dshRemoteHosts>.dshRemoteSectionHeading{margin-bottom:0}
.dshRemotePage .dshRemoteHostAccount{display:grid;gap:8px;border:1px solid var(--dsw-alias-border-l2);border-radius:14px;background:var(--dsw-alias-bg-layer-2);padding:14px 16px}
.dshRemotePage .dshRemoteHostAccount>strong{font-size:13px;font-weight:600;line-height:1.45;color:var(--dsw-alias-label-primary)}
.dshRemotePage .dshRemoteHostAccount>p{margin:0;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:1.5}
.dshRemotePage .dshRemoteHostAccount input{box-sizing:border-box;width:100%;min-height:38px;padding:0 11px;border:1px solid var(--dsw-alias-border-l2);border-radius:9px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px}
.dshRemotePage .dshRemoteHostAccount input:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}
.dshRemotePage .dshRemoteHostAccount button{min-height:36px;border:1px solid var(--dsw-alias-border-l2);border-radius:9px;background:transparent;color:var(--dsw-alias-label-primary);padding:6px 12px;font-size:13px;cursor:pointer}
.dshRemotePage .dshRemoteHostAccount button:hover:not(:disabled){border-color:var(--dsw-alias-label-dimmed);background:var(--dsw-alias-interactive-bg-hover)}
.dshRemotePage .dshRemoteHostAccount button:disabled{opacity:.45;cursor:default}
.dshRemotePage .dshRemoteSectionHeading{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:10px}
.dshRemotePage .dshRemoteSectionTitle{min-width:0;display:flex;align-items:center;flex:1;flex-wrap:wrap;gap:8px 10px}
.dshRemotePage .dshRemoteSectionTitle>strong{font-size:13px;font-weight:600;line-height:1.5}
.dshRemotePage .dshRemoteSectionTitle>.dshRemoteConnectedMenu{margin-left:auto}
.dshRemotePage .dshRemoteManageHosts{display:inline-flex;align-items:center;gap:4px;color:var(--dsw-alias-label-secondary);font-size:12px;font-weight:500;line-height:1.5;white-space:nowrap;text-decoration:none}
.dshRemotePage .dshRemoteManageHosts:hover{color:var(--dsw-alias-label-primary);text-decoration:underline;text-underline-offset:3px}
.dshRemotePage .dshRemoteManageHosts:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:3px;border-radius:3px}
.dshRemotePage .dshRemoteManageHostsIcon{width:11px;height:11px;flex:0 0 auto}
.dshRemotePage .dshRemoteConnectedCount{font-size:12px}
.dshRemotePage .dshRemoteHostControlToggle{display:flex;align-items:center;min-height:30px;gap:8px;padding:0 2px;border-radius:8px;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px;white-space:nowrap;cursor:pointer}
.dshRemotePage .dshRemoteHostControlToggle:hover{color:var(--dsw-alias-label-primary)}
.dshRemotePage .dshRemoteHostControlToggle>input{appearance:none;box-sizing:border-box;position:relative;width:32px;height:18px;flex:0 0 auto;margin:0;border:1px solid var(--dsw-alias-label-secondary);border-radius:999px;background:var(--dsw-alias-bg-layer-3);cursor:pointer;box-shadow:inset 0 0 0 1px var(--dsw-alias-border-l2);transition:background .16s ease-out,border-color .16s ease-out,box-shadow .16s ease-out}
.dshRemotePage .dshRemoteHostControlToggle>input::after{content:"";position:absolute;top:2px;left:2px;width:12px;height:12px;border-radius:50%;background:var(--dsw-alias-label-secondary);transition:transform .16s ease-out,background .16s ease-out}
.dshRemotePage .dshRemoteHostControlToggle>input:checked{border-color:var(--dsw-alias-state-success-primary);background:var(--dsw-alias-state-success-primary);box-shadow:none}
.dshRemotePage .dshRemoteHostControlToggle>input:checked::after{transform:translateX(14px);background:var(--dsw-alias-bg-layer-1)}
.dshRemotePage .dshRemoteHostControlToggle>input:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}
.dshRemotePage .dshRemoteHostControlToggle>input:disabled{opacity:.5;cursor:default}
.dshRemotePage .dshRemoteAccountFooter{display:flex;align-items:center;justify-content:space-between;gap:12px 16px;flex-wrap:wrap;margin:2px 0 0;padding:14px 0 0;border:0;border-top:1px solid var(--dsw-alias-border-l2);border-radius:0;background:transparent;color:var(--dsw-alias-label-secondary);font-size:12px}
.dshRemotePage .dshRemoteAccountProfile{display:flex;align-items:center;gap:10px;flex:1 1 220px;min-width:0}
.dshRemotePage .dshRemoteAccountText{display:flex;flex-direction:column;gap:2px;min-width:0}
.dshRemotePage .dshRemoteHostNameLine{display:flex;align-items:center;flex-wrap:wrap;gap:8px}
.dshRemotePage .dshRemoteAccountFooter .dshRemoteHostNameLine{flex-direction:row;align-items:center;flex-wrap:wrap;gap:4px 8px;min-width:0}
.dshRemotePage .dshRemoteAccountFooter .dshRemoteHostNameLine>span:first-child{max-width:100%;color:var(--dsw-alias-label-primary);font-size:13px;font-weight:600;line-height:1.45;white-space:normal;overflow-wrap:anywhere}
.dshRemotePage .dshRemoteAccountFooter .dshRemoteServerNotice{font-size:11px;line-height:1.45}
.dshRemotePage .dshRemoteHostLoading{display:inline-flex;align-items:center;justify-content:center;gap:8px;position:static;transform:none;flex:0 0 auto;align-self:center;white-space:nowrap;color:var(--dsw-alias-label-secondary)}
.dshRemotePage .dshRemoteAccountPlanHint{display:block;min-width:0;margin:0;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:1.5}
.dshRemotePage .dshRemoteAccountPlan{display:inline;padding:0;color:var(--dsw-alias-label-primary);font-weight:500;text-decoration:underline;text-underline-offset:2px;white-space:normal}
.dshRemotePage .dshRemoteAccountPlan:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}
@media(max-width:760px){.dshRemotePage .dshRemoteAccountPlanCopy{display:none}}
.dshRemotePage .dshRemoteAccountActions{display:flex;align-items:center;justify-content:flex-end;gap:8px;flex-wrap:wrap;margin:0;min-width:0}
.dshRemotePage .dshRemoteAccountSettings{display:inline-flex;align-items:center;justify-content:center;gap:7px;min-height:34px;padding:0 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:9px;background:transparent;color:var(--dsw-alias-label-secondary);font-size:13px;font-weight:500;line-height:1.2;white-space:nowrap;cursor:pointer;transition:background .16s,border-color .16s,color .16s}
.dshRemotePage .dshRemoteAccountSettings:hover{border-color:var(--dsw-alias-label-dimmed);background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary);text-decoration:none}
.dshRemotePage .dshRemoteSettingsIcon{width:15px;height:15px;flex:0 0 auto}
.dshRemotePage .dshRemoteAccountExit{display:inline-flex;align-items:center;justify-content:center;min-height:34px;padding:0 12px;border:1px solid transparent;border-radius:9px;background:transparent;color:var(--dsw-alias-state-error-primary);font-size:13px;font-weight:500;line-height:1.2;white-space:nowrap;cursor:pointer;transition:background .16s,border-color .16s,color .16s}
.dshRemotePage .dshRemoteAccountExit:hover:not(:disabled){border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 26%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 9%,transparent);color:var(--dsw-alias-state-error-primary);text-decoration:none}
.dshRemotePage .dshRemoteAccountExit:disabled{opacity:.45;cursor:default}
.dshRemotePage .dshRemoteAccountUpdate{display:inline-flex;align-items:center;justify-content:center;min-width:0;min-height:30px;padding:0 10px;border:1px solid color-mix(in srgb,var(--dsw-alias-brand-primary) 26%,transparent);border-radius:999px;background:color-mix(in srgb,var(--dsw-alias-brand-primary) 6%,transparent);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;font-weight:500;line-height:1.35;white-space:normal;text-align:center;overflow-wrap:anywhere;text-decoration:none;cursor:pointer}
.dshRemotePage .dshRemoteAccountUpdate:hover{border-color:color-mix(in srgb,var(--dsw-alias-brand-primary) 45%,transparent);background:color-mix(in srgb,var(--dsw-alias-brand-primary) 10%,transparent);text-decoration:none}
.dshRemotePage .dshRemoteAccountUpdate:disabled{opacity:.45;cursor:default}
.dshRemotePage .dshRemoteAccountUpdate:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:3px;border-radius:999px}
.dshRemotePage .dshRemoteHostList{display:flex;flex-direction:column;box-sizing:border-box;max-height:348px;border:1px solid var(--dsw-alias-border-l2);border-radius:14px;background:var(--dsw-alias-bg-layer-1);overflow-y:auto;overscroll-behavior:contain;scrollbar-gutter:auto}
.dshRemotePage .dshRemoteHostList.isCollapsed{max-height:none;overflow-y:visible}
.dshRemotePage .dshRemoteHostList>button{min-height:62px;flex:0 0 auto;display:flex;align-items:center;justify-content:space-between;gap:12px;padding:11px 16px;text-align:left;border:0;border-bottom:1px solid var(--dsw-alias-border-l3);background:transparent;cursor:pointer;transition:background .14s ease-out}
.dshRemotePage .dshRemoteHostList>button:last-child{border-bottom:0}
.dshRemotePage .dshRemoteHostList>button:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.dshRemotePage .dshRemoteHostList>button:focus-visible{outline-offset:-2px}
.dshRemotePage .dshRemoteHostList>button:disabled{opacity:.55;cursor:default}
.dshRemotePage .dshRemoteHostList>button[aria-current="true"]{background:var(--dsw-alias-interactive-bg-hover)}
.dshRemotePage .dshRemoteHostList>button>span{min-width:0;display:flex;flex-direction:column;gap:3px}
.dshRemotePage .dshRemoteHostList>button>.dshRemoteHostName{flex:1 1 120px;min-width:0}
.dshRemotePage .dshRemoteHostList>button strong{font-size:14px;font-weight:600;line-height:1.45;word-break:keep-all;overflow-wrap:anywhere}
.dshRemotePage .dshRemoteHostList>button small{font-size:12px;line-height:1.45;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.dshRemotePage .dshRemoteHostList>button>.dshRemoteHostName>small{display:block;word-break:keep-all;overflow-wrap:anywhere}
.dshRemotePage .dshRemoteHostList>button>small{display:inline-flex;align-items:center;gap:6px;flex:0 0 auto;order:3;align-self:center;padding:3px 9px;border-radius:999px;background:color-mix(in srgb,var(--dsw-alias-label-primary) 5%,transparent);color:var(--dsw-alias-label-secondary);font-size:11px;font-weight:500;line-height:1.5;white-space:nowrap}
.dshRemotePage .dshRemoteHostList>button>small::before{content:"";width:6px;height:6px;flex:0 0 auto;border-radius:50%;background:currentColor}
.dshRemotePage .dshRemoteHostList>button>small.isOnline{color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 55%,var(--dsw-alias-label-primary));background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 12%,transparent)}
.dshRemotePage .dshRemoteHostList>button>small.isUnavailable{color:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 55%,var(--dsw-alias-label-primary));background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 14%,transparent)}
.dshRemotePage .dshRemoteHostChevron{display:block;flex:0 0 auto;order:2;color:var(--dsw-alias-label-tertiary);font-size:18px;line-height:1;opacity:.35;transform:translateX(-2px);transition:opacity .16s,transform .16s}
.dshRemotePage .dshRemoteHostList>button:hover:not(:disabled) .dshRemoteHostChevron,.dshRemotePage .dshRemoteHostList>button:focus-visible .dshRemoteHostChevron{opacity:1;transform:none}
.dshRemotePage .dshRemoteHostList>button:disabled .dshRemoteHostChevron{display:none}
.dshRemotePage .dshRemoteHostList>p{margin:0;padding:18px 16px;color:var(--dsw-alias-label-secondary);font-size:13px;line-height:1.5;text-align:center}
.dshRemotePage .dshRemoteHostEmpty{display:flex;align-items:center;justify-content:center;gap:10px;min-height:64px;padding:14px 16px;box-sizing:border-box;color:var(--dsw-alias-label-secondary);font-size:13px;line-height:1.5}
.dshRemotePage .dshRemoteEnable{box-sizing:border-box;width:min(460px,100%);max-width:100%;min-height:388px;margin:4px auto 0;display:flex;flex-direction:column;align-items:stretch;gap:10px}
.dshRemotePage .dshRemoteEnable p{margin:0;color:var(--dsw-alias-label-secondary);line-height:1.5}
.dshRemotePage .dshRemoteLoginHeading{box-sizing:border-box;width:100%;display:flex;align-items:baseline;justify-content:flex-start;margin-bottom:14px;font-size:14px;white-space:normal;overflow:visible}
.dshRemotePage .dshRemoteLoginHeading>a{display:flex;flex-direction:column;align-items:flex-start;gap:2px;min-width:0;color:var(--dsw-alias-label-primary);font-size:inherit;font-weight:700;text-align:left;text-decoration:none;border-bottom:1px solid transparent}
.dshRemotePage .dshRemoteLoginHeading>a:hover{text-decoration:none;border-bottom-color:currentColor}
.dshRemotePage .dshRemoteLoginHeading>a:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px;border-radius:3px}
.dshRemotePage .dshRemoteLoginTitle{min-width:0;font-size:16px;white-space:normal;overflow-wrap:anywhere}
.dshRemotePage .dshRemoteLoginHeading>a>span{flex:0 0 auto;color:var(--dsw-alias-label-secondary);font-size:12px;font-weight:400;white-space:normal}
.dshRemotePage .dshRemoteLoginTabs{border:1px solid var(--dsw-alias-border-l2);border-radius:11px;background:color-mix(in srgb,var(--dsw-alias-label-primary) 6%,transparent);padding:3px;gap:2px;margin-bottom:14px}
.dshRemotePage .dshRemoteLoginTabs>button{min-height:34px;border:1px solid transparent;border-radius:8px;color:var(--dsw-alias-label-secondary);font-weight:500}
.dshRemotePage .dshRemoteLoginTabs>button:hover:not(:disabled){color:var(--dsw-alias-label-primary)}
.dshRemotePage .dshRemoteLoginTabs>button.isActive{color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);box-shadow:0 1px 2px color-mix(in srgb,var(--dsw-alias-label-primary) 14%,transparent);font-weight:600}
.dshRemotePage .dshRemoteLoginTabs>button.isActive::after{display:none}
.dshRemotePage .dshRemoteLoginContent{height:auto;min-height:272px}
.dshRemotePage .dshRemoteLoginContent>.dshRemoteClientLogin,.dshRemotePage .dshRemoteLoginContent>.dshRemoteQrLogin{height:auto;min-height:0}
.dshRemotePage .dshRemoteClientLogin input{height:42px;border-radius:10px}
.dshRemotePage .dshRemoteClientLogin>button{width:100%;min-height:44px;border-radius:10px;font-weight:600}
.dshRemotePage .dshRemoteQrOpen img{border-radius:14px}
.dshRemotePage .dshRemoteServiceAddress{margin-top:18px;padding-top:14px;border-top:1px solid var(--dsw-alias-border-l3)}
.dshRemotePage .dshRemoteBrowser{display:flex;flex-direction:column}
.dshRemotePage .dshRemoteCrumbs{display:flex;align-items:center;gap:6px;overflow:auto;padding:2px 0 12px}
.dshRemotePage .dshRemoteCrumbs>button{flex:0 0 auto;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);padding:5px 10px;cursor:pointer}
.dshRemotePage .dshRemoteCrumbs>button:not(:last-child)::after{display:none}
.dshRemotePage .dshRemoteCrumbs>button:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.dshRemotePage .dshRemoteCrumbs>button:disabled{color:var(--dsw-alias-label-primary);font-weight:600}
.dshRemotePage .dshRemoteAddWorkspace{box-sizing:border-box;width:32px;height:32px;display:inline-grid;place-items:center;flex:0 0 auto;border:1px solid var(--dsw-alias-border-l2);border-radius:9px;background:transparent;color:var(--dsw-alias-label-secondary);padding:0;cursor:pointer}
.dshRemotePage .dshRemoteAddWorkspace:hover:not(:disabled){border-color:color-mix(in srgb,var(--dsw-alias-label-primary) 26%,transparent);background:color-mix(in srgb,var(--dsw-alias-label-primary) 6%,transparent);color:var(--dsw-alias-label-primary)}
.dshRemotePage .dshRemoteAddWorkspace:disabled{opacity:.5;cursor:default}
.dshRemotePage .dshRemoteAddWorkspaceIcon{width:16px;height:16px}
.dshRemotePage .dshRemoteWorkspaceHeading{align-items:center;flex-direction:row;gap:12px}
.dshRemotePage .dshRemoteWorkspaceHeading>strong{font-size:14px;font-weight:600;line-height:1.4}
.dshRemotePage .dshRemoteDirectoryList{min-height:72px;display:flex;flex-direction:column;border:1px solid var(--dsw-alias-border-l2);border-radius:12px;background:var(--dsw-alias-bg-layer-1)}
.dshRemotePage .dshRemoteDirectoryList>button{min-height:52px;display:grid;grid-template-columns:auto minmax(0,1fr);column-gap:10px;text-align:left;border:0;border-bottom:1px solid var(--dsw-alias-border-l3);background:transparent;padding:10px 14px;cursor:pointer}
.dshRemotePage .dshRemoteDirectoryList>button:last-child{border-bottom:0}
.dshRemotePage .dshRemoteDirectoryList>button:hover,.dshRemotePage .dshRemoteDirectoryList>button.isSelected{background:var(--dsw-alias-interactive-bg-hover)}
.dshRemotePage .dshRemoteDirectoryList>button.isSelected{color:var(--dsw-alias-label-primary);background:color-mix(in srgb,var(--dsw-alias-label-primary) 7%,transparent);box-shadow:inset 3px 0 0 var(--dsw-alias-label-primary)}
.dshRemotePage .dshRemoteDirectoryList>button>span:first-child,.dshRemotePage .dshRemoteDirectoryList>button>.dshRemoteWorkspaceIcon{grid-row:1/3}
.dshRemotePage .dshRemoteWorkspaceIcon{box-sizing:border-box;width:22px;height:22px;align-self:center;object-fit:contain}
.dshRemotePage .dshRemoteWorkspaceIcon.isGpt{border-radius:6px}
.dshRemotePage .dshRemoteDirectoryList>button>span:not(:first-child),.dshRemotePage .dshRemoteDirectoryList>button>small{min-width:0;white-space:normal;overflow-wrap:anywhere}
.dshRemotePage .dshRemoteDirectoryList>button>small{grid-column:2;color:var(--dsw-alias-label-secondary)}
.dshRemotePage .dshRemoteDirectoryList>p{margin:12px 0;color:var(--dsw-alias-label-secondary);font-size:13px}
.dshRemotePage .dshRemoteDirectoryList>button:focus-visible,.dshRemotePage .dshRemoteFolderList>button:focus-visible,.dshRemotePage .dshRemoteCrumbs>button:focus-visible{outline-offset:-2px}
.dshRemotePage .dshRemoteCodexWorkspaceGroup{margin-top:16px}
.dshRemotePage .dshRemoteWorkspaceSourceHeading{min-height:44px;display:flex;align-items:center;justify-content:space-between;gap:12px;padding:8px 4px 7px}
.dshRemotePage .dshRemoteWorkspaceSourceText{min-width:0;display:flex;flex-direction:column;gap:2px}
.dshRemotePage .dshRemoteWorkspaceSourceText>strong{font-size:13px}
.dshRemotePage .dshRemoteWorkspaceSourceText>small{color:var(--dsw-alias-label-secondary);font-size:11px}
.dshRemotePage .dshRemoteCodexWorkspaceList{min-height:0}
.dshRemotePage .dshRemoteDirectoryList>.dshRemoteWorkspaceMore,.dshRemotePage .dshRemoteCodexWorkspaceGroup>.dshRemoteWorkspaceMore{box-sizing:border-box;width:100%;min-height:48px;display:flex;align-items:center;justify-content:center;border:0;border-bottom:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-secondary);padding:8px 4px;text-align:center;font-size:16px;cursor:pointer}
.dshRemotePage .dshRemoteWorkspaceMore>span{display:block;line-height:1;transform:translateY(-2px)}
.dshRemotePage .dshRemoteWorkspaceMore:hover:not(:disabled){color:var(--dsw-alias-label-primary);background:transparent}
.dshRemotePage .dshRemoteWorkspaceMore:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:-2px}
.dshRemotePage .dshRemoteWorkspaceMore:disabled{opacity:.5;cursor:default}
.dshRemotePage .dshRemoteFolderBrowser{margin-top:14px}
.dshRemotePage .dshRemoteFolderBrowser>p,.dshRemotePage .dshRemoteFolderList>p{margin:12px 0;color:var(--dsw-alias-label-secondary);font-size:13px}
.dshRemotePage .dshRemoteFolderList{max-height:260px;overflow:auto;border:1px solid var(--dsw-alias-border-l2);border-radius:12px}
.dshRemotePage .dshRemoteFolderList>button{width:100%;min-height:42px;display:flex;align-items:center;gap:9px;border:0;border-bottom:1px solid var(--dsw-alias-border-l2);background:transparent;padding:7px 6px;text-align:left;cursor:pointer}
.dshRemotePage .dshRemoteFolderList>button:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dshRemotePage .dshRemoteFolderBrowser>small{display:block;margin-top:8px;color:var(--dsw-alias-state-warn-label)}
.dshRemotePage .dshRemotePathBar{display:flex;gap:8px;margin-bottom:8px}
.dshRemotePage .dshRemotePathBar button{flex:none;color:inherit;background:transparent;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;padding:0 12px;cursor:pointer}
.dshRemotePage .dshRemotePathBar input{flex:1;min-height:40px;min-width:0;width:100%;box-sizing:border-box;color:inherit;background:transparent;border:1px solid var(--dsw-alias-border-l2);border-radius:10px;padding:7px 9px}
.dshRemotePage .dshRemoteOpenBar{flex-shrink:0;display:flex;align-items:center;justify-content:space-between;gap:20px;margin-top:20px;padding:12px 14px;border:1px solid var(--dsw-alias-border-l2);border-radius:12px;background:var(--dsw-alias-bg-layer-2)}
.dshRemotePage .dshRemoteOpenBar>div{min-width:0;display:flex;flex-direction:column;gap:3px}
.dshRemotePage .dshRemoteOpenBar span{color:var(--dsw-alias-label-secondary);font-size:12px}
.dshRemotePage .dshRemoteOpenBar strong{overflow:visible;text-overflow:clip;white-space:normal;overflow-wrap:anywhere;font-size:13px}
.dshRemotePage .dshRemoteOpenBar>button,.dshRemotePage .dshRemoteEnable>button{min-height:40px;flex:0 0 auto;border:0;border-radius:9px;background:var(--dsw-alias-label-primary);color:var(--dsw-alias-bg-layer-1);padding:8px 16px;cursor:pointer}
.dshRemotePage .dshRemoteEnable>button{border-radius:8px}
.dshRemotePage .dshRemoteOpenBar>button:disabled,.dshRemotePage .dshRemoteEnable>button:disabled{opacity:.5;cursor:default}
@keyframes dshRemotePageIn{from{opacity:0;transform:translateY(6px) scale(.99)}to{opacity:1;transform:none}}
@media(max-width:700px){
.dshRemotePage .dshRemotePageBody{padding:16px}
.dshRemotePage .dshRemotePageHeader{padding:14px 16px;min-height:0}
.dshRemotePage .dshRemoteHosts{gap:12px}
.dshRemotePage .dshRemoteAccountFooter{align-items:flex-start}
.dshRemotePage .dshRemoteAccountActions{justify-content:flex-start}
}
@media(max-width:620px){
.dshRemoteBackdrop{padding:12px}
.dshRemotePage{max-height:calc(100vh - 24px)}
.dshRemotePage .dshRemotePageHeader{flex-wrap:wrap;gap:10px}
.dshRemotePage .dshRemotePageActions{margin-left:auto}
.dshRemotePage .dshRemoteAccountProfile{flex-basis:100%}
.dshRemotePage .dshRemoteSectionHeading{align-items:flex-start;flex-direction:column;gap:8px}
.dshRemotePage .dshRemoteWorkspaceHeading{align-items:center;flex-direction:row}
.dshRemotePage .dshRemoteSectionTitle{width:100%}
.dshRemotePage .dshRemoteOpenBar{align-items:flex-end}
.dshRemotePage .dshRemotePathBar input,.dshRemotePage .dshRemoteOpenBar>button{min-height:48px}
}
@media(max-width:480px){
.dshRemotePage .dshRemoteHostList>button{flex-wrap:wrap}
.dshRemotePage .dshRemoteHostChevron{display:none}
}
@media(any-pointer:coarse){
.dshRemotePage .dshRemoteManageHosts,.dshRemotePage .dshRemoteAccountSettings,.dshRemotePage .dshRemoteAccountExit,.dshRemotePage .dshRemoteAccountUpdate{min-height:40px}
.dshRemotePage .dshRemotePageActions>button{width:38px;height:38px;min-width:38px}
.dshRemotePage .dshRemoteAddWorkspace{width:38px;height:38px}
}
@media(prefers-reduced-motion:reduce){.dshRemotePage{animation:none}.dshRemotePage *,.dshRemotePage *::before,.dshRemotePage *::after{transition:none!important;animation:none!important}}`,
    // Update affordances in the host's own update-indicator look: the labeled
    // sidebar entry button (full width again, as before cab95ec) carries the
    // DesktopUpdateIndicator palette (8% brand fill, 20% brand border, 12px/500
    // suffix); icon-only rail/compact entries get the official 6px brand dot.
    '.dshRemoteSidebarEntry.isWide.hasUpdate .dshRemoteModeButton{box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--dsw-alias-brand-primary-new-colorprimary-new-color,var(--dsw-alias-brand-primary)) 20%,transparent);background:color-mix(in srgb,var(--dsw-alias-brand-primary-new-colorprimary-new-color,var(--dsw-alias-brand-primary)) 8%,transparent);color:var(--dsw-alias-brand-primary-new-colorprimary-new-color,var(--dsw-alias-brand-primary));font-weight:500}.dshRemoteSidebarEntry .dshRemoteModeButton,.dshRemoteAccountEntry .dshRemoteAccountEntryButton{position:relative}.dshRemoteUpdateSuffix{flex:0 0 auto;margin-left:auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;line-height:18px;font-weight:500}.dshRemoteUpdateDot{position:absolute;inset-inline-end:2px;top:2px;width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-brand-primary-new-colorprimary-new-color,var(--dsw-alias-brand-primary))}',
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
    .dshRemoteHiveAgent {
      grid-template-columns: minmax(0, 1fr) min(128px, 48%);
      align-items: center;
      column-gap: 12px;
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
    `.dshRemoteModelShareSetting .dshRemoteAcpList {
      box-sizing: border-box;
      width: 100%;
      margin-top: 12px;
      padding: 0;
      border: 0;
      gap: 14px;
    }
    .dshRemoteModelShareSetting .dshRemoteAcpRow {
      padding: 0;
      border: 0;
      gap: 12px;
    }
    .dshRemoteModelShareSetting .dshRemoteModelShareCatalog {
      box-sizing: border-box;
      padding: 12px;
      border: 1px solid var(--dsw-alias-border-l2);
      border-radius: 10px;
      gap: 12px;
    }
    .dshRemoteModelShareSetting .dshRemoteAcpRowMain {
      grid-template-columns: minmax(0, 1fr) auto;
      gap: 16px;
    }
    .dshRemoteModelShareSetting .dshRemoteAcpRowInfo {
      flex-wrap: wrap;
      align-items: center;
      gap: 6px 12px;
    }
    .dshRemoteModelShareSetting .dshRemoteAcpRowInfo>.dshRemoteAcpName { max-width: 100%; }
    .dshRemoteModelShareSetting .dshRemoteAcpRowActions { gap: 10px; }
    .dshRemoteModelShareSetting .dshRemoteBorrowRow .dshRemoteAcpRowInfo {
      display: grid;
      grid-template-columns: 140px 64px minmax(0, 1fr);
      gap: 12px;
    }
    .dshRemoteModelShareSetting .dshRemoteBorrowList {
      border: 1px solid var(--dsw-alias-border-l2);
      border-radius: 10px;
      gap: 0;
    }
    .dshRemoteModelShareSetting .dshRemoteBorrowList>.dshRemoteBorrowRow { padding: 12px; }
    .dshRemoteModelShareSetting .dshRemoteBorrowList>.dshRemoteBorrowRow+.dshRemoteBorrowRow {
      border-top: 1px solid var(--dsw-alias-border-l2);
    }
    .dshRemoteModelShareSetting .dshRemoteBorrowRow .dshRemoteAcpRowMain { grid-template-columns: minmax(0, 1fr) 88px; }
    .dshRemoteBorrowRow .dshRemoteAcpName { grid-column: 1; }
    .dshRemoteBorrowRow .dshRemoteBorrowPresence { grid-column: 2; display: inline-flex; align-items: center; gap: 6px; color: var(--dsw-alias-label-secondary); font-size: 12px; white-space: nowrap; }
    .dshRemoteBorrowPresence>i { box-sizing: border-box; width: 8px; height: 8px; flex: 0 0 8px; border: 1.5px solid currentColor; border-radius: 50%; }
    .dshRemoteBorrowPresence.isOnline { color: var(--dsw-alias-state-success-primary); }
    .dshRemoteBorrowPresence.isOnline>i { background: currentColor; }
    .dshRemoteBorrowRow .dshRemoteBorrowStatusLink { justify-self: start; color: var(--dsw-alias-state-success-primary); }
    .dshRemoteBorrowRow .dshRemoteModelShareLabels { grid-column: 3; }

    .dshRemoteAcpSetting>summary:focus-visible,
    .dshRemoteRpcAccess :is(textarea, button, summary, select):focus-visible,
    .dshRemoteModelShareSetting :is(input, select, button):focus-visible {
      outline: 2px solid var(--dsw-alias-brand-primary);
      outline-offset: 2px;
    }
    .dshRemoteModelShareSetting>summary.dshRemoteModelShareHeading {
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto auto;
    }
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
      color: var(--dsw-alias-label-secondary);
      font-size: 12px;
      font-weight: 400;
    }
    .dshRemoteModelShareSetting :is(input[type=number], input[type=text], select) {
      box-sizing: border-box;
      height: 32px;
      min-width: 0;
      border: 1px solid var(--dsw-alias-border-l2);
      border-radius: 7px;
      background: var(--dsw-alias-bg-layer-3);
      color: var(--dsw-alias-label-primary);
      padding: 0 10px;
      font: inherit;
      font-size: 13px;
    }
    .dshRemoteModelShareSetting .dshRemoteModelShareConcurrency input {
      width: 52px;
      height: 26px;
      padding: 0 6px;
      border-radius: 6px;
      font-size: 12px;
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
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      height: 32px;
      border: 1px solid var(--dsw-alias-border-l2);
      border-radius: 7px;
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
    .dshRemoteModelShareList { display: grid; gap: 8px; padding: 0; margin: 0; list-style: none; }
    .dshRemoteModelShareRow {
      display: grid;
      grid-template-columns: minmax(0, 1fr) minmax(120px, 360px) 38px;
      align-items: center;
      gap: 12px;
      font-size: 13px;
    }
    .dshRemoteModelShareRow>span {
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .dshRemoteModelShareRow input { width: 100%; }
    .dshRemoteModelShareRow input::placeholder { color: var(--dsw-alias-label-tertiary); }
    .dshRemoteModelShareRow .dshRemoteAcpRemoveBtn { width: 38px; padding: 0; font-size: 18px; }
    @media(max-width: 560px) {
      .dshRemoteModelShareSetting .dshRemoteBorrowRow .dshRemoteAcpRowMain { grid-template-columns: minmax(0, 1fr) 64px 88px; gap: 8px; }
      .dshRemoteModelShareSetting .dshRemoteBorrowRow .dshRemoteAcpRowInfo { display: contents; }
      .dshRemoteBorrowRow .dshRemoteAcpName { grid-column: 1; grid-row: 1; }
      .dshRemoteBorrowRow .dshRemoteBorrowPresence { grid-column: 2; grid-row: 1; }
      .dshRemoteBorrowRow .dshRemoteAcpRowActions { grid-column: 3; grid-row: 1; }
      .dshRemoteBorrowRow .dshRemoteModelShareLabels { grid-column: 1 / -1; grid-row: 2; }

      .dshRemoteModelShareSetting>summary.dshRemoteModelShareHeading { grid-template-columns: minmax(0, 1fr) auto; }
      .dshRemoteModelShareHeading>.dshRemoteAcpSummaryMeta { grid-column: 2; grid-row: 1; }
      .dshRemoteModelShareControls { grid-column: 1 / -1; grid-row: 2; flex-wrap: wrap; gap: 8px; }
      .dshRemoteModelShareRow { grid-template-columns: minmax(0, 1fr) 38px; gap: 6px 8px; }
      .dshRemoteModelShareRow>span, .dshRemoteModelShareRow>.dshRemoteModelSharePicker { grid-column: 1; }
      .dshRemoteModelShareRow input { grid-column: 1; grid-row: 2; }
      .dshRemoteModelShareRow button { grid-column: 2; grid-row: 1 / 3; }
      .dshRemoteModelShareList { gap: 16px; }
    }`,
    '.dshRemoteCancelWorkspace{min-height:36px;border:0;background:transparent;color:var(--dsw-alias-label-secondary);padding:6px 0;cursor:pointer}.dshRemoteCancelWorkspace:hover:not(:disabled){color:var(--dsw-alias-label-primary);text-decoration:underline}.dshRemoteCancelWorkspace:disabled{opacity:.5;cursor:default}',
    '.dshRemoteHostLoading{display:flex;align-items:center;justify-content:center;gap:8px;position:absolute;left:50%;transform:translateX(-50%);white-space:nowrap;color:var(--dsw-alias-label-secondary)}',
    '.dshRemoteHostList[aria-busy=true]>p{visibility:hidden}',
    '.dshRemoteFederation{display:flex;align-items:center;justify-content:space-between;gap:16px;margin:0 0 14px;padding:12px 14px;border:1px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-bg-layer-2)}.dshRemoteFederationText{min-width:0;display:flex;flex-direction:column;gap:3px}.dshRemoteFederationText>strong{font-size:13px;font-weight:500}.dshRemoteFederationText>p{margin:0;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:1.45}.dshRemoteFederationText>small{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-tertiary);font-size:11px}.dshRemoteFederation>button{flex:0 0 auto;min-height:32px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:transparent;color:var(--dsw-alias-label-primary);padding:6px 10px;font:inherit;font-size:12px;cursor:pointer}.dshRemoteFederation>button:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}.dshRemoteFederation>button:disabled{opacity:.5;cursor:default}',
    // Native remote Workspace folders stay in the Workspace model so the
    // composer can select them, but the sidebar presents only the flat
    // remote-Session section below.
    '[data-sidebar-list-area] [data-row-key^="workspace:remote~"],[data-sidebar-list-area] [data-row-key^="session:remote~"]{display:none!important}',
    '.dshRemoteFederatedSessions{margin:0 0 8px;padding:2px 8px 10px;border-bottom:1px solid var(--dsw-alias-border-l1,var(--dsw-alias-border-l2));flex:none}',
    '.dshRemoteFederatedSessionsHeader{display:flex;align-items:center;justify-content:space-between;gap:8px;min-height:30px;padding:0 8px;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px;font-weight:500}',
    '.dshRemoteFederatedSessionsCount{color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary));font-weight:400;font-variant-numeric:tabular-nums}',
    '.dshRemoteFederatedSessionsEmpty{margin:2px 8px 4px;color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary));font-size:12px;line-height:1.5}',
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
    '.dshRemoteHostList{display:flex;flex-direction:column;border-top:1px solid var(--dsw-alias-border-l2);max-height:296px;overflow-y:auto;overscroll-behavior:contain;scrollbar-gutter:stable}.dshRemoteHostList.isCollapsed{max-height:none;overflow-y:visible}.dshRemoteHostList>button{min-height:58px;flex:0 0 auto;display:flex;align-items:center;justify-content:space-between;gap:16px;text-align:left;border:0;border-bottom:1px solid var(--dsw-alias-border-l2);background:transparent;padding:10px 20px 10px 4px;cursor:pointer}.dshRemoteHostList>button:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}.dshRemoteHostList>button:disabled{opacity:.5;cursor:default}.dshRemoteHostList>button[aria-current="true"]{background:var(--dsw-alias-interactive-bg-hover)}.dshRemoteHostList>button>span{min-width:0;display:flex;flex-direction:column;gap:3px}.dshRemoteHostList>button strong{font-size:14px;font-weight:500}.dshRemoteHostList small{color:var(--dsw-alias-label-secondary);font-size:12px}',
    '.dshRemoteConnectedMenu{position:relative;flex:0 0 auto;margin-right:4px}.dshRemoteConnectedCount{appearance:none;display:inline-flex;align-items:center;justify-content:center;height:22px;border:0;border-radius:999px;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary);box-shadow:0 1px 2px rgba(0,0,0,.18),0 0 0 1px rgba(255,255,255,.04) inset;padding:0 10px;font:inherit;font-size:11px;font-weight:500;line-height:17px;white-space:nowrap;cursor:default}.dshRemoteConnectedCount.isOnline{color:var(--dsw-alias-state-success-primary)}.dshRemoteConnectedCount.isInteractive{cursor:pointer}.dshRemoteConnectedCount.isInteractive:hover{filter:brightness(1.08)}.dshRemoteConnectedCount:disabled{opacity:1;cursor:default}.dshRemoteConnectedCount:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}.dshRemoteConnectedPanel{position:absolute;top:calc(100% + 8px);right:0;z-index:4;width:min(320px,calc(100vw - 48px));max-height:min(280px,40vh);overflow:auto;border:1px solid var(--dsw-alias-border-l2);border-radius:12px;background:var(--dsw-alias-bg-layer-2);box-shadow:0 10px 28px rgba(0,0,0,.28);padding:10px 12px}.dshRemoteConnectedPanelTitle{display:block;margin:0 0 6px;color:var(--dsw-alias-label-primary);font-size:12px;font-weight:600}.dshRemoteClientList{display:flex;flex-direction:column}.dshRemoteClientRow{min-height:44px;display:flex;align-items:center;justify-content:space-between;gap:12px;padding:8px 0;border-bottom:1px solid var(--dsw-alias-border-l2)}.dshRemoteClientRow:last-child{border-bottom:0}.dshRemoteClientRow>span{min-width:0;display:flex;flex-direction:column;gap:2px}.dshRemoteClientRow strong{font-size:13px;font-weight:500}.dshRemoteClientRow small{color:var(--dsw-alias-label-secondary);font-size:11px}.dshRemoteClientOnline{display:inline-flex;align-items:center;gap:6px;color:var(--dsw-alias-state-success-primary)!important}.dshRemoteClientOnline::before{content:"";width:6px;height:6px;border-radius:50%;background:currentColor}',
    '.dshRemoteConnectedCount{height:auto;border-radius:0;background:transparent;box-shadow:none;padding:0 4px;text-decoration:underline;text-decoration-color:color-mix(in srgb,currentColor 45%,transparent);text-underline-offset:3px}.dshRemoteConnectedCount.isInteractive:hover{filter:none;text-decoration-color:currentColor}.dshRemoteConnectedCount:focus-visible{outline-offset:3px;border-radius:3px}',
    '.dshRemoteProgressStatus{display:inline-flex;align-items:center;gap:8px}',
    '.dshRemoteProgress{display:flex;flex-direction:column;gap:8px;margin:12px 0;padding:12px 14px;border:1px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-bg-layer-2)}.dshRemoteProgressHeader{display:flex;align-items:center;justify-content:space-between;gap:12px}.dshRemoteProgressHeader strong{font-size:13px;font-weight:600}.dshRemoteProgressHeader span{color:var(--dsw-alias-label-secondary);font-size:12px}.dshRemoteProgressBar{height:6px;overflow:hidden;border-radius:999px;background:var(--dsw-alias-bg-layer-3)}.dshRemoteProgressBar>span{display:block;width:100%;height:100%;border-radius:inherit;background:var(--dsw-alias-brand-primary);transform-origin:left center;transition:transform .22s ease-out}[dir="rtl"] .dshRemoteProgressBar>span{transform-origin:right center}.dshRemoteProgress p{margin:0;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:1.45}.dshRemoteProgressRoute{font-weight:500}.dshRemoteProgressRoute .isActive{color:var(--dsw-alias-state-success-primary);font-weight:700}.dshRemoteProgressRouteArrow{color:var(--dsw-alias-label-tertiary)}@media(prefers-reduced-motion:reduce){.dshRemoteProgressBar>span{transition:none}}',
    '.dshRemotePage.hasSelectedHost>.dshRemotePageHeader{flex-shrink:0}.dshRemotePage.hasSelectedHost>.dshRemotePageBody{min-height:0;overflow:hidden}.dshRemotePage.hasSelectedHost .dshRemotePageBody>button,.dshRemotePage.hasSelectedHost .dshRemotePageBody>p{flex-shrink:0}.dshRemotePage.hasSelectedHost .dshRemoteBrowser{min-height:0;flex:1 1 auto}.dshRemoteBrowser>.dshRemoteWorkspaceHeading{flex-shrink:0}.dshRemoteWorkspaceLists,.dshRemoteFolderBrowser{min-height:0;overflow:auto;overscroll-behavior:contain;flex:1 1 auto}',
    '.dshRemoteDevelopmentSettings{width:100%;margin:0}.dshRemoteDevelopmentSettings .dshRemotePathField{display:flex;flex-direction:column;gap:6px;margin:8px 0}.dshRemoteDevelopmentSettings .dshRemotePathField>label{color:var(--dsw-alias-label-primary);font-size:13px;font-weight:500;line-height:1.5}.dshRemoteDevelopmentSettings .dshRemoteDevelopmentSettings .dshRemoteDevelopmentSettings ',
    '.dshRemotePathField{display:flex;flex-direction:column;gap:6px;margin-top:20px}.dshRemotePathField>span{font-size:13px;font-weight:600}.dshRemotePathField>input{min-height:40px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-3);color:inherit;padding:0 12px;font:inherit}.dshRemotePathField>small{color:var(--dsw-alias-label-secondary)}',
    '.dshRemoteLoginTabs{width:min(440px,100%);display:flex;border-bottom:1px solid var(--dsw-alias-border-l2)}.dshRemoteLoginTabs>button{position:relative;min-height:38px;border:0;background:transparent;color:var(--dsw-alias-label-secondary);padding:6px 14px;font:inherit;font-size:13px;cursor:pointer}.dshRemoteLoginTabs>button:hover:not(:disabled){color:var(--dsw-alias-label-primary)}.dshRemoteLoginTabs>button.isActive{color:var(--dsw-alias-label-primary);font-weight:600}.dshRemoteLoginTabs>button.isActive::after{content:"";position:absolute;right:12px;bottom:-1px;left:12px;height:2px;border-radius:2px 2px 0 0;background:var(--dsw-alias-brand-primary)}.dshRemoteLoginTabs>button:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:-2px;border-radius:6px}',
    '.dshRemoteSettingsServer{width:100%;flex:initial!important;margin:0 0 16px!important}.dshRemoteSettingsServer>label{flex:0 0 auto;font-size:13px}.dshRemotePairingInstructions,.dshRemotePairing .dshRemoteError{white-space:pre-line}',
    '.dshRemoteLoginServer{display:flex;flex-wrap:nowrap;align-items:center;gap:8px;flex:0 1 680px;min-width:0;margin:0}.dshRemoteLoginServer button{font-size:12px}.dshRemoteLoginServer input{box-sizing:border-box;flex:1 1 220px;min-width:0;min-height:40px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-3);color:inherit;padding:0 12px;font:inherit}.dshRemoteLoginServer button{flex:0 0 auto;min-height:40px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-3);color:inherit;padding:8px 12px;font:inherit;cursor:pointer}',
    '.dshRemoteClientLogin{width:min(440px,100%);display:flex;flex-direction:column;gap:8px}.dshRemoteClientLogin input{box-sizing:border-box;width:100%;min-height:40px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-3);color:inherit;padding:0 12px;font:inherit}.dshRemoteClientLogin button{align-self:flex-start;min-height:40px;border:0;border-radius:8px;background:var(--dsw-alias-label-primary);color:var(--dsw-alias-bg-layer-1);padding:8px 16px;cursor:pointer}.dshRemotePasswordHint{margin:0;text-align:center;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:1.5}',
    '.dshRemoteLoginProgress{display:flex;align-items:center;justify-content:center;gap:8px;min-height:24px;color:var(--dsw-alias-label-secondary);font-size:12px}.dshRemoteLoginSpinner{order:1;display:inline-flex;align-items:center;justify-content:center;gap:12px;width:24px;height:16px;flex:0 0 auto}.dshRemoteLoginSpinner::before,.dshRemoteLoginSpinner::after{content:"";width:4px;height:4px;border-radius:50%;background:currentColor;animation:dshRemoteLoginPulse 1.2s ease-in-out infinite}.dshRemoteLoginSpinner::after{animation-delay:.2s}.dshRemoteLoginSpinner{background:radial-gradient(circle,currentColor 2px,transparent 2.5px) center/4px 4px no-repeat;animation:dshRemoteLoginPulse 1.2s ease-in-out .1s infinite}@keyframes dshRemoteLoginPulse{0%,80%,100%{opacity:.35}40%{opacity:1}}@media(prefers-reduced-motion:reduce){.dshRemoteLoginSpinner,.dshRemoteLoginSpinner::before,.dshRemoteLoginSpinner::after{animation:none;opacity:.65}}',
    '.dshRemoteQrLogin{width:min(440px,100%);display:flex;flex-direction:column;align-items:center;gap:8px;padding:6px 0 2px;text-align:center}.dshRemoteQrLogin img,.dshRemoteQrPlaceholder{box-sizing:border-box;width:200px;height:200px;border:1px solid var(--dsw-alias-border-l2);border-radius:12px;background:#fff;padding:8px}.dshRemoteQrOpen{display:flex;flex-direction:column;align-items:center;gap:5px;color:var(--dsw-alias-label-secondary);font-size:12px;text-decoration:none}.dshRemoteQrOpen:hover{color:var(--dsw-alias-label-primary);text-decoration:underline}.dshRemoteQrOpen:hover img{border-color:var(--dsw-alias-label-dimmed)}.dshRemoteQrOpen:focus-visible{border-radius:12px;outline:2px solid var(--dsw-alias-brand-primary);outline-offset:3px}.dshRemoteQrPlaceholder{display:flex;align-items:center;justify-content:center;color:var(--dsw-alias-label-secondary)}.dshRemoteQrLogin>strong{font-size:14px}.dshRemoteQrLogin>p{max-width:48ch;margin:0;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:1.5}.dshRemoteServiceAddress{box-sizing:border-box;display:flex;flex-wrap:nowrap;align-items:center;justify-content:center;gap:6px;width:100%;height:44px;min-height:44px;margin:8px 0 0;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:1.5}.dshRemoteServiceAddress>span{flex:0 0 auto;white-space:nowrap}.dshRemoteServiceAddress>a{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-secondary);text-decoration:none}.dshRemoteServiceAddress>a:hover{color:var(--dsw-alias-label-primary);text-decoration:underline}.dshRemoteServiceAddressEdit{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:4px;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer}.dshRemoteServiceAddressEdit:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}.dshRemoteServiceAddressEdit:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}.dshRemoteServiceAddressEdit:disabled{opacity:.5;cursor:default}.dshRemoteQrLogin>button,.dshRemoteClientLogin>.dshRemoteLoginSwitch{min-height:32px;border:0;background:transparent;color:var(--dsw-alias-label-secondary);padding:4px 8px;font:inherit;font-size:12px;cursor:pointer}.dshRemoteQrLogin>button:hover,.dshRemoteClientLogin>.dshRemoteLoginSwitch:hover{color:var(--dsw-alias-label-primary);text-decoration:underline}.dshRemoteClientLogin>.dshRemoteLoginSwitch{align-self:flex-start;background:transparent;color:var(--dsw-alias-label-secondary);padding-left:0}',
    ".dshRemoteLoginTabs{box-sizing:border-box;width:100%;flex-wrap:nowrap;overflow-x:auto}.dshRemoteLoginTabs>button{min-width:max-content;flex:1 0 auto;display:flex;align-items:center;justify-content:center;padding:6px 10px;white-space:nowrap;text-align:center}.dshRemoteLoginTabs>button.isActive::after{right:0;left:0;bottom:0;border-radius:0}.dshRemoteClientLogin,.dshRemoteQrLogin{box-sizing:border-box;width:100%;height:300px;min-height:300px}.dshRemoteClientLogin{align-items:stretch;padding-top:16px}.dshRemoteClientLogin>button{align-self:stretch;width:100%}.dshRemoteQrLogin{padding-top:12px}",
    '.dshRemoteDialog{width:min(460px,100%);max-height:80vh;overflow:auto;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);border:1px solid var(--dsw-alias-border-l2);border-radius:14px;padding:18px;display:grid;gap:12px;box-shadow:var(--dsw-shadow-lv2)}',
    '.dshRemoteDialog button,.dshRemoteDialog input{font:inherit;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;padding:9px 10px;background:transparent;color:inherit}',
    '.dshRemoteDialog button:not(:disabled){cursor:pointer}.dshRemoteDialog button:disabled{opacity:.5}',
    '.dshRemoteHeader{display:flex;align-items:center;justify-content:space-between}.dshRemoteHeader button{border:0;font-size:22px;padding:0 6px}',
    '.dshRemoteDevices{display:grid;gap:8px}.dshRemoteDevices p{margin:4px 0;color:var(--dsw-alias-label-secondary)}',
    '.dshRemoteError{margin:0;color:var(--dsw-alias-state-error-primary)}',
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
    '.dshRemoteInlineSignIn{box-sizing:border-box;width:100%;margin-top:4px;padding-top:12px;padding-bottom:12px;border-top:1px solid var(--dsw-alias-border-l2)}.dshRemoteInlineSignIn .dshRemoteClientLogin,.dshRemoteInlineSignIn .dshRemoteQrLogin{height:auto;min-height:0;padding-bottom:8px}',
    '.dshRemoteHostIdentity{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px 20px;padding:14px 0;border-top:1px solid var(--dsw-alias-border-l2);border-bottom:1px solid var(--dsw-alias-border-l2)}.dshRemoteSettings>.dshRemoteHostIdentity:first-child{border-top:0;padding-top:2px}.dshRemoteHostIdentity>div{min-width:0;display:flex;flex-direction:column;gap:4px}.dshRemoteHostIdentity span{color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:1.4}.dshRemoteHostIdentity strong,.dshRemoteHostIdentity code{min-width:0;overflow-wrap:anywhere;color:var(--dsw-alias-label-primary);font-size:13px;font-weight:500;line-height:1.45}.dshRemoteHostIdentity code{font-family:var(--dsw-font-mono,ui-monospace,SFMono-Regular,Menlo,monospace);font-size:12.5px;font-weight:400;color:var(--dsw-alias-label-secondary)}',
    '.dshRemoteField{display:flex;flex-direction:column;gap:6px;padding:12px 0}.dshRemoteField+.dshRemoteField{border-top:1px solid var(--dsw-alias-border-l2)}.dshRemoteField label{color:var(--dsw-alias-label-primary);font-size:13px;font-weight:500;line-height:1.5}.dshRemoteField input{border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-3);height:34px;font:inherit;color:var(--dsw-alias-label-primary);border-radius:8px;padding:0 12px;font-size:13px;line-height:1.5}.dshRemoteField input:focus-visible{border-color:var(--dsw-alias-brand-primary);outline:none}.dshRemoteField input:disabled{color:var(--dsw-alias-label-tertiary);cursor:default}.dshRemoteFieldValue{min-width:0;color:var(--dsw-alias-label-secondary);font-size:13px;line-height:1.5;overflow-wrap:anywhere}.dshRemoteField p{color:var(--dsw-alias-label-tertiary);margin:0;font-size:12px;line-height:1.5}',
    '.dshRemotePairing{padding:16px 0;border-bottom:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-primary)}.dshRemotePairing h3{font-size:14px;margin:0 0 8px}.dshRemotePairing p{font-size:13px;line-height:1.5;margin:8px 0}.dshRemotePairingQr{box-sizing:border-box;display:block;width:min(200px,100%);height:auto;margin:12px auto;border:1px solid var(--dsw-alias-border-l2);border-radius:12px;padding:8px;background:#fff}.dshRemotePairingIdentity code{overflow-wrap:anywhere;font-size:12px}.dshRemotePairing label{display:grid;gap:8px}.dshRemotePairing input{width:100%;max-width:240px;box-sizing:border-box;padding:10px 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font-size:20px;letter-spacing:.15em}.dshRemotePairing input:focus-visible,.dshRemotePairing button:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}.dshRemotePairingActions{display:flex;flex-wrap:wrap;gap:8px;margin:12px 0}',
    '.dshRemoteServiceAddress:has(form){height:auto;flex-wrap:wrap;justify-content:flex-start;row-gap:6px}.dshRemoteServiceAddress:has(form)>span{width:100%;text-align:left}.dshRemoteServiceAddress .dshRemoteLoginServer{box-sizing:border-box;width:100%;flex:1 0 100%;display:flex;flex-wrap:wrap;gap:6px}.dshRemoteServiceAddress .dshRemoteLoginServer>input,.dshRemoteServiceAddress .dshRemoteLoginServer>button{box-sizing:border-box;height:36px;min-height:36px;font-size:13px;line-height:normal;border-radius:8px;padding:0 10px}.dshRemoteServiceAddress .dshRemoteLoginServer>input{flex:1 1 180px;width:0;min-width:180px}.dshRemoteServiceAddress .dshRemoteLoginServer>button{flex:0 1 auto}',

    '.dshRemotePairing .dshRemotePairingCountdown{text-align:center;font-size:12px;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-secondary);margin:4px 0}',
    '.dshRemoteLoginContent{box-sizing:border-box;height:360px;min-height:360px;overflow:auto;scrollbar-gutter:stable;overflow-anchor:none;padding-top:12px}.dshRemoteLoginContent>.dshRemoteClientLogin,.dshRemoteLoginContent>.dshRemoteQrLogin{height:auto;min-height:0;padding-top:4px}.dshRemoteLoginContent .dshRemoteQrPlaceholder,.dshRemoteLoginContent .dshRemoteInlineSignInQrState{box-sizing:border-box;height:228px;min-height:228px;display:flex;flex-direction:column;align-items:center;justify-content:center}.dshRemoteLoginContent .dshRemoteQrOpen{box-sizing:border-box;min-height:228px}.dshRemoteInlineSignIn .dshRemoteLoginContent>.dshRemoteClientLogin,.dshRemoteInlineSignIn .dshRemoteLoginContent>.dshRemoteQrLogin{padding-top:4px}.dshRemoteLoginContent .dshRemotePairing,.dshRemoteInlineSignIn .dshRemoteLoginContent .dshRemotePairing{padding:4px 0}.dshRemoteLoginContent .dshRemotePairing .dshRemotePairingInstructions,.dshRemoteLoginContent .dshRemotePairing .dshRemotePairingPolicy{margin:0 0 8px}.dshRemoteLoginContent .dshRemotePairingQr{margin:8px auto}',
    '.dshRemoteInlineSignIn>.dshRemoteServiceAddress{justify-content:center;margin:8px 0 0;font-size:12px;height:36px;min-height:36px}.dshRemoteInlineSignIn>.dshRemoteServiceAddress:has(form){height:auto;min-height:0;margin-bottom:24px;position:relative;z-index:1;background:var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base,#fff))}.dshRemotePanelPairing{width:100%;min-width:0}.dshRemotePanelPairing .dshRemoteSave{background:var(--dsw-alias-label-primary);color:var(--dsw-alias-bg-layer-1);border:0}.dshRemotePanelPairing .dshRemotePairing{border-bottom:0}.dshRemotePanelPairing .dshRemotePairingPolicy{color:var(--dsw-alias-label-secondary);font-size:12px}',
    '.dshRemoteInlineSignIn .dshRemoteClientLogin{max-width:440px}.dshRemoteInlineSignIn .dshRemoteClientLogin>input,.dshRemoteInlineSignIn .dshRemoteClientLogin>button{height:36px;min-height:36px;font-size:13px}.dshRemoteInlineSignIn{width:min(440px,100%);max-width:100%;margin:0 auto 48px;padding-top:0;border-top:0}.dshRemoteInlineSignIn .dshRemoteSettingsServer{display:flex;align-items:center;gap:8px;width:100%;margin:0 0 20px!important}.dshRemoteInlineSignIn .dshRemoteSettingsServer>label{font-size:12px;color:var(--dsw-alias-label-secondary);white-space:nowrap}.dshRemoteInlineSignIn .dshRemoteSettingsServer>input{height:34px;min-height:34px;font-size:13px;padding:0 10px;background:transparent;border-radius:6px}.dshRemoteInlineSignIn .dshRemoteSettingsServer>button{height:34px;min-height:34px;padding:0 12px;font-size:12px;border-radius:6px;background:transparent}.dshRemoteInlineSignIn .dshRemoteLoginTabs{width:100%;justify-content:stretch;gap:0}.dshRemoteInlineSignIn .dshRemoteLoginTabs>button{flex:1 0 0;min-width:max-content;min-height:38px;padding:6px 10px;font-size:13px}.dshRemoteInlineSignIn .dshRemotePairing{padding:20px 0 8px;border-bottom:0}.dshRemoteInlineSignIn .dshRemotePairing h3{margin:0 0 12px;font-size:14px}.dshRemoteInlineSignIn .dshRemotePairingInstructions{font-size:13px;line-height:1.8;margin:0 0 12px}.dshRemoteInlineSignIn .dshRemotePairingPolicy{font-size:12px;color:var(--dsw-alias-label-secondary);margin:0 0 20px}.dshRemoteInlineSignIn .dshRemotePairingActions{margin:16px 0 0}.dshRemoteInlineSignIn .dshRemotePairingActions>button{width:100%;min-height:36px;padding:8px 14px;font-size:13px;border-radius:8px}.dshRemoteInlineSignIn .dshRemotePairing .dshRemoteError{font-size:12px;line-height:1.7}',

    '.dshRemoteLoginContent .dshRemotePairingQr{margin:4px auto}.dshRemotePairingActions:empty{display:none}.dshRemotePairingQrActions{display:flex;align-items:center;justify-content:center;gap:16px;min-height:48px}.dshRemotePairingQrActions>.dshRemotePairingCountdown{font-size:18px;line-height:1.4}.dshRemotePairingQrActions>button{min-height:44px;padding:8px 18px;font-size:15px}.dshRemoteLoginContent .dshRemotePairing .dshRemotePairingInstructions{font-size:15px;line-height:1.6}.dshRemotePairingInstructionPrimary{font-size:18px}.dshRemotePairingInstructionSecondary{font-size:15px}.dshRemoteLoginContent .dshRemotePairing .dshRemotePairingInstructions,.dshRemoteLoginContent .dshRemotePairing .dshRemotePairingPolicy{margin-bottom:4px}',
    '.dshRemotePairingHeading{display:flex;align-items:baseline;flex-wrap:wrap;gap:6px 12px;margin-bottom:12px}.dshRemotePairingHeading>.dshRemotePairingInstructions{margin:0!important}.dshRemotePairingHeading>.dshRemotePairingCountdown{white-space:nowrap}.dshRemotePairing .dshRemotePairingIdentity{margin:12px 0 20px}.dshRemotePairingIdentity>strong{display:inline-block;margin-bottom:4px}.dshRemotePairingIdentity code{display:inline-block;font-size:11px;line-height:1.6;color:var(--dsw-alias-label-secondary)}.dshRemotePairingCodeForm{display:grid;gap:12px;margin-top:20px}.dshRemotePairingCodeForm>label{font-size:13px;gap:8px}.dshRemotePairingCodeForm input{height:44px;padding:8px 12px;font-size:20px}.dshRemotePairing .dshRemotePairingCodeWarning{margin:0;font-size:12px;line-height:1.6;color:var(--dsw-alias-label-secondary)}.dshRemotePairingCodeActions{display:flex;gap:8px;flex-wrap:wrap}.dshRemotePairingCodeActions>button{min-height:36px;font-size:13px}',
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

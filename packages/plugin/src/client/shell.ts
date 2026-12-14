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
    '.dshRemoteSessionHeader{left:auto;right:148px;transform:none;max-width:calc(100vw - 420px)}@media(max-width:760px){.dshRemoteSessionHeader{left:auto;right:104px;transform:none;max-width:calc(100vw - 124px)}}',
    '.dshRemoteSessionHeader.dshRemoteHeaderSeat{position:static;inset:auto;transform:none;max-width:min(40vw,360px);min-width:0;flex:0 1 auto}.dshRemoteHeaderSeat .dshRemoteSessionTarget{max-width:140px}.dshRemoteHeaderSeat .dshRemoteNetwork{min-width:0;overflow:hidden;text-overflow:ellipsis}@container(max-width:760px){.dshRemoteHeaderSeat .dshRemoteSessionTarget{display:none}}@container(max-width:480px){.dshRemoteHeaderSeat>svg{display:none}.dshRemoteSessionHeader.dshRemoteHeaderSeat{gap:4px}}',

    '.dshRemoteHostReferencePanel{position:fixed;z-index:2147483000;top:56px;right:20px;bottom:auto;width:min(380px,calc(100vw - 40px));box-sizing:border-box;padding:16px;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:12px;box-shadow:0 12px 36px var(--dsw-alias-shadow-l2);}.dshRemoteHostReferencePanel header{display:flex;align-items:center;justify-content:space-between;margin-bottom:12px}.dshRemoteHostReferencePanel header button{border:0;background:transparent;color:inherit;font-size:20px;cursor:pointer}.dshRemoteHostReferencePanel dl{margin:0}.dshRemoteHostReferencePanel dl>div{display:grid;grid-template-columns:80px minmax(0,1fr);gap:12px;padding:8px 0;border-bottom:1px solid var(--dsw-alias-border-l2)}.dshRemoteHostReferencePanel dt{color:var(--dsw-alias-label-tertiary)}.dshRemoteHostReferencePanel dd{margin:0;overflow-wrap:anywhere}.dshRemoteHostReferencePanel .isMono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px}',

    '.dshRemoteModeButton:focus-visible,.dshRemotePage :is(button,a):focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}',
    `
    .dshRemoteBackdrop { position:fixed; inset:0; z-index:1000; background:var(--dsw-alias-bg-mask-3); display:grid; place-items:center; padding:20px; -webkit-app-region:no-drag }
    @media (max-width: 480px) {
      .dshRemotePage.hasSelectedHost .dshRemotePageHeader {
        flex-wrap: wrap;
        row-gap: 4px;
      }
      .dshRemotePage.hasSelectedHost .dshRemotePageIntro { flex-basis: 100%; }
      .dshRemotePage.hasSelectedHost .dshRemotePageActions {
        width: 100%;
        justify-content: flex-end;
        flex-wrap: wrap;
      }
      .dshRemotePage.hasSelectedHost .dshRemotePageActions .dshRemotePageBack {
        max-width: 100%;
        margin-right: auto;
        white-space: normal;
        height: auto;
        min-height: 40px;
        line-height: 1.4;
      }
    }`,
    '.dshRemotePage{width:min(720px,100%);max-height:min(760px,calc(100vh - 40px));display:flex;flex-direction:column;background:var(--dsw-alias-bg-layer-1,var(--dsw-alias-bg-base,#fff));color:var(--dsw-alias-label-primary);border-radius:14px;box-shadow:0 24px 64px rgba(0,0,0,.35);overflow:hidden;animation:dshRemotePageIn .18s cubic-bezier(.25,1,.5,1);-webkit-app-region:no-drag}',
    '.dshRemotePageHeader{min-height:72px;display:flex;align-items:center;justify-content:space-between;gap:24px;padding:14px 24px;border-bottom:1px solid var(--dsw-alias-border-l2);-webkit-app-region:no-drag}.dshRemotePageIntro{min-width:0;flex:1;-webkit-app-region:no-drag}.dshRemotePageHeader strong{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:18px;line-height:1.4}.dshRemotePageHeader p{min-width:0;max-width:70ch;margin:3px 0 0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-secondary);font-size:13px;line-height:1.5}.dshRemoteStarLink{-webkit-app-region:no-drag}.dshRemotePageActions{flex:0 0 auto;display:flex;align-items:center;gap:4px;-webkit-app-region:no-drag;pointer-events:auto}.dshRemotePageActions>button{height:40px;display:inline-flex;align-items:center;justify-content:center;flex:0 0 auto;border:0;border-radius:8px;background:transparent;color:inherit;line-height:1;cursor:pointer;-webkit-app-region:no-drag;pointer-events:auto}.dshRemotePageActions>button:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}.dshRemotePageActions>button:disabled{opacity:.45;cursor:default}.dshRemotePageBack,.dshRemotePageRefresh{min-width:48px;padding:0 10px;font:inherit;font-size:13px}.dshRemotePageBack{color:var(--dsw-alias-label-secondary)!important}.dshRemotePageClose{width:40px;padding:0;font-size:24px}',
    '.dshRemotePageBody{padding:24px;overflow:auto;display:flex;flex-direction:column;gap:24px}.dshRemotePageBody button{font:inherit;color:inherit}',
    '.dshRemotePageTitleRow{display:flex;align-items:center;gap:10px;min-width:0}.dshRemotePageTitleRow>strong{min-width:0;flex:0 1 auto}.dshRemoteStarLink{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-secondary);font-size:12px;font-weight:400;text-decoration:none}.dshRemoteStarLink:hover{color:var(--dsw-alias-label-primary);text-decoration:underline;text-underline-offset:3px}.dshRemoteStarLink:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:3px;border-radius:3px}',
    // Registry update link inside the modal's account footer row, and the mini
    // upgrade affordances on the sidebar entry buttons. The host-row
    // "update available" marker stays plain text inside the joined detail string.
    '.dshRemoteAccountFooter .dshRemoteAccountUpdate{color:var(--dsw-alias-brand-primary);font-weight:500;text-decoration:none}button.dshRemoteAccountUpdate{background:none;border:0;padding:0;cursor:pointer}button.dshRemoteAccountUpdate:disabled{cursor:default;text-decoration:none;opacity:.7}.dshRemoteAccountFooter .dshRemoteAccountUpdate:hover:not(:disabled){text-decoration:underline;text-underline-offset:3px}.dshRemoteAccountUpdate:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:3px;border-radius:3px}',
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

    .dshRemoteModelShareSetting>summary:focus-visible,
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
    .dshRemoteModelShareSetting .dshRemoteModelSharePicker select {
      appearance: none;
      width: 100%;
      padding-inline-end: 32px;
      text-overflow: ellipsis;
      cursor: pointer;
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
    '.dshRemoteBrowser .dshRemoteCancelWorkspace{min-height:36px;border:0;border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary);padding:6px 10px;cursor:pointer}',
    `.dshRemotePageBody:has(>.dshRemoteHosts) { gap: 16px; padding-block: 16px; }
    .dshRemoteHosts { min-width: 0; overflow-wrap: anywhere; font-size: 13px; line-height: 1.5; }
    .dshRemoteHostToolbar, .dshRemoteSectionTitle, .dshRemoteHostControlToggle {
      display: flex; align-items: center; flex-wrap: wrap; gap: 4px 12px;
    }
    .dshRemoteHostToolbar { position: relative; gap: 6px 28px; padding-bottom: 10px; border-bottom: 1px solid var(--dsw-alias-border-l2); }
    .dshRemoteSectionTitle>strong { font-size: 15px; font-weight: 600; }
    .dshRemoteManageHosts { color: var(--dsw-alias-label-secondary); text-decoration: none; padding-block: 5px; }
    .dshRemoteManageHosts:hover { color: var(--dsw-alias-label-primary); text-decoration: underline; }
    .dshRemoteManageHosts:focus-visible, .dshRemoteConnectedPanel:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
    .dshRemoteHostControlToggle { gap: 8px; flex-wrap: nowrap; min-height: 32px; color: var(--dsw-alias-label-secondary); cursor: pointer; }
    .dshRemoteHostControlToggle:has(:disabled) { cursor: default; }
    .dshRemoteHostSwitch {
      box-sizing: border-box; position: relative; flex: none; width: 36px; height: 20px; padding: 2px; border: 0;
      border-radius: 999px; corner-shape: round; background: var(--dsw-alias-border-l3,var(--dsw-alias-border-l2)); cursor: pointer;
    }
    .dshRemoteHostSwitch[aria-checked=true] { background: var(--dsw-alias-brand-primary); }
    .dshRemoteHostSwitch:disabled { cursor: default; opacity: .5; }
    .dshRemoteHostSwitch>span {
      display: block; width: 16px; height: 16px; border-radius: 50%; corner-shape: round;
      background: var(--dsw-alias-switch-thumb,var(--dsw-alias-label-secondary)); transition: transform 120ms ease;
    }
    .dshRemoteHostSwitch[aria-checked=true]>span { transform: translateX(16px); background: var(--dsw-alias-label-primary-foreground,var(--dsw-alias-bg-base)); }
    [dir=rtl] .dshRemoteHostSwitch[aria-checked=true]>span { transform: translateX(-16px); }
    @media(prefers-reduced-motion:reduce) { .dshRemoteHostSwitch>span { transition: none; } }
    .dshRemoteHostList {
      display: flex; flex-direction: column; gap: 2px; margin-inline: -12px; padding-block: 6px;
      max-height: 296px; overflow-y: auto; overscroll-behavior: contain; scrollbar-width: thin;
    }
    .dshRemoteHostList.isCollapsed { max-height: none; overflow-y: visible; }
    .dshRemoteHostList[aria-busy=true]>p { visibility: hidden; }
    .dshRemoteHostList>p { margin: 12px; color: var(--dsw-alias-label-secondary); }
    .dshRemoteHostList>button {
      flex: none; display: flex; align-items: center; justify-content: space-between; gap: 16px;
      border: 0; border-radius: 10px; background: transparent; padding: 10px 12px; text-align: start; cursor: pointer;
    }
    .dshRemoteHostList>button:hover:not(:disabled), .dshRemoteHostList>button[aria-current=true] { background: var(--dsw-alias-interactive-bg-hover); }
    .dshRemoteHostList>button:active:not(:disabled) { background: var(--dsw-alias-interactive-bg-active,var(--dsw-alias-border-l2)); }
    .dshRemotePage .dshRemoteHostList>button:focus-visible { outline-offset: -2px; }
    .dshRemoteHostList>button:disabled { color: var(--dsw-alias-label-secondary); cursor: default; }
    .dshRemoteHostList>button>span { min-width: 0; display: flex; flex-direction: column; gap: 2px; }
    .dshRemoteHostList strong { font-size: 15px; font-weight: 500; }
    .dshRemoteHostList small { color: var(--dsw-alias-label-secondary); font-size: 13px; }
    .dshRemoteHostList>button>small { flex: none; max-width: 40%; text-align: end; }
    .dshRemoteHostList small.isOnline { color: var(--dsw-alias-state-success-primary); }
    .dshRemoteHosts~.dshRemoteHint { margin: 0; line-height: 1.5; }
    .dshRemoteHosts .dshRemoteHostAccount { margin-bottom: 16px; padding: 0; border: 0; }
    .dshRemoteHosts .dshRemoteLogin { grid-template-columns: repeat(auto-fit,minmax(min(220px,100%),1fr)); }
    .dshRemoteHosts .dshRemoteLogin input { min-width: 0; }
    .dshRemoteHosts .dshRemoteLogin>input:last-of-type { grid-column: 1/-1; }`,
    `.dshRemoteConnectedMenu { margin-inline-start: auto; color: var(--dsw-alias-label-secondary); }
    .dshRemoteConnectedMenu>button { min-height: 32px; padding: 0; border: 0; background: transparent; text-align: end; }
    .dshRemoteConnectedMenu>button:disabled { opacity: 1; cursor: default; }
    .dshRemoteConnectedMenu>button.isInteractive { color: var(--dsw-alias-state-success-primary); cursor: pointer; text-decoration: underline; text-underline-offset: 3px; }
    .dshRemoteConnectedMenu>button.isInteractive:hover { text-decoration-thickness: 2px; }
    .dshRemoteConnectedPanel {
      box-sizing: border-box; position: absolute; top: 100%; inset-inline-end: 0; z-index: 4; width: min(320px,100%);
      max-height: min(280px,40vh); overflow: auto; overscroll-behavior: contain; padding: 12px;
      border: 1px solid var(--dsw-alias-border-l2); border-radius: 12px; background: var(--dsw-alias-bg-layer-2);
      color: var(--dsw-alias-label-primary); box-shadow: 0 10px 28px var(--dsw-alias-shadow-l2);
    }
    .dshRemoteConnectedPanelTitle { font-size: 14px; font-weight: 600; }
    .dshRemoteClientRow { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 8px 0; }
    .dshRemoteClientRow+.dshRemoteClientRow { border-top: 1px solid var(--dsw-alias-border-l2); }
    .dshRemoteClientRow>span { min-width: 0; display: flex; flex-direction: column; gap: 2px; }
    .dshRemoteClientRow strong { font-size: 14px; font-weight: 500; }
    .dshRemoteClientRow small { font-size: 13px; color: var(--dsw-alias-label-secondary); }
    .dshRemoteClientRow .dshRemoteClientOnline { flex: none; max-width: 40%; display: inline-flex; align-items: center; gap: 6px; color: var(--dsw-alias-state-success-primary); }`,
    '.dshRemoteClientOnline::before{content:"";flex:none;width:6px;height:6px;border-radius:50%;background:currentColor}',
    '.dshRemoteProgressStatus{display:inline-flex;align-items:center;gap:8px;flex:none;font-variant-numeric:tabular-nums}',
    '.dshRemoteProgress{display:flex;flex-direction:column;gap:8px;overflow-wrap:anywhere;line-height:1.45;padding:12px 14px;border:1px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-bg-layer-2)}.dshRemoteProgressHeader{display:flex;align-items:center;justify-content:space-between;gap:12px}.dshRemoteProgressHeader strong{font-size:13px;font-weight:600}.dshRemoteProgressHeader span{color:var(--dsw-alias-label-secondary);font-size:12px}.dshRemoteProgressBar{height:6px;overflow:hidden;border-radius:999px;background:var(--dsw-alias-bg-layer-3)}.dshRemoteProgressBar>span{display:block;width:100%;height:100%;border-radius:inherit;background:var(--dsw-alias-brand-primary);transform-origin:left center;transition:transform .22s ease-out}[dir="rtl"] .dshRemoteProgressBar>span{transform-origin:right center}.dshRemoteProgress p{margin:0;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:1.45}.dshRemoteProgressRoute{font-weight:500}.dshRemoteProgressRoute .isActive{color:var(--dsw-alias-state-success-primary);font-weight:700}.dshRemoteProgressRouteArrow{color:var(--dsw-alias-label-tertiary)}@media(prefers-reduced-motion:reduce){.dshRemoteProgressBar>span{transition:none}}',
    '.dshRemoteHint{margin:12px 0;color:var(--dsw-alias-label-secondary);font-size:13px}',
    `.dshRemotePage.hasSelectedHost>.dshRemotePageHeader { flex-shrink:0 }
    .dshRemotePage.hasSelectedHost>.dshRemotePageBody { min-height:0; overflow:auto; gap:16px }
    .dshRemotePage.hasSelectedHost .dshRemotePageBody>:not(.dshRemoteBrowser) { flex-shrink:0; overflow-wrap:anywhere }
    .dshRemoteBrowser { display:grid; grid-template-columns:minmax(0,1fr); grid-template-rows:auto minmax(100px,1fr) auto; font-size:14px; line-height:1.45; overflow-wrap:anywhere }
    .dshRemoteBrowser>.dshRemoteWorkspaceHeading,.dshRemoteWorkspaceSourceHeading {
      flex:none; display:flex; align-items:center; justify-content:space-between; gap:12px; margin:0 0 6px; font-weight:400;
    }
    .dshRemoteWorkspaceHeading>strong,.dshRemoteWorkspaceSourceText>strong { font-size:14px; font-weight:600 }
    .dshRemoteBrowser .dshRemoteAddWorkspace {
      box-sizing:border-box; width:40px; height:40px; display:inline-grid; place-items:center; flex:none; border:0;
      border-radius:8px; background:transparent; color:var(--dsw-alias-label-secondary); padding:0; cursor:pointer;
    }
    .dshRemoteAddWorkspaceIcon { width:20px; height:20px }
    .dshRemoteCodexWorkspaceGroup { margin-top:12px }
    .dshRemoteWorkspaceLists,.dshRemoteFolderBrowser { overflow:auto }
    .dshRemoteDirectoryList,.dshRemoteFolderList { display:grid; grid-template-columns:minmax(0,1fr); gap:2px; padding-top:4px; border-top:1px solid var(--dsw-alias-border-l2) }
    .dshRemoteDirectoryList>button,.dshRemoteFolderList>button,.dshRemoteCodexWorkspaceGroup>.dshRemoteWorkspaceMore {
      box-sizing:border-box; width:100%; display:grid; grid-template-columns:auto minmax(0,1fr); gap:2px 10px;
      text-align:start; border:0; border-radius:8px; background:transparent; padding:8px 12px; cursor:pointer;
    }
    .dshRemoteWorkspaceIcon { grid-row:1/3; width:22px; height:22px; align-self:center; object-fit:contain }
    .dshRemoteWorkspaceIcon.isGpt { border-radius:6px }
    .dshRemoteDirectoryList>button>span:not(:first-child) { font-weight:500 }
    .dshRemoteDirectoryList>button>small { grid-column:2; font-size:13px; color:var(--dsw-alias-label-secondary) }
    .dshRemoteDirectoryList>button>span:not(:first-child),.dshRemoteDirectoryList>button>small,.dshRemoteFolderList>button>span:last-child {
      overflow:hidden; text-overflow:ellipsis; white-space:nowrap;
    }
    .dshRemoteDirectoryList>.dshRemoteWorkspaceMore,.dshRemoteCodexWorkspaceGroup>.dshRemoteWorkspaceMore {
      min-height:40px; display:flex; align-items:center; justify-content:center; color:var(--dsw-alias-label-secondary); font-size:16px;
    }
    .dshRemoteBrowser :is(.dshRemoteWorkspaceLists,.dshRemoteFolderBrowser) :is(button,input):focus-visible { outline:2px solid var(--dsw-alias-brand-primary); outline-offset:-2px }
    .dshRemoteBrowser button:disabled:not([aria-current]) { opacity:.55; cursor:default }
    .dshRemoteBrowser :not(.dshRemoteOpenBar)>button:not(:disabled):hover { background:var(--dsw-alias-interactive-bg-hover); color:var(--dsw-alias-label-primary) }
    .dshRemoteBrowser button:not(:disabled):active { opacity:.75 }
    .dshRemoteDirectoryList>button.isSelected { background:var(--dsw-alias-interactive-bg-hover); box-shadow:inset 3px 0 var(--dsw-alias-brand-primary) }
    .dshRemoteDirectoryList>p,.dshRemoteFolderBrowser>p,.dshRemoteFolderList>p { margin:12px; color:var(--dsw-alias-label-secondary); font-size:13px }`,
    '.dshRemoteDevelopmentSettings{width:100%;margin:0}.dshRemoteDevelopmentSettings .dshRemotePathField{display:flex;flex-direction:column;gap:6px;margin:8px 0}.dshRemoteDevelopmentSettings .dshRemotePathField>label{color:var(--dsw-alias-label-primary);font-size:13px;font-weight:500;line-height:1.5}',
    `.dshRemoteCrumbs { display:flex; align-items:center; flex-wrap:wrap; gap:4px; padding:2px 0 10px }
    .dshRemoteCrumbs>button { min-width:0; max-width:100%; border:0; background:transparent; color:var(--dsw-alias-label-secondary); padding:6px 7px; border-radius:6px; cursor:pointer; overflow-wrap:anywhere; font-size:13px }
    .dshRemoteCrumbs>button:not(:last-child)::after { content:" /"; color:var(--dsw-alias-label-tertiary) }
    .dshRemoteCrumbs>button[aria-current] { color:var(--dsw-alias-label-primary); font-weight:600; cursor:default }
    .dshRemoteFolderList>button { min-height:42px; align-items:center }
    .dshRemoteFolderBrowser>small { display:block; margin-top:8px; color:var(--dsw-alias-state-warn-label); font-size:13px }`,
    '.dshRemotePathField{display:flex;flex-direction:column;gap:6px;margin-top:20px}.dshRemotePathField>span{font-size:13px;font-weight:600}.dshRemotePathField>input{min-height:40px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-3);color:inherit;padding:0 12px;font:inherit}.dshRemotePathField>small{color:var(--dsw-alias-label-secondary)}',
    `.dshRemoteOpenBar { display:flex; align-items:center; flex-wrap:wrap; gap:12px; margin-top:12px; padding-top:14px; border-top:1px solid var(--dsw-alias-border-l2) }
    .dshRemotePathBar { display:flex; flex-wrap:wrap; gap:8px; margin-bottom:8px }
    .dshRemotePathBar button { display:inline-grid; place-items:center; min-width:52px; min-height:40px; background:transparent; border:1px solid var(--dsw-alias-border-l2); border-radius:8px; padding:0 12px; cursor:pointer }
    .dshRemotePathBar button>span { grid-area:1/1 }
    .dshRemoteFolderBrowser[aria-busy=true] .dshRemotePathBar button>span:first-child { visibility:hidden }
    .dshRemotePathBar input { flex:1 1 10em; min-height:40px; min-width:0; box-sizing:border-box; color:inherit; font:inherit; background:transparent; border:1px solid var(--dsw-alias-border-l2); border-radius:8px; padding:7px 10px }
    .dshRemoteOpenBar>div { min-width:0; flex:1 1 12em; display:flex; flex-direction:column; gap:3px }
    .dshRemoteOpenBar span { color:var(--dsw-alias-label-secondary); font-size:13px }
    .dshRemoteOpenBar strong { max-height:4.35em; overflow:auto; font-weight:500; user-select:text }
    .dshRemoteOpenBar>button,.dshRemoteEnable>button { min-height:40px; flex:0 0 auto; border:0; border-radius:8px; background:var(--dsw-alias-label-primary); color:var(--dsw-alias-bg-layer-1); padding:8px 16px; cursor:pointer }
    .dshRemoteOpenBar>button { max-width:100%; margin-inline-start:auto }
    .dshRemoteOpenBar>button:hover:not(:disabled) { opacity:.88 }
    .dshRemoteEnable>button:disabled { opacity:.5; cursor:default }`,
    `
      .dshRemoteEnable, .dshRemoteInlineSignIn { box-sizing:border-box; width:min(440px,100%); margin:0 auto; flex:none; font-size:13px; line-height:1.5; overflow-wrap:anywhere }
      .dshRemoteLoginHeading { margin-bottom:10px; font-size:14px; text-align:center }
      .dshRemoteLoginHeading>a { display:inline-flex; flex-wrap:wrap; justify-content:center; gap:2px 10px; color:var(--dsw-alias-label-primary); font-weight:600; text-decoration:none }
      .dshRemoteLoginHeading>a:hover { text-decoration:underline; text-underline-offset:3px }
      .dshRemoteLoginHeading>a>span { color:var(--dsw-alias-label-secondary); font-size:13px; font-weight:400 }
      .dshRemoteLoginContent { display:flex; flex-direction:column; justify-content:safe center; gap:14px; box-sizing:border-box; min-height:356px; padding:16px 0 8px; text-align:center }
      .dshRemoteLoginContent>p, .dshRemoteLoginContent .dshRemoteInlineSignInQrState>p { margin:0; color:var(--dsw-alias-label-secondary); font-size:13px }
      .dshRemoteLoginContent button { max-width:100%; min-height:36px; font-size:13px; line-height:1.5; white-space:normal; overflow-wrap:anywhere }
      .dshRemoteLoginContent .dshRemoteSave { background:var(--dsw-alias-label-primary); color:var(--dsw-alias-bg-layer-1) }
      .dshRemoteLoginContent .dshRemoteSave:hover:not(:disabled) { opacity:.86 }
      .dshRemoteLoginContent button:active:not(:disabled), .dshRemoteLoginServer button:active:not(:disabled) { opacity:.72 }
      :is(.dshRemoteEnable,.dshRemoteInlineSignIn) :is(input,button,a):focus-visible { outline:2px solid var(--dsw-alias-brand-primary); outline-offset:2px }
      :is(.dshRemoteEnable,.dshRemoteInlineSignIn) :is(input,button):disabled { opacity:.5; cursor:default }
      .dshRemoteClientLogin { display:flex; flex-direction:column; gap:10px; margin:0 }
      .dshRemoteClientLogin input { box-sizing:border-box; min-width:0; width:100%; min-height:40px; padding:0 12px; border:1px solid var(--dsw-alias-border-l2); border-radius:8px; background:var(--dsw-alias-bg-layer-3); color:inherit; font:inherit }
      .dshRemoteClientLogin .dshRemoteSave { min-height:40px }
      .dshRemoteClientLogin .dshRemotePasswordHint { margin:0; color:var(--dsw-alias-label-secondary); font-size:12px; line-height:1.5 }
      .dshRemoteLoginProgress { display:flex; align-items:center; justify-content:center; gap:8px; color:var(--dsw-alias-label-secondary); font-size:13px; line-height:1.5 }
      .dshRemoteLoginSpinner { flex:none; box-sizing:border-box; width:15px; height:15px; border:2px solid var(--dsw-alias-border-l2); border-top-color:currentColor; border-radius:50%; animation:dshRemoteLoginSpin .8s linear infinite }
      @keyframes dshRemoteLoginSpin { to { transform:rotate(360deg) } }
      @keyframes dshRemoteLoginPulse { 0%,80%,100% { opacity:.35 } 40% { opacity:1 } }
      @media(prefers-reduced-motion:reduce) { .dshRemoteLoginSpinner { animation:none } }
      .dshRemoteQrLogin { display:flex; flex-direction:column; align-items:center; gap:4px; margin-bottom:auto; text-align:center }
      .dshRemoteQrLogin .dshRemoteQrOpen { display:flex; flex-direction:column; align-items:center; gap:6px; width:min(200px,100%); padding:0; border:0; color:var(--dsw-alias-label-secondary); font-size:13px; text-decoration:none }
      .dshRemoteQrOpen>span[aria-hidden=true], .dshRemoteLoginProgress[aria-hidden=true], .dshRemotePairingCountdown[aria-hidden=true] { visibility:hidden }
      .dshRemoteQrLogin a:hover>span { color:var(--dsw-alias-label-primary); text-decoration:underline; text-underline-offset:3px }
      .dshRemoteQrLogin .dshRemoteQrOpen, .dshRemoteQrLogin .dshRemoteQrOpen img, .dshRemotePairing .dshRemotePairingQr { transform:none; scale:none; transition:none }
      .dshRemoteQrOpen img, .dshRemotePairingQr, .dshRemoteQrPlaceholder { display:block; box-sizing:border-box; flex:none; width:min(200px,100%); height:auto; aspect-ratio:1; padding:8px; border:0; border-radius:12px; background:#fff }
      .dshRemoteQrPlaceholder { display:grid; place-items:center; background:var(--dsw-alias-bg-layer-3); box-shadow:inset 0 0 0 1px var(--dsw-alias-border-l2) }
      .dshRemoteQrLogin>strong { margin-top:10px; font-size:14px; font-weight:600 }
      .dshRemoteQrLogin>p { max-width:48ch; margin:0; color:var(--dsw-alias-label-secondary); font-size:13px }
      .dshRemoteQrLogin>.dshRemoteLoginProgress { margin-top:8px }
      .dshRemoteInlineSignInQrState { display:flex; flex-direction:column; align-items:center; justify-content:center; gap:12px; min-height:226px }
    `,
    `
      .dshRemoteLoginTabs { box-sizing:border-box; display:flex; width:100%; overflow-x:auto; border-bottom:1px solid var(--dsw-alias-border-l2) }
      .dshRemoteLoginTabs>button { flex:1 0 auto; position:relative; min-height:38px; padding:6px 10px; border:0; background:transparent; color:var(--dsw-alias-label-secondary); font:inherit; font-size:13px; white-space:nowrap; cursor:pointer }
      .dshRemoteLoginTabs>button:hover:not(:disabled), .dshRemoteLoginTabs>button.isActive { color:var(--dsw-alias-label-primary) }
      .dshRemoteLoginTabs>button.isActive::after { content:""; position:absolute; inset:auto 0 0; height:2px; background:var(--dsw-alias-brand-primary) }
      .dshRemoteLoginTabs>button:focus-visible { outline-offset:-2px }
      .dshRemoteLoginTabs>button:active:not(:disabled) { background:var(--dsw-alias-interactive-bg-hover) }
    `,
    '.dshRemoteSettingsServer{width:100%;flex:initial!important;margin:0 0 16px!important}.dshRemoteSettingsServer>label{flex:0 0 auto;font-size:13px}.dshRemotePairingInstructions,.dshRemotePairing .dshRemoteError{white-space:pre-line}',
    `
      .dshRemoteServiceAddress { display:flex; align-items:center; justify-content:center; gap:6px; min-height:36px; margin-top:6px; font-size:12px; color:var(--dsw-alias-label-secondary) }
      .dshRemoteServiceAddress>span { flex:none; max-width:50% }
      .dshRemoteServiceAddress>a { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:inherit; text-decoration:none }
      .dshRemoteServiceAddress>a:hover { color:var(--dsw-alias-label-primary); text-decoration:underline }
      .dshRemoteServiceAddressEdit { display:inline-flex; flex:none; align-items:center; justify-content:center; width:32px; height:32px; padding:4px; border:0; border-radius:6px; background:transparent; color:inherit; cursor:pointer }
      .dshRemoteServiceAddressEdit:hover:not(:disabled), .dshRemoteLoginServer button:hover:not(:disabled) { background:var(--dsw-alias-interactive-bg-hover); color:var(--dsw-alias-label-primary) }
      .dshRemoteServiceAddress:has(form) { flex-wrap:wrap; justify-content:flex-start }
      .dshRemoteServiceAddress:has(form)>span { max-width:100% }
      .dshRemoteLoginServer { display:flex; flex-wrap:wrap; gap:6px; width:100%; margin:0 }
      .dshRemoteLoginServer>input, .dshRemoteLoginServer>button { box-sizing:border-box; min-width:0; max-width:100%; min-height:36px; border:1px solid var(--dsw-alias-border-l2); border-radius:8px; background:var(--dsw-alias-bg-layer-3); color:var(--dsw-alias-label-primary); padding:6px 10px; font:inherit; font-size:13px; line-height:1.5 }
      .dshRemoteLoginServer>input { flex:1 1 180px }
      .dshRemoteLoginServer>button { cursor:pointer; white-space:normal }
    `,
    `.dshRemoteAccountFooter, .dshRemoteAccountActions {
      display: flex; flex-wrap: wrap; align-items: center; gap: 6px 16px; overflow-wrap: anywhere;
    }
    .dshRemoteAccountFooter {
      border-top: 1px solid var(--dsw-alias-border-l2); padding-top: 12px;
      color: var(--dsw-alias-label-secondary); font-size: 13px; line-height: 1.5;
    }
    .dshRemoteHostLoading { display: inline-flex; align-items: center; }
    .dshRemoteHostLoading[aria-hidden=true] { visibility: hidden; }
    .dshRemoteAccountFooter button, .dshRemoteAccountFooter a { padding-block: 6px; }
    .dshRemoteAccountSettings, .dshRemoteAccountExit { border: 0; background: transparent; cursor: pointer; padding-inline: 0; }
    .dshRemoteAccountFooter :is(.dshRemoteAccountSettings,.dshRemoteAccountExit):hover:not(:disabled) {
      color: var(--dsw-alias-label-primary); text-decoration: underline; text-underline-offset: 3px;
    }
    .dshRemoteAccountExit:disabled { opacity: .5; cursor: default; }
    .dshRemoteAccountActions { margin-inline-start: auto; justify-content: flex-end; }
    .dshRemoteAccountPlan { display: inline-block; color: var(--dsw-alias-label-primary); text-underline-offset: 3px; }
    .dshRemoteAccountPlan:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
    @media(max-width:760px) { .dshRemoteAccountPlanCopy { display: none; } }`,
    '.dshRemoteLocalLink{align-self:flex-start;border:0;background:transparent;color:var(--dsw-alias-label-secondary);padding:4px 0;cursor:pointer}.dshRemoteLocalLink:hover{color:var(--dsw-alias-label-primary)}',
    '@keyframes dshRemotePageIn{from{opacity:0;transform:translateY(6px) scale(.99)}to{opacity:1;transform:none}}@media(prefers-reduced-motion:reduce){.dshRemotePage{animation:none}}@media(max-width:620px){.dshRemoteBackdrop{padding:12px}.dshRemotePage{max-height:calc(100vh - 24px)}.dshRemotePageHeader{gap:8px;padding:12px 16px}.dshRemotePage.hasSelectedHost .dshRemotePageBack{max-width:112px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.dshRemoteSectionHeading{align-items:flex-start;flex-direction:column;gap:8px}.dshRemoteWorkspaceHeading{align-items:center;flex-direction:row}.dshRemoteSectionActions{width:100%;justify-content:space-between}.dshRemotePageBody{padding:20px 16px}.dshRemoteOpenBar{align-items:flex-end}.dshRemotePathBar input,.dshRemoteOpenBar>button{min-height:48px}}',
    '.dshRemoteDialog{width:min(460px,100%);max-height:80vh;overflow:auto;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);border:1px solid var(--dsw-alias-border-l2);border-radius:14px;padding:18px;display:grid;gap:12px;box-shadow:var(--dsw-shadow-lv2)}',
    '.dshRemoteDialog button,.dshRemoteDialog input{font:inherit;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;padding:9px 10px;background:transparent;color:inherit}',
    '.dshRemoteDialog button:not(:disabled){cursor:pointer}.dshRemoteDialog button:disabled{opacity:.5}',
    '.dshRemoteHeader{display:flex;align-items:center;justify-content:space-between}.dshRemoteHeader button{border:0;font-size:22px;padding:0 6px}',
    '.dshRemoteDevices{display:grid;gap:8px}.dshRemoteDevices p{margin:4px 0;color:var(--dsw-alias-label-secondary)}',
    '.dshRemoteError{margin:0;color:var(--dsw-alias-state-error-primary)}',
    '.dshRemoteHostAccount{display:grid;gap:8px;border-top:1px solid var(--dsw-alias-border-l3);padding-top:12px}.dshRemoteHostAccount p{margin:0;color:var(--dsw-alias-label-secondary);font-size:13px}',
    `
      .dshRemoteLogin { display:flex; flex-wrap:wrap; gap:8px; min-width:0 }
      .dshRemoteLogin>input, .dshRemoteLogin>button { box-sizing:border-box; min-width:0; min-height:36px; padding:6px 10px; border:1px solid var(--dsw-alias-border-l2); border-radius:8px; font:inherit; font-size:13px; color:inherit; background:var(--dsw-alias-bg-layer-3) }
      .dshRemoteLogin>input { flex:1 1 180px }
      .dshRemoteLogin>button { flex:1 1 100%; cursor:pointer }
      .dshRemoteLogin>button:hover:not(:disabled) { background:var(--dsw-alias-interactive-bg-hover) }
      .dshRemoteLogin>:disabled { opacity:.5; cursor:default }
      .dshRemoteLogin>:focus-visible { outline:2px solid var(--dsw-alias-brand-primary); outline-offset:2px }
    `,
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
      .dshRemotePairing { display:flex; flex-direction:column; align-items:center; gap:14px; text-align:center; color:var(--dsw-alias-label-primary) }
      .dshRemotePairing p { margin:0; font-size:13px; line-height:1.5 }
      .dshRemotePairingInstructionPrimary { font-size:14px; font-weight:500 }
      .dshRemotePairingInstructionSecondary, .dshRemotePairingCountdown, .dshRemotePairingIdentity code, .dshRemotePairingCodeWarning { color:var(--dsw-alias-label-secondary) }
      .dshRemotePairingHeading { display:flex; flex-wrap:wrap; justify-content:center; align-items:baseline; gap:6px 12px }
      .dshRemotePairingCountdown { font-variant-numeric:tabular-nums; font-size:13px; line-height:1.5 }
      .dshRemotePairingQrActions, .dshRemotePairingActions, .dshRemotePairingCodeActions { display:flex; align-items:center; justify-content:center; flex-wrap:wrap; gap:8px }
      .dshRemotePairingQrActions { gap:6px 16px }
      .dshRemotePairingActions:empty { display:none }
      .dshRemotePairingIdentity code { display:inline-block; margin-top:4px; font-size:12px; overflow-wrap:anywhere; white-space:normal }
      .dshRemotePairingCodeForm { display:grid; grid-template-columns:minmax(0,1fr); gap:12px; width:100%; margin:0 }
      .dshRemotePairingCodeForm>label { display:grid; justify-items:center; gap:6px }
      .dshRemotePairingCodeForm input { box-sizing:border-box; width:min(240px,100%); min-width:0; height:44px; padding:8px 12px; border:1px solid var(--dsw-alias-border-l2); border-radius:8px; color:inherit; background:var(--dsw-alias-bg-layer-3); text-align:center; font-size:20px; letter-spacing:.15em }
      .dshRemotePairing .dshRemotePairingCodeWarning { font-size:12px; line-height:1.6 }
    `,


    '.dshRemoteHostControls{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:24px;border-top:1px solid var(--dsw-alias-border-l2)}.dshRemoteHostControls>.dshRemoteAuthorizationSetting{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:start;gap:12px;border-top:0}.dshRemoteHostControls>.dshRemoteAuthorizationSetting>input{margin-top:2px}.dshRemoteHostControls>.dshRemoteAuthorizationSetting:last-child{justify-self:end;max-width:100%}',
    '.dshRemoteAuthorizationSetting{border-top:1px solid var(--dsw-alias-border-l2);display:flex;align-items:center;justify-content:space-between;gap:24px;padding:14px 0}.dshRemoteAuthorizationSetting>div:first-child{min-width:0;flex:1}.dshRemoteAuthorizationSetting strong{font-size:13px;font-weight:500;line-height:1.45;color:var(--dsw-alias-label-primary)}.dshRemoteAuthorizationSetting p{margin:4px 0 0;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:1.45}.dshRemoteAuthorizationSetting>input,.dshRemoteDebugLogControls>input,.dshRemoteSwitch{appearance:none;box-sizing:border-box;position:relative;width:38px;height:22px;flex:0 0 auto;margin:0;border:1px solid var(--dsw-alias-label-secondary);border-radius:999px;background:var(--dsw-alias-bg-layer-3);cursor:pointer;box-shadow:inset 0 0 0 1px var(--dsw-alias-border-l2);transition:background .16s ease-out,border-color .16s ease-out,box-shadow .16s ease-out}.dshRemoteAuthorizationSetting>input::after,.dshRemoteDebugLogControls>input::after,.dshRemoteSwitch::after{content:"";position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:50%;background:var(--dsw-alias-label-secondary);transition:transform .16s ease-out,background .16s ease-out}.dshRemoteAuthorizationSetting>input:checked,.dshRemoteDebugLogControls>input:checked,.dshRemoteSwitch:checked{border-color:var(--dsw-alias-state-success-primary);background:var(--dsw-alias-state-success-primary);box-shadow:none}.dshRemoteAuthorizationSetting>input:checked::after,.dshRemoteDebugLogControls>input:checked::after,.dshRemoteSwitch:checked::after{transform:translateX(16px);background:var(--dsw-alias-bg-layer-1)}.dshRemoteAuthorizationSetting>input:focus-visible,.dshRemoteDebugLogControls>input:focus-visible,.dshRemoteSwitch:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}.dshRemoteAuthorizationSetting>input:disabled,.dshRemoteDebugLogControls>input:disabled,.dshRemoteSwitch:disabled{opacity:.45;cursor:default}@media(prefers-reduced-motion:reduce){.dshRemoteAuthorizationSetting>input,.dshRemoteAuthorizationSetting>input::after,.dshRemoteDebugLogControls>input,.dshRemoteDebugLogControls>input::after,.dshRemoteSwitch,.dshRemoteSwitch::after{transition:none}}',
    '.dshRemoteAssociation{min-width:0;flex:1;display:grid;grid-template-columns:repeat(2,minmax(0,1fr));align-items:baseline;column-gap:20px;row-gap:4px}.dshRemoteAssociation>span{grid-column:1;grid-row:1;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:1.45}.dshRemoteAssociation strong{grid-column:1;grid-row:2;min-width:0;color:var(--dsw-alias-label-primary);font-size:14px;font-weight:600;line-height:1.45;overflow-wrap:anywhere}.dshRemoteAssociation p{grid-column:2;grid-row:2;color:var(--dsw-alias-label-tertiary);margin:0;font-size:12px;line-height:1.45;overflow-wrap:anywhere}',
    '.dshRemoteConnection{border-top:1px solid var(--dsw-alias-border-l2);display:flex;align-items:center;justify-content:space-between;gap:16px;padding:14px 0}.dshRemoteConnectionSummary{min-width:0;display:flex;flex-direction:column;gap:4px}.dshRemoteConnectionSummary>span{color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:1.45}.dshRemoteConnectionSummary strong{display:flex;align-items:center;gap:7px;color:var(--dsw-alias-label-primary);font-size:13.5px;font-weight:500;line-height:1.45}.dshRemoteConnectionSummary p,.dshRemoteConnectionIssue{color:var(--dsw-alias-label-tertiary);margin:0;font-size:12px;line-height:1.45}.dshRemoteConnectionDot{width:8px;height:8px;flex:0 0 auto;border-radius:999px;background:var(--dsw-alias-label-tertiary)}.dshRemoteConnectionDot.isOnline{background:var(--dsw-alias-state-success-primary)}.dshRemoteConnectionDot.isReconnecting{background:var(--dsw-alias-state-warn-primary)}.dshRemoteConnectionDot.isOffline{background:var(--dsw-alias-state-error-primary)}.dshRemoteConnectionIssue{color:var(--dsw-alias-state-error-primary);padding:0 0 12px}.dshRemoteReconnect,.dshRemoteAuthorizationSetting>.dshRemoteDiscard{appearance:none;box-sizing:border-box;flex:0 0 auto;display:inline-flex;align-items:center;justify-content:center;font:inherit;cursor:pointer;border:1px solid var(--dsw-alias-border-l2);border-radius:7px;background:transparent;color:var(--dsw-alias-label-secondary);min-height:30px;padding:0 12px;font-size:12px;font-weight:500;line-height:1;white-space:nowrap;transition:color .15s,border-color .15s,background .15s}.dshRemoteReconnect:hover:not(:disabled),.dshRemoteAuthorizationSetting>.dshRemoteDiscard:hover:not(:disabled){color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-label-dimmed);background:var(--dsw-alias-interactive-bg-hover)}.dshRemoteReconnect:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}.dshRemoteReconnect:disabled{opacity:.4;cursor:default}',
    '.dshRemoteSettingsFooter{border-top:1px solid var(--dsw-alias-border-l2);display:flex;justify-content:flex-end;align-items:center;gap:12px;padding:14px 0 4px}.dshRemoteSettingsFooter .dshRemoteError,.dshRemoteNotice{min-width:0;flex:1;margin:0;font-size:12px;line-height:1.5}.dshRemoteNotice{color:var(--dsw-alias-label-tertiary)}.dshRemoteDiscard,.dshRemoteSave{appearance:none;box-sizing:border-box;font:inherit;cursor:pointer;border:1px solid transparent;border-radius:7px;padding:5px 14px;font-size:12.5px;font-weight:500;line-height:1.5;transition:color .15s,border-color .15s,background .15s}.dshRemoteDiscard{border-color:var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary);background:transparent}.dshRemoteDiscard:hover:not(:disabled){color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-label-dimmed);background:var(--dsw-alias-interactive-bg-hover)}.dshRemoteSave{background:var(--dsw-alias-label-primary);color:var(--dsw-alias-bg-layer-3)}.dshRemoteDiscard:disabled,.dshRemoteSave:disabled{opacity:.4;cursor:default}.dshRemoteDiscard:focus-visible,.dshRemoteSave:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}',
    '.dshRemoteDebugLogGroup{border-top:1px solid var(--dsw-alias-border-l2);padding:14px 0}.dshRemoteDevelopmentSettings>.dshRemoteDebugLogGroup:first-child{border-top:0}.dshRemoteError+.dshRemoteDevelopmentSettings>.dshRemoteDebugLogGroup:first-child{border-top:1px solid var(--dsw-alias-border-l2)}.dshRemoteDebugLogHeader{display:flex;align-items:center;justify-content:space-between;gap:24px}.dshRemoteDebugLogTrigger{appearance:none;border:0;border-radius:6px;background:transparent;padding:0;margin:0;text-align:left;color:inherit;font:inherit;cursor:pointer;min-width:0;flex:1;white-space:normal}.dshRemoteDebugLogTrigger:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:4px;border-radius:6px}.dshRemoteDebugLogTitleRow{display:flex;align-items:center;gap:10px;flex-wrap:wrap}.dshRemoteDebugLogTitleRow strong{font-size:13px;font-weight:500;line-height:1.45;color:var(--dsw-alias-label-primary)}.dshRemoteDebugLogTrigger p{margin:4px 0 0;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:1.45;white-space:normal}.dshRemoteDebugLogLevelBadge{display:inline-flex;align-items:center;gap:5px;font-size:11.5px;font-weight:500;line-height:1.45;color:var(--dsw-alias-label-tertiary)}.dshRemoteDebugLogLevelBadge::before{content:"";width:5px;height:5px;border-radius:50%;background:var(--dsw-alias-label-dimmed);flex:0 0 auto}.dshRemoteDebugLogLevelBadge.isDebug{color:var(--dsw-alias-label-secondary)}.dshRemoteDebugLogLevelBadge.isDebug::before{background:var(--dsw-alias-state-success-primary)}.dshRemoteDebugLogControls{display:flex;align-items:center;gap:10px;flex:0 0 auto}',
    '.dshRemoteLogToggleBtn,.dshRemoteLogActionBtn,.dshRemoteLogFilterBtn{appearance:none;box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;gap:4px;font:inherit;cursor:pointer;border:1px solid var(--dsw-alias-border-l2);border-radius:7px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);min-height:28px;padding:0 10px;font-size:12px;font-weight:500;line-height:1;white-space:nowrap;transition:color .14s,border-color .14s,background .14s}.dshRemoteLogToggleBtn{border-color:transparent;background:transparent;padding:0 8px}.dshRemoteLogToggleChevron{flex:0 0 auto;transition:transform .18s ease-out}.dshRemoteLogToggleBtn[aria-expanded="true"] .dshRemoteLogToggleChevron{transform:rotate(180deg)}.dshRemoteLogToggleBtn:hover:not(:disabled){color:var(--dsw-alias-label-primary);border-color:transparent;background:var(--dsw-alias-interactive-bg-hover)}.dshRemoteLogActionBtn:hover:not(:disabled),.dshRemoteLogFilterBtn:hover:not(:disabled){color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-label-dimmed);background:var(--dsw-alias-interactive-bg-hover)}.dshRemoteLogToggleBtn:disabled,.dshRemoteLogActionBtn:disabled,.dshRemoteLogFilterBtn:disabled{opacity:.45;cursor:default}.dshRemoteLogFilterBtn.isActive{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-3);border-color:var(--dsw-alias-label-secondary);font-weight:500}.dshRemoteLogDrawer{margin-top:12px;padding:12px;border:1px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-layer-1));display:flex;flex-direction:column;gap:8px}.dshRemoteLogToolbar{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}.dshRemoteLogFilterGroup,.dshRemoteLogActions{display:flex;align-items:center;gap:6px;flex-wrap:wrap}.dshRemoteLogMeta{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;font-size:11px;color:var(--dsw-alias-label-tertiary);line-height:1.4}.dshRemoteLogMeta code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}.dshRemoteLogFallback{color:var(--dsw-alias-state-warn-primary)}.dshRemoteLogViewport{box-sizing:border-box;width:100%;max-height:260px;min-height:120px;overflow:auto;padding:10px 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-3);font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11.5px;line-height:1.55;margin:0;white-space:pre-wrap;overflow-wrap:break-word;word-break:normal}.dshRemoteLogLine{display:block;color:var(--dsw-alias-label-primary);margin-bottom:3px}.dshRemoteLogLine:last-child{margin-bottom:0}.dshRemoteLogLine.isDebug{color:var(--dsw-alias-label-tertiary)}.dshRemoteLogLine.isWarn{color:var(--dsw-alias-state-warn-primary)}.dshRemoteLogLine.isError{color:var(--dsw-alias-state-error-primary)}.dshRemoteLogEmpty{color:var(--dsw-alias-label-tertiary);font-size:12px;margin:0;padding:16px 0;text-align:center}',
    '@media(max-width:620px){.dshRemotePluginCardStatus{display:none}.dshRemoteSettingsTop{gap:10px}.dshRemoteAssociation{grid-template-columns:1fr}.dshRemoteAssociation p{grid-column:1;grid-row:3}.dshRemoteHostIdentity{grid-template-columns:1fr}.dshRemoteConnection{align-items:flex-start}.dshRemoteReconnect{min-height:36px}.dshRemoteAcpList{padding-left:8px}.dshRemoteAcpRowMain{column-gap:10px}.dshRemoteAcpAddInputs{grid-template-columns:1fr}.dshRemoteAcpAddInputs button{min-height:36px}}',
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

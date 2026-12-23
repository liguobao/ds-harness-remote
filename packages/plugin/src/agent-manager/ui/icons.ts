import type { ClientReact } from '../../client/types.js'
import type { ToolSemanticKind } from '../events.js'

export function createIcons(React: ClientReact) {
  const h = React.createElement
  const svg = (paths: string[], size = 14, viewBox = '0 0 24 24', extra?: Record<string, unknown>) =>
    h('svg', {
      width: size,
      height: size,
      viewBox,
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.55,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
      style: { flex: '0 0 auto' },
      ...extra,
    }, ...paths.map((d, idx) => h('path', { key: idx, d })))

  return {
    refresh: (size = 14) => svg(['M21 12a9 9 0 1 1-2.64-6.36', 'M21 3v6h-6'], size),
    external: (size = 13) => svg(['M15 3h6v6', 'M10 14L21 3', 'M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6'], size),
    send: (size = 13) => svg(['M12 19V5', 'M5 12l7-7 7 7'], size),
    queueAdd: (size = 14) => svg(['M4 6h11', 'M4 11h11', 'M4 16h7', 'M17 13v6', 'M14 16h6'], size),
    stop: (size = 12) => h('svg', {
      width: size, height: size, viewBox: '0 0 24 24', fill: 'currentColor', 'aria-hidden': 'true',
      style: { flex: '0 0 auto' },
    }, h('rect', { x: 6, y: 6, width: 12, height: 12, rx: 2 })),
    search: (size = 13) => svg(['M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16z', 'M21 21l-4.35-4.35'], size),
    plus: (size = 13) => svg(['M12 5v14', 'M5 12h14'], size),
    close: (size = 13) => svg(['M18 6L6 18', 'M6 6l12 12'], size),
    check: (size = 13) => svg(['M20 6L9 17l-5-5'], size),
    copy: (size = 12) => h('svg', {
      width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
      strokeWidth: 1.55, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true',
      style: { flex: '0 0 auto' },
    }, h('rect', { x: 9, y: 9, width: 13, height: 13, rx: 2 }), h('path', { d: 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1' })),
    chevronLeft: (size = 12) => svg(['M15 18l-6-6 6-6'], size),
    chevronRight: (size = 12) => svg(['M9 18l6-6-6-6'], size),
    chevronDown: (size = 12) => svg(['M6 9l6 6 6-6'], size),
    more: (size = 14) => h('svg', {
      width: size, height: size, viewBox: '0 0 24 24', fill: 'currentColor', 'aria-hidden': 'true',
      style: { flex: '0 0 auto' },
    },
    h('circle', { cx: 5, cy: 12, r: 1.5 }),
    h('circle', { cx: 12, cy: 12, r: 1.5 }),
    h('circle', { cx: 19, cy: 12, r: 1.5 })),
    star: (size = 13, filled = false) => h('svg', {
      width: size, height: size, viewBox: '0 0 24 24',
      fill: filled ? 'currentColor' : 'none', stroke: 'currentColor',
      strokeWidth: 1.55, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true',
      style: { flex: '0 0 auto' },
    }, h('path', { d: 'M12 2l3.09 6.26L22 9.27l-5 4.87L18.18 22 12 18.27 5.82 22 7 14.14l-5-4.87 6.91-1.01z' })),
    bell: (size = 13, filled = false) => h('svg', {
      width: size, height: size, viewBox: '0 0 24 24',
      fill: filled ? 'currentColor' : 'none', stroke: 'currentColor',
      strokeWidth: 1.55, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true',
      style: { flex: '0 0 auto' },
    },
    h('path', { d: 'M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9' }),
    h('path', { d: 'M13.73 21a2 2 0 0 1-3.46 0' })),
    trash: (size = 13) => svg(['M3 6h18', 'M8 6V4h8v2', 'M19 6l-1 14H6L5 6'], size),
    edit: (size = 12) => svg(['M12 20h9', 'M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z'], size),
    pin: (size = 12) => svg(['M12 17v5', 'M9 3h6l-1 7 3 3H7l3-3z'], size),
    archive: (size = 12) => svg(['M21 8v13H3V8', 'M1 3h22v5H1z', 'M10 12h4'], size),
    fork: (size = 12) => svg(['M6 3v12', 'M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6z', 'M6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6z', 'M18 9a9 9 0 0 1-9 9'], size),
    folder: (size = 13) => svg(['M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z'], size),
    paperclip: (size = 13) => svg(['M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48'], size),
    arrowDown: (size = 13) => svg(['M12 5v14', 'M5 12l7 7 7-7'], size),
    settings: (size = 13) => svg([
      'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z',
      'M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z',
    ], size),
    panelLeftClose: (size = 14) => h('svg', {
      width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
      strokeWidth: 1.55, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true',
      style: { flex: '0 0 auto' },
    }, h('rect', { x: 3, y: 3, width: 18, height: 18, rx: 3 }), h('path', { d: 'M9 3v18' }), h('path', { d: 'M15 9l-3 3 3 3' })),
    panelLeftOpen: (size = 14) => h('svg', {
      width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
      strokeWidth: 1.55, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true',
      style: { flex: '0 0 auto' },
    }, h('rect', { x: 3, y: 3, width: 18, height: 18, rx: 3 }), h('path', { d: 'M9 3v18' }), h('path', { d: 'M13 9l3 3-3 3' })),
    alert: (size = 14) => svg(['M12 9v4', 'M12 17h.01', 'M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z'], size),
    shield: (size = 12) => svg(['M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z'], size),
    lock: (size = 12) => h('svg', {
      width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
      strokeWidth: 1.55, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true',
      style: { flex: '0 0 auto' },
    }, h('rect', { x: 3, y: 11, width: 18, height: 11, rx: 2 }), h('path', { d: 'M7 11V7a5 5 0 0 1 10 0v4' })),
    spark: (size = 12) => svg(['M12 3l1.9 5.8L20 11l-6.1 2.2L12 19l-1.9-5.8L4 11l6.1-2.2z'], size),
    terminal: (size = 14) => h('svg', {
      width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
      strokeWidth: 1.55, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true',
      style: { flex: '0 0 auto' },
    }, h('rect', { x: 3, y: 4, width: 18, height: 15, rx: 3 }), h('path', { d: 'M7.5 9.5l3 2.5-3 2.5m5 0h3.5' })),
    command: (size = 12) => svg(['M18 3a3 3 0 0 0-3 3v12a3 3 0 0 0 3 3 3 3 0 0 0 3-3 3 3 0 0 0-3-3H6a3 3 0 0 0-3 3 3 3 0 0 0 3 3 3 3 0 0 0 3-3V6a3 3 0 0 0-3-3 3 3 0 0 0-3 3 3 3 0 0 0 3 3h12a3 3 0 0 0 3-3 3 3 0 0 0-3-3z'], size),
    slash: (size = 12) => svg(['M17 4L7 20'], size),
    fileText: (size = 12) => svg(['M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z', 'M14 2v6h6', 'M8 13h8', 'M8 17h6'], size),
    fileEdit: (size = 12) => svg(['M12 20h9', 'M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z'], size),
    filePlus: (size = 12) => svg(['M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z', 'M14 2v6h6', 'M12 18v-6', 'M9 15h6'], size),
    globe: (size = 12) => h('svg', {
      width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
      strokeWidth: 1.55, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true',
      style: { flex: '0 0 auto' },
    }, h('circle', { cx: 12, cy: 12, r: 10 }), h('path', { d: 'M2 12h20' }), h('path', { d: 'M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z' })),
    checklist: (size = 12) => svg(['M9 11l3 3L22 4', 'M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11'], size),
    layers: (size = 12) => svg(['M12 2L2 7l10 5 10-5-10-5z', 'M2 17l10 5 10-5', 'M2 12l10 5 10-5'], size),
    plug: (size = 12) => svg(['M12 22v-5', 'M9 8V2', 'M15 8V2', 'M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8z'], size),
    wrench: (size = 12) => svg(['M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z'], size),
    gitBranch: (size = 13) => svg(['M6 3v12', 'M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6z', 'M6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6z', 'M18 9a9 9 0 0 1-9 9'], size),
    folderTree: (size = 13) => svg(['M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z', 'M9 12h6', 'M9 16h4'], size),
    download: (size = 12) => svg(['M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4', 'M7 10l5 5 5-5', 'M12 15V3'], size),
    quote: (size = 12) => svg(['M3 21c3 0 7-1 7-8V5c0-1.25-.75-2-2-2H4c-1.25 0-2 .75-2 2v6c0 1.25.75 2 2 2h2c0 2-1 3-3 4', 'M14 21c3 0 7-1 7-8V5c0-1.25-.75-2-2-2h-4c-1.25 0-2 .75-2 2v6c0 1.25.75 2 2 2h2c0 2-1 3-3 4'], size),
    listOutline: (size = 13) => svg(['M8 6h13', 'M8 12h13', 'M8 18h13', 'M3 6h.01', 'M3 12h.01', 'M3 18h.01'], size),
    chevronUp: (size = 12) => svg(['M18 15l-6-6-6 6'], size),
    restore: (size = 12) => svg(['M3 12a9 9 0 1 0 3-6.7L3 8', 'M3 3v5h5'], size),
    toolIcon(kind: ToolSemanticKind, size = 12) {
      switch (kind) {
        case 'read': return this.fileText(size)
        case 'edit': return this.fileEdit(size)
        case 'write': return this.filePlus(size)
        case 'bash': return this.terminal(size)
        case 'search': return this.search(size)
        case 'web': return this.globe(size)
        case 'todo': return this.checklist(size)
        case 'task': return this.layers(size)
        case 'mcp': return this.plug(size)
        default: return this.wrench(size)
      }
    },
  }
}

export type IconSet = ReturnType<typeof createIcons>

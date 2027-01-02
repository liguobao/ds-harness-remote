import type { Translate } from '../client-locale.js'
import type { HiveChange, HiveRoomView } from '../hive/settings.js'
import type { ClientReact } from './types.js'

type HiveMember = HiveRoomView['members'][number]

function memberName(agent: HiveMember) {
  return agent.label.toLowerCase() === agent.seat.toLowerCase() ? agent.label : `${agent.label} (${agent.seat})`
}

export function createHiveRoomList(React: ClientReact) {
  const h = React.createElement
  return function HiveRoomList({ control, disabled, t, hostName, chevron }: {
    control: <T>(endpoint: string, payload?: unknown) => Promise<T>
    disabled: boolean
    t: Translate
    hostName?: string
    chevron: unknown
  }) {
    const [rooms, setRooms] = React.useState<HiveRoomView[]>([])
    const [pending, setPending] = React.useState(true)
    const [failed, setFailed] = React.useState(false)

    const load = async (target?: HiveChange) => {
      setPending(true)
      setFailed(false)
      try {
        const endpoint = !target ? 'settings.hive.list' : target.kind === 'mode' ? 'settings.hive.mode' : 'settings.hive.remove'
        setRooms(await control<HiveRoomView[]>(endpoint, target))
      } catch {
        setRooms([])
        setFailed(true)
      } finally {
        setPending(false)
      }
    }
    const loadRef = React.useRef(load)
    loadRef.current = load
    React.useEffect(() => { void loadRef.current() }, [])

    const hostLabel = (agent: HiveMember) => {
      const externalName = agent.hostName === 'Remote' ? undefined : agent.hostName
      const name = agent.external ? externalName || agent.hostId : hostName
      const title = agent.external && externalName ? `${externalName} · ${agent.hostId}` : name
      return h('bdi', { className: 'dshRemoteAcpImplementation', title }, name || '—')
    }

    const modePicker = (room: HiveRoomView, agent: HiveMember) => {
      const label = (id: string) => {
        if (id === 'full-access') return t('hiveFullAccess')
        if (id === 'bypassPermissions') return t('hiveBypass')
        if (id === 'auto') return t('hiveAuto')
        if (id === 'default') return t('hiveDefault')
        return agent.options.find(option => option.id === id)?.label ?? id
      }
      const current = agent.mode ?? ''
      const display = current ? label(current) : agent.external ? t('hiveRemote') : '—'
      if (agent.external || !agent.options.some(option => option.id !== current)) {
        return h('span', { className: 'dshRemoteHiveModeText', title: display }, display)
      }
      const select = h('select', {
        value: current, disabled: disabled || pending,
        'aria-label': `${memberName(agent)} · ${t('hiveMode')}`,
        onChange: (event: Event) => {
          const mode = (event.target as HTMLSelectElement).value
          if (mode === current || !agent.options.some(option => option.id === mode)) return
          if ((mode === 'full-access' || mode === 'bypassPermissions')
            && !window.confirm(t(mode === 'full-access' ? 'hiveFullConfirm' : 'hiveBypassConfirm',
              { title: room.title, name: memberName(agent) }))) return
          void load({ kind: 'mode', node: room.node, room: room.room, revision: room.revision,
            seat: agent.seat, previous: agent.mode ?? null, mode })
        },
      },
        agent.options.some(option => option.id === current) ? null : h('option', { value: current, disabled: true }, display),
        agent.options.map(option => h('option', { key: option.id, value: option.id }, label(option.id))))
      return h('span', { className: 'dshRemoteModelSharePicker', title: `${t('hiveMode')} · ${display}` },
        select, h('span', { className: 'dshRemoteHiveModeText', 'aria-hidden': true }, display), chevron)
    }

    const removeButton = (room: HiveRoomView, agent?: HiveMember) => {
      const { node, room: id, revision, title } = room
      const name = agent ? memberName(agent) : title
      const label = t(agent ? 'removeAcp' : 'hiveDelete')
      return h('button', {
        type: 'button', className: 'dshRemoteAcpRemoveBtn', disabled: disabled || pending,
        'aria-label': `${label} · ${name}`,
        onClick: () => {
          if (!window.confirm(t(agent ? 'hiveRemoveConfirm' : 'hiveDeleteConfirm', { title, name }))) return
          void load(agent
            ? { node, room: id, revision, kind: 'member', seat: agent.seat }
            : { node, room: id, revision, kind: 'room' })
        },
      }, label)
    }

    return h('div', { className: 'dshRemoteRpcAccess dshRemoteHiveList', 'aria-busy': pending },
      h('div', { className: 'dshRemoteHiveToolbar' },
        h('p', null, t('hiveList'), pending || failed ? null : ` · ${rooms.length}`),
        h('button', {
          type: 'button', className: 'dshRemoteAcpActionBtn', disabled: pending, onClick: () => void load(),
        }, t('refreshRemoteShort'))),
      failed ? h('p', { role: 'alert', className: 'dshRemoteError' }, t('hiveFailure'))
        : !rooms.length ? h('p', { role: 'status' }, t(pending ? 'hiveLoading' : 'hiveEmpty'))
        : rooms.map(room => h('div', {
          className: 'dshRemoteAgentList', key: room.node + '/' + room.room,
          role: 'group', 'aria-label': room.title,
        },
          h('div', { className: 'dshRemoteHiveHeader' },
            h('div', { className: 'dshRemoteHiveTitle' },
              h('strong', { className: 'dshRemoteAcpName', title: room.title }, room.title),
              h('span', { className: 'dshRemoteAcpCountText' }, t('hiveMembers', { count: room.members.length }))),
            removeButton(room)),
          room.members.map(agent => h('div', { className: 'dshRemoteHiveRow', key: agent.seat },
            h('div', { className: 'dshRemoteRpcMethods dshRemoteHiveAgent' },
              h('div', { className: 'dshRemoteHiveIdentity' },
                h('strong', { className: 'dshRemoteAcpName', title: memberName(agent) }, memberName(agent)),
                hostLabel(agent)),
              modePicker(room, agent)),
            removeButton(room, agent))))))
  }
}

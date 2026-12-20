import type { Translate } from '../client-locale.js'
import type { HiveRemoval, HiveRoomView } from '../hive/settings.js'
import type { ClientReact } from './types.js'

type HiveMember = HiveRoomView['members'][number]

function memberName(agent: HiveMember) {
  return agent.label.toLowerCase() === agent.seat.toLowerCase() ? agent.label : `${agent.label} (${agent.seat})`
}

export function createHiveRoomList(React: ClientReact) {
  const h = React.createElement
  return function HiveRoomList({ control, disabled, t }: {
    control: <T>(endpoint: string, payload?: unknown) => Promise<T>
    disabled: boolean
    t: Translate
  }) {
    const [rooms, setRooms] = React.useState<HiveRoomView[]>([])
    const [pending, setPending] = React.useState(true)
    const [failed, setFailed] = React.useState(false)

    const load = async (target?: HiveRemoval) => {
      setPending(true)
      setFailed(false)
      try {
        setRooms(await control<HiveRoomView[]>(target ? 'settings.hive.remove' : 'settings.hive.list', target))
      } catch {
        setRooms([])
        setFailed(true)
      } finally {
        setPending(false)
      }
    }
    React.useEffect(() => { void load() }, [])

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

    return h('div', { className: 'dshRemoteRpcAccess', 'aria-busy': pending },
      h('div', { className: 'dshRemoteRpcFooter' },
        h('p', null, t('hiveList'), pending || failed ? null : ` · ${rooms.length}`),
        h('button', {
          type: 'button', className: 'dshRemoteAcpActionBtn', disabled: pending, onClick: () => void load(),
        }, t('refreshRemoteShort'))),
      failed ? h('p', { role: 'alert', className: 'dshRemoteError' }, t('hiveFailure'))
        : !rooms.length ? h('p', { role: 'status' }, t(pending ? 'hiveLoading' : 'hiveEmpty'))
        : rooms.map(room => h('div', { className: 'dshRemoteAgentList', key: room.node + '/' + room.room },
          h('div', { className: 'dshRemoteRpcRow' },
            h('div', { className: 'dshRemoteAcpRowInfo' },
              h('strong', { className: 'dshRemoteAcpName', title: room.title }, room.title),
              h('span', { className: 'dshRemoteAcpCountText' }, room.members.length)),
            removeButton(room)),
          room.members.map(agent => h('div', { className: 'dshRemoteRpcRow', key: agent.seat },
            h('div', { className: 'dshRemoteRpcMethods dshRemoteHiveAgent' },
              h('strong', { title: agent.backend }, memberName(agent)),
              h('span', null, t(agent.external ? 'hiveExternal' : 'local')),
              h('span', null, t('hiveBackend'), ' ', agent.backend),
              h('span', null, t('hiveMode'), ' ', agent.mode ?? '—')),
            removeButton(room, agent))))))
  }
}

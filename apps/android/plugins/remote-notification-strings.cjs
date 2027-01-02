const fs = require('node:fs')
const path = require('node:path')

const stringLocales = {
  'values': {
    ask_agent_process_text: 'Ask Agent',
    expand_selection_action: 'Select lines',
    live_task_time_just_now: 'Just now',
    live_task_time_minutes_ago: '%1$d min ago',
    live_task_time_hours_ago: '%1$d hr ago',
    live_task_time_days_ago: '%1$d d ago',
    remote_status_connected_named: 'Connected to %1$s',
    remote_status_connected: 'Remote host connected',
    remote_status_reconnecting: 'Reconnecting to remote host',
    remote_status_connecting: 'Connecting to remote host',
    live_task_status_running: 'Running',
    live_task_status_waiting: 'Waiting',
  },
  'values-zh': {
    ask_agent_process_text: '询问智能体',
    expand_selection_action: '跨行选择',
    live_task_time_just_now: '刚刚',
    live_task_time_minutes_ago: '%1$d 分钟前',
    live_task_time_hours_ago: '%1$d 小时前',
    live_task_time_days_ago: '%1$d 天前',
    remote_status_connected_named: '已连接到 %1$s',
    remote_status_connected: '已连接到远程主机',
    remote_status_reconnecting: '正在重新连接远程主机',
    remote_status_connecting: '正在连接远程主机',
    live_task_status_running: '运行中',
    live_task_status_waiting: '待确认',
  },
  'values-zh-rCN': {
    ask_agent_process_text: '询问智能体',
    expand_selection_action: '跨行选择',
    live_task_time_just_now: '刚刚',
    live_task_time_minutes_ago: '%1$d 分钟前',
    live_task_time_hours_ago: '%1$d 小时前',
    live_task_time_days_ago: '%1$d 天前',
    remote_status_connected_named: '已连接到 %1$s',
    remote_status_connected: '已连接到远程主机',
    remote_status_reconnecting: '正在重新连接远程主机',
    remote_status_connecting: '正在连接远程主机',
    live_task_status_running: '运行中',
    live_task_status_waiting: '待确认',
  },
  'values-zh-rTW': {
    ask_agent_process_text: '詢問智慧體',
    expand_selection_action: '跨行選取',
    live_task_time_just_now: '剛剛',
    live_task_time_minutes_ago: '%1$d 分鐘前',
    live_task_time_hours_ago: '%1$d 小時前',
    live_task_time_days_ago: '%1$d 天前',
    remote_status_connected_named: '已連線至 %1$s',
    remote_status_connected: '已連線至遠端主機',
    remote_status_reconnecting: '正在重新連線至遠端主機',
    remote_status_connecting: '正在連線至遠端主機',
    live_task_status_running: '運行中',
    live_task_status_waiting: '待確認',
  },
  'values-zh-rHK': {
    ask_agent_process_text: '詢問智慧體',
    expand_selection_action: '跨行選取',
    live_task_time_just_now: '剛剛',
    live_task_time_minutes_ago: '%1$d 分鐘前',
    live_task_time_hours_ago: '%1$d 小時前',
    live_task_time_days_ago: '%1$d 天前',
    remote_status_connected_named: '已連線至 %1$s',
    remote_status_connected: '已連線至遠端主機',
    remote_status_reconnecting: '正在重新連線至遠端主機',
    remote_status_connecting: '正在連線至遠端主機',
    live_task_status_running: '運行中',
    live_task_status_waiting: '待確認',
  },
  'values-ja': {
    ask_agent_process_text: 'エージェントに質問',
    expand_selection_action: '複数行選択',
    live_task_time_just_now: 'たった今',
    live_task_time_minutes_ago: '%1$d分前',
    live_task_time_hours_ago: '%1$d時間前',
    live_task_time_days_ago: '%1$d日前',
    remote_status_connected_named: '%1$s に接続済み',
    remote_status_connected: 'リモートホストに接続済み',
    remote_status_reconnecting: 'リモートホストに再接続中',
    remote_status_connecting: 'リモートホストに接続中',
    live_task_status_running: '実行中',
    live_task_status_waiting: '確認待ち',
  },
  'values-es': {
    ask_agent_process_text: 'Preguntar al agente',
    expand_selection_action: 'Seleccionar líneas',
    live_task_time_just_now: 'Ahora mismo',
    live_task_time_minutes_ago: 'Hace %1$d min',
    live_task_time_hours_ago: 'Hace %1$d h',
    live_task_time_days_ago: 'Hace %1$d d',
    remote_status_connected_named: 'Conectado a %1$s',
    remote_status_connected: 'Host remoto conectado',
    remote_status_reconnecting: 'Reconectando al host remoto',
    remote_status_connecting: 'Conectando al host remoto',
    live_task_status_running: 'En ejecución',
    live_task_status_waiting: 'Esperando',
  },
  'values-fr': {
    ask_agent_process_text: '"Demander à l\'agent"',
    expand_selection_action: 'Sélection multiligne',
    live_task_time_just_now: '"À l\'instant"',
    live_task_time_minutes_ago: 'Il y a %1$d min',
    live_task_time_hours_ago: 'Il y a %1$d h',
    live_task_time_days_ago: 'Il y a %1$d j',
    remote_status_connected_named: 'Connecté à %1$s',
    remote_status_connected: 'Hôte distant connecté',
    remote_status_reconnecting: 'Reconnexion à l’hôte distant',
    remote_status_connecting: 'Connexion à l’hôte distant',
    live_task_status_running: 'En cours',
    live_task_status_waiting: 'En attente',
  },
  'values-de': {
    ask_agent_process_text: 'Agent fragen',
    expand_selection_action: 'Mehrzeilig wählen',
    live_task_time_just_now: 'Gerade eben',
    live_task_time_minutes_ago: 'Vor %1$d Min.',
    live_task_time_hours_ago: 'Vor %1$d Std.',
    live_task_time_days_ago: 'Vor %1$d T.',
    remote_status_connected_named: 'Mit %1$s verbunden',
    remote_status_connected: 'Remote-Host verbunden',
    remote_status_reconnecting: 'Verbindung zum Remote-Host wird wiederhergestellt',
    remote_status_connecting: 'Verbindung zum Remote-Host wird aufgebaut',
    live_task_status_running: 'Wird ausgeführt',
    live_task_status_waiting: 'Wartend',
  },
  'values-ru': {
    ask_agent_process_text: 'Спросить агента',
    expand_selection_action: 'Выбрать строки',
    live_task_time_just_now: 'Только что',
    live_task_time_minutes_ago: '%1$d мин назад',
    live_task_time_hours_ago: '%1$d ч назад',
    live_task_time_days_ago: '%1$d дн. назад',
    remote_status_connected_named: 'Подключено к %1$s',
    remote_status_connected: 'Подключено к удалённому хосту',
    remote_status_reconnecting: 'Повторное подключение к хосту',
    remote_status_connecting: 'Подключение к хосту',
    live_task_status_running: 'Выполняется',
    live_task_status_waiting: 'Ожидает',
  },
  'values-pt': {
    ask_agent_process_text: 'Perguntar ao agente',
    expand_selection_action: 'Selecionar linhas',
    live_task_time_just_now: 'Agora mesmo',
    live_task_time_minutes_ago: 'Há %1$d min',
    live_task_time_hours_ago: 'Há %1$d h',
    live_task_time_days_ago: 'Há %1$d d',
    remote_status_connected_named: 'Conectado a %1$s',
    remote_status_connected: 'Conectado ao host remoto',
    remote_status_reconnecting: 'Reconectando ao host remoto',
    remote_status_connecting: 'Conectando ao host remoto',
    live_task_status_running: 'Em execução',
    live_task_status_waiting: 'Aguardando',
  },
  'values-uk': {
    ask_agent_process_text: 'Запитати агента',
    expand_selection_action: 'Вибрати рядки',
    live_task_time_just_now: 'Щойно',
    live_task_time_minutes_ago: '%1$d хв тому',
    live_task_time_hours_ago: '%1$d год тому',
    live_task_time_days_ago: '%1$d дн. тому',
    remote_status_connected_named: 'Підключено до %1$s',
    remote_status_connected: 'Підключено до віддаленого хоста',
    remote_status_reconnecting: 'Повторне підключення до хоста',
    remote_status_connecting: 'Підключення до хоста',
    live_task_status_running: 'Виконується',
    live_task_status_waiting: 'Очікує',
  },
  'values-vi': {
    ask_agent_process_text: 'Hỏi tác tử',
    expand_selection_action: 'Chọn dòng',
    live_task_time_just_now: 'Vừa xong',
    live_task_time_minutes_ago: '%1$d phút trước',
    live_task_time_hours_ago: '%1$d giờ trước',
    live_task_time_days_ago: '%1$d ngày trước',
    remote_status_connected_named: 'Đã kết nối với %1$s',
    remote_status_connected: 'Đã kết nối với Host từ xa',
    remote_status_reconnecting: 'Đang kết nối lại với Host từ xa',
    remote_status_connecting: 'Đang kết nối với Host từ xa',
    live_task_status_running: 'Đang chạy',
    live_task_status_waiting: 'Đang chờ',
  },
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function writeStringResources(resDir, locales = stringLocales) {
  for (const [folder, stringsMap] of Object.entries(locales)) {
    const targetDir = path.join(resDir, folder)
    fs.mkdirSync(targetDir, { recursive: true })
    const stringsFile = path.join(targetDir, 'strings.xml')
    let content = fs.existsSync(stringsFile)
      ? fs.readFileSync(stringsFile, 'utf8')
      : '<resources>\n</resources>\n'
    for (const [key, text] of Object.entries(stringsMap)) {
      const escapedKey = escapeRegExp(key)
      const regex = new RegExp(`([ \\t]*)<string\\b[^>]*\\bname="${escapedKey}"[^>]*>.*?</string>([ \\t]*\\r?\\n?)`, 'gs')
      let replaced = false
      content = content.replace(regex, (_, indent, trailing) => {
        if (replaced) return ''
        replaced = true
        return `${indent}<string name="${key}">${text}</string>${trailing}`
      })
      if (!replaced) {
        content = content.replace('</resources>', () => `  <string name="${key}">${text}</string>\n</resources>`)
      }
    }
    fs.writeFileSync(stringsFile, content, 'utf8')
  }
}

module.exports = { stringLocales, writeStringResources }

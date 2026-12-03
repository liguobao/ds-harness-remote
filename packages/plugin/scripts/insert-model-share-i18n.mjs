// [model-sharing] One-shot helper: insert the model-sharing locale keys into
// all four dictionaries in client-locale.ts. Idempotent by key check.
import { readFileSync, writeFileSync } from 'node:fs'

const path = new URL('../src/client-locale.ts', import.meta.url)
const raw = readFileSync(path, 'utf8')
const nl = raw.includes('\r\n') ? '\r\n' : '\n'
let lines = raw.split(/\r?\n/)

if (raw.includes('  modelSharing:')) {
  console.log('keys already present, nothing to do')
  process.exit(0)
}

const groups = {
  en: [
    "  modelSharing: 'Model sharing',",
    "  modelSharingHint: 'Lend your models to other devices, or borrow models from them.',",
    "  modelShareLending: 'Lend models',",
    "  modelShareLendingHint: 'This device runs requests from others using its own credentials.',",
    "  modelShareBorrowing: 'Borrow models',",
    "  modelShareBorrowingHint: 'Borrowed models appear in your model picker.',",
    "  modelShareEnableLending: 'Allow lending models',",
    "  modelShareNoGrants: 'No models are lent yet.',",
    "  modelShareNoSources: 'No borrowing sources are configured yet.',",
    "  modelShareAddGrant: 'Add rule',",
    "  modelShareRemove: 'Remove',",
    "  modelShareAllModels: 'All models',",
    "  modelShareAnyDevice: 'Any device',",
    "  modelShareProvider: 'Provider',",
    "  modelShareModels: 'Models',",
    "  modelShareDevice: 'Device',",
    "  modelShareMaxConcurrent: 'Max concurrent requests',",
    "  modelShareAllowlist: 'Allowed devices',",
    "  modelShareSaved: 'Model sharing settings saved.',",
    "  modelShareSelectProvider: 'Select a provider',",
    "  modelShareSelectModels: 'Select models',",
    "  modelShareBorrowFrom: 'Borrow from',",
    "  modelShareOffline: 'offline',",
    "  modelShareOnline: 'online',",
    "  modelShareNotLoaded: 'Model sharing settings are unavailable.',",
  ],
  zh: [
    "  modelSharing: '模型共享',",
    "  modelSharingHint: '把本机模型借给其他设备，或借用其他设备的模型。',",
    "  modelShareLending: '借出模型',",
    "  modelShareLendingHint: '本机用自身的登录凭据，代替其他设备发起模型请求。',",
    "  modelShareBorrowing: '借用模型',",
    "  modelShareBorrowingHint: '借到的模型会出现在本机的模型选择器中。',",
    "  modelShareEnableLending: '允许借出模型',",
    "  modelShareNoGrants: '还没有借出任何模型。',",
    "  modelShareNoSources: '还没有配置借用来源。',",
    "  modelShareAddGrant: '添加规则',",
    "  modelShareRemove: '删除',",
    "  modelShareAllModels: '全部模型',",
    "  modelShareAnyDevice: '任意设备',",
    "  modelShareProvider: '提供商',",
    "  modelShareModels: '模型',",
    "  modelShareDevice: '设备',",
    "  modelShareMaxConcurrent: '最大并发数',",
    "  modelShareAllowlist: '允许的设备',",
    "  modelShareSaved: '模型共享设置已保存。',",
    "  modelShareSelectProvider: '选择提供商',",
    "  modelShareSelectModels: '选择模型',",
    "  modelShareBorrowFrom: '借用自',",
    "  modelShareOffline: '离线',",
    "  modelShareOnline: '在线',",
    "  modelShareNotLoaded: '模型共享设置不可用。',",
  ],
  ru: [
    "  modelSharing: 'Обмен моделями',",
    "  modelSharingHint: 'Предоставляйте модели другим устройствам или заимствуйте модели с других устройств.',",
    "  modelShareLending: 'Предоставление моделей',",
    "  modelShareLendingHint: 'Это устройство выполняет запросы от других устройств, используя свои учётные данные.',",
    "  modelShareBorrowing: 'Заимствование моделей',",
    "  modelShareBorrowingHint: 'Модели с других устройств появятся в вашем выборе моделей.',",
    "  modelShareEnableLending: 'Разрешить предоставление моделей',",
    "  modelShareNoGrants: 'Модели ещё не предоставлены.',",
    "  modelShareNoSources: 'Заимствование ещё не настроено.',",
    "  modelShareAddGrant: 'Добавить правило',",
    "  modelShareRemove: 'Удалить',",
    "  modelShareAllModels: 'Все модели',",
    "  modelShareAnyDevice: 'Любое устройство',",
    "  modelShareProvider: 'Провайдер',",
    "  modelShareModels: 'Модели',",
    "  modelShareDevice: 'Устройство',",
    "  modelShareMaxConcurrent: 'Максимум одновременных запросов',",
    "  modelShareAllowlist: 'Разрешённые устройства',",
    "  modelShareSaved: 'Настройки обмена моделями сохранены.',",
    "  modelShareSelectProvider: 'Выберите провайдера',",
    "  modelShareSelectModels: 'Выберите модели',",
    "  modelShareBorrowFrom: 'Заимствовать из',",
    "  modelShareOffline: 'офлайн',",
    "  modelShareOnline: 'онлайн',",
    "  modelShareNotLoaded: 'Настройки обмена моделями недоступны.',",
  ],
  uk: [
    "  modelSharing: 'Модельний обмін',",
    "  modelSharingHint: 'Надавайте моделі іншим пристроям або позичайте моделі з інших пристроїв.',",
    "  modelShareLending: 'Надання моделей',",
    "  modelShareLendingHint: 'Цей пристрій виконує запити від інших пристроїв, використовуючи власні облікові дані.',",
    "  modelShareBorrowing: 'Позичання моделей',",
    "  modelShareBorrowingHint: 'Моделі з інших пристроїв з’являться у вашому виборі моделей.',",
    "  modelShareEnableLending: 'Дозволити надання моделей',",
    "  modelShareNoGrants: 'Моделі ще не надані.',",
    "  modelShareNoSources: 'Позичання ще не налаштовано.',",
    "  modelShareAddGrant: 'Додати правило',",
    "  modelShareRemove: 'Видалити',",
    "  modelShareAllModels: 'Усі моделі',",
    "  modelShareAnyDevice: 'Будь-який пристрій',",
    "  modelShareProvider: 'Провайдер',",
    "  modelShareModels: 'Моделі',",
    "  modelShareDevice: 'Пристрій',",
    "  modelShareMaxConcurrent: 'Максимум одночасних запитів',",
    "  modelShareAllowlist: 'Дозволені пристрої',",
    "  modelShareSaved: 'Налаштування модельового обміну збережено.',",
    "  modelShareSelectProvider: 'Виберіть провайдера',",
    "  modelShareSelectModels: 'Виберіть моделі',",
    "  modelShareBorrowFrom: 'Позичати з',",
    "  modelShareOffline: 'офлайн',",
    "  modelShareOnline: 'онлайн',",
    "  modelShareNotLoaded: 'Налаштування модельового обміну недоступні.',",
  ],
}

// Find the closing brace line of each dictionary by locating the export start
// and the next line that is exactly `}` (or `} as const`).
function closingBraceLine(name) {
  const start = lines.findIndex(l => new RegExp(`^export const ${name}\\b`).test(l))
  if (start < 0) throw new Error(`dictionary not found: ${name}`)
  const end = lines.findIndex((l, i) => i > start && /^}\s*(as const)?\s*$/.test(l))
  if (end < 0) throw new Error(`closing brace not found: ${name}`)
  return end
}

// Insert from bottom to top so earlier line numbers stay valid.
const targets = ['en', 'zh', 'ru', 'uk'].map(name => ({ name, line: closingBraceLine(name) }))
targets.sort((a, b) => b.line - a.line)
for (const { name, line } of targets) {
  lines.splice(line, 0, ...groups[name])
}

writeFileSync(path, lines.join(nl), 'utf8')
console.log('inserted model-sharing locale keys into 4 dictionaries')

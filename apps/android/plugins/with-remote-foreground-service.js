const fs = require('node:fs')
const path = require('node:path')
const {
  AndroidConfig,
  withAndroidManifest,
  withDangerousMod,
  withMainActivity,
  withMainApplication,
} = require('@expo/config-plugins')

const PACKAGE = 'io.github.liguobao.dshremote'
const JAVA_PATH = PACKAGE.replaceAll('.', path.sep)
const SOURCE_DIR = path.join(__dirname, 'remote-foreground-service')

const { stringLocales, writeStringResources } = require('./remote-notification-strings.cjs')

const MAIN_ACTIVITY_ACTION_MODE_SNIPPET = `
  private var actionModeOriginViewRef: java.lang.ref.WeakReference<android.view.View>? = null
  private var activeActionModeRef: java.lang.ref.WeakReference<android.view.ActionMode>? = null
  private var inlineSelection: InlineSelection? = null
  private val proseGesture by lazy { ProseGesture(this) }

  override fun dispatchTouchEvent(event: android.view.MotionEvent): Boolean {
    if (proseGesture.dispatch(event, inlineSelection, { resolveActionModeTextView() }) { selection ->
        val cancel = android.view.MotionEvent.obtain(event)
        cancel.action = android.view.MotionEvent.ACTION_CANCEL
        super.dispatchTouchEvent(cancel)
        cancel.recycle()
        if (inlineSelection == null) {
          activeActionModeRef?.get()?.finish()
          showInlineSelection(selection)
        }
      }) return true
    return super.dispatchTouchEvent(event)
  }

  private fun showInlineSelection(selection: InlineSelection) {
    inlineSelection = selection
    // Predictive back may bypass ReactActivity's AndroidX callback chain.
    val unregister = if (android.os.Build.VERSION.SDK_INT >= 33) {
      registerSelectionBack(selection)
    } else null
    selection.show {
      unregister?.invoke()
      inlineSelection = null
    }
  }

  @androidx.annotation.RequiresApi(33)
  private fun registerSelectionBack(selection: InlineSelection): () -> Unit {
    val callback = android.window.OnBackInvokedCallback { selection.close() }
    onBackInvokedDispatcher.registerOnBackInvokedCallback(
      android.window.OnBackInvokedDispatcher.PRIORITY_OVERLAY, callback
    )
    return { onBackInvokedDispatcher.unregisterOnBackInvokedCallback(callback) }
  }

  private var sheetBackTrapCallback: androidx.activity.OnBackPressedCallback? = null

  // Registered right after super.onCreate, i.e. after RN registers its own
  // callback, so the dispatcher (LIFO) consults this trap first. Some ROMs
  // (ColorOS on Android 16) deliver the predictive-back gesture to the
  // hosting Activity even while a Dialog window is showing, bypassing both
  // the Dialog callbacks and JS BackHandler: the chat route underneath then
  // pops while the sheet is still open. While JS reports a visible sheet we
  // consume the press natively and ask JS to close the top sheet; otherwise
  // we disable ourselves and re-dispatch so RN's callback runs unchanged.
  private fun ensureSheetBackTrap() {
    if (sheetBackTrapCallback != null) return
    val callback = object : androidx.activity.OnBackPressedCallback(true) {
      override fun handleOnBackPressed() {
        if (inlineSelection != null) {
          inlineSelection?.close()
        } else if (RemoteProcessTextModule.visibleSheetCount > 0) {
          RemoteProcessTextModule.emitSheetBackRequest()
        } else {
          isEnabled = false
          onBackPressedDispatcher.onBackPressed()
          isEnabled = true
        }
      }
    }
    sheetBackTrapCallback = callback
    onBackPressedDispatcher.addCallback(this, callback)
  }

  private fun findSelectedTextView(root: android.view.View?): android.widget.TextView? {
    if (root == null) return null
    if (root is android.widget.TextView && root.hasSelection()) return root
    if (root is android.view.ViewGroup) {
      for (i in 0 until root.childCount) {
        val found = findSelectedTextView(root.getChildAt(i))
        if (found != null) return found
      }
    }
    return null
  }

  private fun resolveActionModeTextView(origin: android.view.View? = null): android.widget.TextView? {
    val candidate = origin ?: actionModeOriginViewRef?.get()
    if (candidate is android.widget.TextView && candidate.hasSelection()) return candidate
    val focused = currentFocus
    if (focused is android.widget.TextView && focused.hasSelection()) return focused
    val fromDecor = findSelectedTextView(window?.decorView)
    if (fromDecor != null) return fromDecor
    if (candidate is android.widget.TextView) return candidate
    if (focused is android.widget.TextView) return focused
    return null
  }

  // FloatingActionMode is built by DecorView with its own wrapper around the
  // TextView callback, so an Activity-level callback wrapper installed via
  // onWindowStartingActionMode never receives clicks (super returns null for
  // TYPE_FLOATING and DecorView creates the mode itself). MenuItemImpl.invoke
  // consults OnMenuItemClickListener before dispatching to the mode callback,
  // so the expand item is intercepted there instead.
  private fun emitExpandSelectionForCurrentSelection(
    origin: android.view.View? = null,
    modeToFinish: android.view.ActionMode? = null
  ) {
    val tv = resolveActionModeTextView(origin)
    val rawText = tv?.text?.toString() ?: ""
    val rawLen = rawText.length
    val s = if (tv != null) minOf(tv.selectionStart, tv.selectionEnd).coerceIn(0, rawLen) else 0
    val e = if (tv != null) maxOf(tv.selectionStart, tv.selectionEnd).coerceIn(0, rawLen) else 0
    actionModeOriginViewRef = null
    val mode = modeToFinish ?: activeActionModeRef?.get()
    activeActionModeRef = null
    mode?.finish()
    RemoteProcessTextModule.emitExpandSelection(rawText, s, e)
  }

  private fun reorderActionModeMenu(
    menu: android.view.Menu,
    origin: android.view.View? = null,
    allowExpand: Boolean = false
  ) {
    try {
      // Remove any previous injected item so repeated prepare/start calls stay idempotent.
      menu.removeItem(RemoteProcessTextModule.EXPAND_SELECTION_MENU_ID)

      val targetTextView = resolveActionModeTextView(origin)
      val isEditable = menu.findItem(android.R.id.cut) != null ||
        menu.findItem(android.R.id.paste) != null ||
        (targetTextView is android.widget.EditText && targetTextView.isEnabled && targetTextView.keyListener != null)
      val shouldShowExpand = allowExpand && !isEditable && RemoteProcessTextModule.canExpandSelection

      var askAgentItem: android.view.MenuItem? = null
      var copyItem: android.view.MenuItem? = null
      var selectAllItem: android.view.MenuItem? = null
      val otherItems = mutableListOf<Triple<Int, CharSequence?, android.content.Intent?>>()

      for (i in 0 until menu.size()) {
        val item = menu.getItem(i)
        val title = item.title?.toString() ?: ""
        val intentClass = item.intent?.component?.className ?: ""
        val isAskAgent = intentClass.contains("AskAgent") ||
          title == "询问智能体" || title == "Ask Agent" || title == "詢問智慧體" || title == "エージェントに質問" ||
          title == "Preguntar al agente" || title.contains("Demander") || title == "Agent fragen" ||
          title == "Спросить агента" || title == "Запитати агента"
        val isCopy = item.itemId == android.R.id.copy || title == "Copy" || title == "复制" || title == "複製"
        val isSelectAll = item.itemId == android.R.id.selectAll ||
          title == "Select all" || title == "全选" || title == "全選"

        if (isAskAgent) {
          askAgentItem = item
        } else if (isCopy) {
          copyItem = item
        } else if (isSelectAll) {
          selectAllItem = item
        } else {
          otherItems.add(Triple(item.itemId, item.title, item.intent))
        }
      }

      for ((id, title, intent) in otherItems) {
        menu.removeItem(id)
        if (title != null) {
          val overflowItem = menu.add(android.view.Menu.NONE, id, 100, title)
          overflowItem.intent = intent
          overflowItem.setShowAsAction(android.view.MenuItem.SHOW_AS_ACTION_NEVER)
        }
      }

      if (askAgentItem != null) {
        val title = askAgentItem.title
        val intent = askAgentItem.intent
        val icon = askAgentItem.icon
        val itemId = askAgentItem.itemId
        menu.removeItem(itemId)
        val newAsk = menu.add(android.view.Menu.NONE, itemId, 0, title)
        newAsk.intent = intent
        newAsk.icon = icon
        newAsk.setShowAsAction(android.view.MenuItem.SHOW_AS_ACTION_ALWAYS)
      }

      if (copyItem != null) {
        val title = copyItem.title
        val intent = copyItem.intent
        val icon = copyItem.icon
        val itemId = copyItem.itemId
        menu.removeItem(itemId)
        val newCopy = menu.add(android.view.Menu.NONE, itemId, 1, title)
        newCopy.intent = intent
        newCopy.icon = icon
        newCopy.setShowAsAction(android.view.MenuItem.SHOW_AS_ACTION_ALWAYS)
      }

      if (shouldShowExpand) {
        val expandItem = menu.add(
          android.view.Menu.NONE,
          RemoteProcessTextModule.EXPAND_SELECTION_MENU_ID,
          2,
          getString(R.string.expand_selection_action)
        )
        expandItem.setShowAsAction(android.view.MenuItem.SHOW_AS_ACTION_ALWAYS)
        expandItem.setOnMenuItemClickListener {
          emitExpandSelectionForCurrentSelection(origin)
          true
        }
      }

      if (selectAllItem != null) {
        val title = selectAllItem.title
        val intent = selectAllItem.intent
        val icon = selectAllItem.icon
        val itemId = selectAllItem.itemId
        menu.removeItem(itemId)
        val newSelectAll = menu.add(android.view.Menu.NONE, itemId, 3, title)
        newSelectAll.intent = intent
        newSelectAll.icon = icon
        newSelectAll.setShowAsAction(android.view.MenuItem.SHOW_AS_ACTION_IF_ROOM)
      }
    } catch (_: Throwable) {}
  }

  override fun onActionModeStarted(mode: android.view.ActionMode?) {
    super.onActionModeStarted(mode)
    val currentMode = mode ?: return
    if (inlineSelection != null) return
    activeActionModeRef = java.lang.ref.WeakReference(currentMode)
    // Only floating ActionModes use the wrapped callback that handles the expand item.
    val allowExpand = currentMode.type == android.view.ActionMode.TYPE_FLOATING
    currentMode.menu?.let { reorderActionModeMenu(it, actionModeOriginViewRef?.get(), allowExpand) }
    if (allowExpand) window.decorView.post {
      if (activeActionModeRef?.get() !== currentMode || inlineSelection != null) return@post
      val origin = resolveActionModeTextView() ?: return@post
      val selection = InlineSelection.create(origin) ?: return@post
      currentMode.finish()
      showInlineSelection(selection)
    }
  }

  override fun onActionModeFinished(mode: android.view.ActionMode?) {
    super.onActionModeFinished(mode)
    actionModeOriginViewRef = null
    activeActionModeRef = null
  }

  override fun onWindowStartingActionMode(callback: android.view.ActionMode.Callback?, type: Int): android.view.ActionMode? {
    if (callback != null && type == android.view.ActionMode.TYPE_FLOATING) {
      val wrappedCallback = object : android.view.ActionMode.Callback2() {
        override fun onCreateActionMode(mode: android.view.ActionMode?, menu: android.view.Menu?): Boolean {
          return callback.onCreateActionMode(mode, menu)
        }
        override fun onPrepareActionMode(mode: android.view.ActionMode?, menu: android.view.Menu?): Boolean {
          val result = callback.onPrepareActionMode(mode, menu)
          if (menu != null) {
            reorderActionModeMenu(menu, actionModeOriginViewRef?.get(), true)
          }
          return result
        }
        override fun onActionItemClicked(mode: android.view.ActionMode?, item: android.view.MenuItem?): Boolean {
          if (item?.itemId == RemoteProcessTextModule.EXPAND_SELECTION_MENU_ID) {
            emitExpandSelectionForCurrentSelection(actionModeOriginViewRef?.get(), mode)
            return true
          }
          return callback.onActionItemClicked(mode, item)
        }
        override fun onDestroyActionMode(mode: android.view.ActionMode?) {
          actionModeOriginViewRef = null
          activeActionModeRef = null
          callback.onDestroyActionMode(mode)
        }
        override fun onGetContentRect(mode: android.view.ActionMode?, view: android.view.View?, outRect: android.graphics.Rect?) {
          if (view != null) {
            actionModeOriginViewRef = java.lang.ref.WeakReference(view)
          }
          if (callback is android.view.ActionMode.Callback2) {
            callback.onGetContentRect(mode, view, outRect)
          }
        }
      }
      return super.onWindowStartingActionMode(wrappedCallback, type)
    }
    return super.onWindowStartingActionMode(callback, type)
  }

  override fun dispatchKeyEvent(event: android.view.KeyEvent): Boolean {
    if (event.keyCode == android.view.KeyEvent.KEYCODE_BACK && inlineSelection != null) {
      if (event.action == android.view.KeyEvent.ACTION_UP && !event.isCanceled) inlineSelection?.close()
      return true
    }
    if (RemoteHardwareEnterModule.handleDispatchKeyEvent(event, currentFocus)) {
      return true
    }
    return super.dispatchKeyEvent(event)
  }
`

function applyMainActivityActionModePatch(contents) {
  const markers = [
    'private var actionModeOriginViewRef:',
    'private fun ensureSheetBackTrap(',
    'private fun findSelectedTextView(',
    'private fun reorderActionModeMenu(',
    'override fun onActionModeStarted(',
    'override fun onWindowStartingActionMode(',
    'override fun dispatchKeyEvent(',
  ]
  const lastBrace = contents.lastIndexOf('}')
  if (lastBrace <= 0) return contents
  let startIdx = -1
  for (const marker of markers) {
    const idx = contents.indexOf(marker)
    if (idx > 0 && (startIdx < 0 || idx < startIdx)) {
      startIdx = idx
    }
  }
  const base = startIdx > 0 && startIdx < lastBrace
    ? contents.slice(0, startIdx).trimEnd() + '\n'
    : contents.slice(0, lastBrace)
  const patched = `${base}${MAIN_ACTIVITY_ACTION_MODE_SNIPPET}\n}\n`
  // Register the back trap at the end of onCreate (idempotent): the snippet
  // region above replaces everything from the first marker to EOF, so the
  // call site in onCreate needs this separate targeted insertion.
  const trapCall = 'super.onCreate(null)\n    ensureSheetBackTrap()'
  if (!patched.includes(trapCall) && patched.includes('super.onCreate(null)')) {
    return patched.replace('super.onCreate(null)', trapCall)
  }
  return patched
}

function withRemoteForegroundService(config) {
  config = withAndroidManifest(config, config => {
    const manifest = config.modResults.manifest
    const speechAction = 'android.intent.action.TTS_SERVICE'
    manifest.queries ??= []
    if (!manifest.queries.some(query => query.intent?.some(intent => intent.action?.some(action => action.$?.['android:name'] === speechAction)))) {
      manifest.queries.push({ intent: [{ action: [{ $: { 'android:name': speechAction } }] }] })
    }
    manifest['uses-permission'] ??= []
    const permissions = new Set(manifest['uses-permission'].map(item => item.$?.['android:name']))
    for (const name of [
      'android.permission.FOREGROUND_SERVICE',
      'android.permission.FOREGROUND_SERVICE_REMOTE_MESSAGING',
      'android.permission.POST_NOTIFICATIONS',
      'android.permission.POST_PROMOTED_NOTIFICATIONS',
      'android.permission.WAKE_LOCK',
      'android.permission.ACCESS_WIFI_STATE',
      'android.permission.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS',
    ]) {
      if (!permissions.has(name)) manifest['uses-permission'].push({ $: { 'android:name': name } })
    }
    const application = manifest.application?.[0]
    if (application === undefined) throw new Error('Android application manifest entry is missing')
    const manifestTools = AndroidConfig.Manifest
    manifestTools.addMetaDataItemToMainApplication(application, 'com.samsung.android.support.ongoing_activity', 'true')
    // Scene identifiers are assigned when the vendor approves this app's use case.
    for (const [name, value] of [
      ['VIVO_ATOMIC_SCENE', process.env.DSH_VIVO_ATOMIC_SCENE],
      ['HUAWEI_LIVE_EVENT', process.env.DSH_HUAWEI_LIVE_EVENT],
    ]) {
      const key = `${PACKAGE}.${name}`
      if (value?.trim()) manifestTools.addMetaDataItemToMainApplication(application, key, value.trim())
      else manifestTools.removeMetaDataItemFromMainApplication(application, key)
    }
    const services = application.service ?? []
    if (!services.some(item => item.$?.['android:name'] === `.${'RemoteForegroundService'}`)) {
      services.push({ $: {
        'android:name': '.RemoteForegroundService',
        'android:exported': 'false',
        'android:foregroundServiceType': 'remoteMessaging',
      } })
    }
    application.service = services

    // Native text selection toolbar action: 询问智能体 (android.intent.action.PROCESS_TEXT)
    application['activity-alias'] ??= []
    const aliasObj = {
      $: {
        'android:name': '.AskAgentProcessTextActivity',
        'android:targetActivity': '.MainActivity',
        'android:label': '@string/ask_agent_process_text',
        'android:exported': 'true',
      },
      'intent-filter': [
        {
          $: {
            'android:priority': '1000',
          },
          action: [{ $: { 'android:name': 'android.intent.action.PROCESS_TEXT' } }],
          category: [{ $: { 'android:name': 'android.intent.category.DEFAULT' } }],
          data: [{ $: { 'android:mimeType': 'text/plain' } }],
        },
      ],
    }
    const existingAliasIndex = application['activity-alias'].findIndex(item => item.$?.['android:name'] === '.AskAgentProcessTextActivity')
    if (existingAliasIndex >= 0) {
      application['activity-alias'][existingAliasIndex] = aliasObj
    } else {
      application['activity-alias'].push(aliasObj)
    }

    // System share targets: ACTION_SEND / ACTION_SEND_MULTIPLE → MainActivity.
    const activities = application.activity ?? []
    const mainActivity = activities.find(item => item.$?.['android:name'] === '.MainActivity')
      ?? activities.find(item => String(item.$?.['android:name'] ?? '').endsWith('.MainActivity'))
    if (mainActivity === undefined) throw new Error('Android MainActivity manifest entry is missing')
    // Keep a single task so warm shares arrive via onNewIntent.
    mainActivity.$ = {
      ...mainActivity.$,
      'android:launchMode': 'singleTask',
    }
    mainActivity['intent-filter'] ??= []
    const shareMimeTypes = ['text/*', 'image/*', 'audio/*', '*/*']
    const shareFilters = [
      {
        action: [{ $: { 'android:name': 'android.intent.action.SEND' } }],
        category: [{ $: { 'android:name': 'android.intent.category.DEFAULT' } }],
        data: shareMimeTypes.map(mimeType => ({ $: { 'android:mimeType': mimeType } })),
      },
      {
        action: [{ $: { 'android:name': 'android.intent.action.SEND_MULTIPLE' } }],
        category: [{ $: { 'android:name': 'android.intent.category.DEFAULT' } }],
        data: shareMimeTypes.map(mimeType => ({ $: { 'android:mimeType': mimeType } })),
      },
    ]
    for (const filter of shareFilters) {
      const actionName = filter.action[0].$['android:name']
      const existing = mainActivity['intent-filter'].find(item =>
        (item.action ?? []).some(action => action.$?.['android:name'] === actionName)
        && (item.category ?? []).some(category => category.$?.['android:name'] === 'android.intent.category.DEFAULT')
        && (item.data ?? []).some(data => data.$?.['android:mimeType'] === '*/*'))
      if (existing === undefined) {
        mainActivity['intent-filter'].push(filter)
        continue
      }
      existing.data ??= []
      for (const mimeType of shareMimeTypes) {
        if (!(existing.data ?? []).some(data => data.$?.['android:mimeType'] === mimeType)) {
          existing.data.push({ $: { 'android:mimeType': mimeType } })
        }
      }
    }
    return config
  })

  config = withMainApplication(config, config => {
    const marker = 'add(RemoteForegroundServicePackage())'
    if (!config.modResults.contents.includes(marker)) {
      const anchor = 'PackageList(this).packages.apply {'
      if (!config.modResults.contents.includes(anchor)) throw new Error('MainApplication package list anchor is missing')
      config.modResults.contents = config.modResults.contents.replace(anchor, `${anchor}\n          ${marker}`)
    }
    return config
  })

  config = withMainActivity(config, config => {
    config.modResults.contents = applyMainActivityActionModePatch(config.modResults.contents)
    return config
  })

  return withDangerousMod(config, ['android', async config => {
    const destination = path.join(config.modRequest.platformProjectRoot, 'app', 'src', 'main', 'java', JAVA_PATH)
    fs.mkdirSync(destination, { recursive: true })
    for (const file of fs.readdirSync(SOURCE_DIR)) {
      const srcFile = path.join(SOURCE_DIR, file)
      if (fs.statSync(srcFile).isFile()) {
        fs.copyFileSync(srcFile, path.join(destination, file))
      }
    }

    const resDir = path.join(config.modRequest.platformProjectRoot, 'app', 'src', 'main', 'res')
    const srcResDir = path.join(SOURCE_DIR, 'res')
    if (fs.existsSync(srcResDir)) {
      const copyDir = (src, dest) => {
        fs.mkdirSync(dest, { recursive: true })
        for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
          const s = path.join(src, entry.name)
          const d = path.join(dest, entry.name)
          if (entry.isDirectory()) copyDir(s, d)
          else fs.copyFileSync(s, d)
        }
      }
      copyDir(srcResDir, resDir)
    }

    writeStringResources(resDir)

    return config
  }])
}

withRemoteForegroundService.stringLocales = stringLocales
withRemoteForegroundService.writeStringResources = writeStringResources
withRemoteForegroundService.applyMainActivityActionModePatch = applyMainActivityActionModePatch

module.exports = withRemoteForegroundService

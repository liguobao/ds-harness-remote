package io.github.liguobao.dshremote

import android.app.Activity
import android.content.Intent
import android.text.Selection
import android.text.Spannable
import android.widget.TextView
import com.facebook.react.bridge.ActivityEventListener
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.UiThreadUtil
import com.facebook.react.modules.core.DeviceEventManagerModule
import com.facebook.react.uimanager.UIManagerHelper
import com.facebook.react.uimanager.common.UIManagerType
import java.lang.ref.WeakReference

class RemoteProcessTextModule(
  private val reactContext: ReactApplicationContext
) : ReactContextBaseJavaModule(reactContext), ActivityEventListener {

  private var pendingText: String? = null

  init {
    synchronized(Companion) {
      activeModuleRef = WeakReference(this)
    }
    reactContext.addActivityEventListener(this)
  }

  override fun getName(): String = "DshProcessText"

  @ReactMethod
  fun setExpandSelectionEnabled(enabled: Boolean) {
    canExpandSelection = enabled
  }

  // Count of JS SheetModal instances currently visible. The Activity-level
  // back callback registered by the MainActivity patch consults this counter
  // before any JS BackHandler runs: some ROMs (ColorOS on Android 16) deliver
  // the predictive-back gesture to the hosting Activity even while a Dialog
  // is showing, so a JS-only interceptor never gets the event and the route
  // underneath pops instead. The native callback consumes the press and asks
  // JS to close the top sheet via onSheetBackRequest instead.
  @ReactMethod
  fun setVisibleSheetCount(count: Int) {
    visibleSheetCount = count.coerceAtLeast(0)
  }

  @ReactMethod
  fun revealSelection(reactTag: Int, start: Int, end: Int) {
    UiThreadUtil.runOnUiThread {
      try {
        val uiManager = UIManagerHelper.getUIManager(reactContext, UIManagerType.FABRIC) ?: return@runOnUiThread
        val view = uiManager.resolveView(reactTag) as? TextView ?: return@runOnUiThread
        val applyReveal = {
          try {
            val content = view.text
            if (content is Spannable) {
              val len = content.length
              val s = minOf(start, end).coerceIn(0, len)
              val e = maxOf(start, end).coerceIn(0, len)
              Selection.setSelection(content, s, e)
              val layout = view.layout
              if (s > 0 && layout != null && view.height > 0) {
                val lineTop = layout.getLineTop(layout.getLineForOffset(s))
                val maxScroll = (layout.height + view.totalPaddingTop + view.totalPaddingBottom - view.height).coerceAtLeast(0)
                val targetY = (lineTop - view.height / 3).coerceIn(0, maxScroll)
                view.scrollTo(0, targetY)
              }
            }
          } catch (_: Throwable) {}
        }
        if (view.layout != null && view.height > 0) {
          applyReveal()
        } else {
          view.post { applyReveal() }
        }
      } catch (_: Throwable) {}
    }
  }

  @ReactMethod
  fun getInitialText(promise: Promise) {
    val currentActivity = reactContext.currentActivity
    val fromIntent = extractProcessText(currentActivity?.intent)
    if (fromIntent != null) {
      // Consume once so it doesn't replay when remounting or switching sessions
      currentActivity?.intent?.removeExtra(Intent.EXTRA_PROCESS_TEXT)
    }
    val text = fromIntent ?: pendingText
    pendingText = null
    promise.resolve(text)
  }

  override fun onNewIntent(intent: Intent) {
    try {
      val text = extractProcessText(intent)
      if (!text.isNullOrEmpty()) {
        if (reactContext.hasActiveReactInstance()) {
          reactContext
            .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
            .emit("onProcessText", text)
        } else {
          pendingText = text
        }
      }
    } catch (_: Throwable) {
      val text = extractProcessText(intent)
      if (!text.isNullOrEmpty()) {
        pendingText = text
      }
    }
  }

  override fun onActivityResult(activity: Activity, requestCode: Int, resultCode: Int, data: Intent?) {}

  override fun invalidate() {
    super.invalidate()
    synchronized(Companion) {
      if (activeModuleRef?.get() === this) {
        activeModuleRef = null
        canExpandSelection = false
        visibleSheetCount = 0
      }
    }
    reactContext.removeActivityEventListener(this)
  }

  private fun extractProcessText(intent: Intent?): String? {
    if (intent?.action == Intent.ACTION_PROCESS_TEXT) {
      val text = intent.getCharSequenceExtra(Intent.EXTRA_PROCESS_TEXT)
      return text?.toString()
    }
    return null
  }

  companion object {
    const val EXPAND_SELECTION_MENU_ID = 0x44534801

    @Volatile
    var canExpandSelection: Boolean = false

    @Volatile
    var visibleSheetCount: Int = 0

    @Volatile
    private var activeModuleRef: WeakReference<RemoteProcessTextModule>? = null

    fun askAgent(text: String) {
      activeModuleRef?.get()?.onNewIntent(Intent(Intent.ACTION_PROCESS_TEXT).putExtra(Intent.EXTRA_PROCESS_TEXT, text))
    }

    fun emitSheetBackRequest() {
      try {
        val module = activeModuleRef?.get() ?: return
        val ctx = module.reactContext
        if (!ctx.hasActiveReactInstance()) return
        ctx
          .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
          .emit("onSheetBackRequest", null)
      } catch (_: Throwable) {}
    }

    fun emitExpandSelection(blockText: String?, selStart: Int, selEnd: Int) {
      try {
        val module = activeModuleRef?.get() ?: return
        val ctx = module.reactContext
        if (!ctx.hasActiveReactInstance()) return
        val payload = Arguments.createMap().apply {
          putString("blockText", blockText ?: "")
          putInt("selStart", selStart)
          putInt("selEnd", selEnd)
        }
        ctx
          .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
          .emit("onExpandTextSelection", payload)
      } catch (_: Throwable) {}
    }
  }
}

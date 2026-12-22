package io.github.liguobao.dshremote

import android.text.Spannable
import android.view.InputDevice
import android.view.KeyCharacterMap
import android.view.KeyEvent
import android.view.View
import android.view.inputmethod.BaseInputConnection
import android.widget.EditText
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.UiThreadUtil
import com.facebook.react.modules.core.DeviceEventManagerModule
import com.facebook.react.uimanager.UIManagerHelper
import com.facebook.react.uimanager.common.UIManagerType
import java.lang.ref.WeakReference

/**
 * Intercepts plain hardware-keyboard Enter presses for the currently focused
 * chat composer EditText before Android inserts a newline. Soft-keyboard
 * Return, modifier+Enter (Shift/Ctrl/Alt/Meta/Sym/Fn), and active IME
 * composition confirmation pass through untouched.
 */
class RemoteHardwareEnterModule(
  private val reactContext: ReactApplicationContext,
) : ReactContextBaseJavaModule(reactContext) {

  init {
    synchronized(Companion) {
      activeModuleRef = WeakReference(this)
      activeToken = null
      activeViewRef = null
      interceptedEnterKeyCode = null
      interceptedEnterDeviceId = null
    }
  }

  override fun getName(): String = MODULE_NAME

  @ReactMethod
  fun addListener(eventName: String) = Unit

  @ReactMethod
  fun removeListeners(count: Int) = Unit

  @ReactMethod
  fun setActive(active: Boolean, token: Int, reactTag: Int) {
    UiThreadUtil.runOnUiThread {
      val isCurrentModule = synchronized(Companion) { activeModuleRef?.get() === this }
      if (!isCurrentModule) return@runOnUiThread

      if (!active) {
        synchronized(Companion) {
          if (activeToken == token) {
            activeToken = null
            activeViewRef = null
          }
        }
        return@runOnUiThread
      }
      if (reactTag <= 0) return@runOnUiThread
      try {
        val uiManager = UIManagerHelper.getUIManager(reactContext, UIManagerType.FABRIC) ?: return@runOnUiThread
        val view = uiManager.resolveView(reactTag) as? EditText ?: return@runOnUiThread
        synchronized(Companion) {
          if (activeModuleRef?.get() === this) {
            activeToken = token
            activeViewRef = WeakReference(view)
          }
        }
      } catch (_: Throwable) {
        // Ignore stale or unmounted view tags.
      }
    }
  }

  override fun invalidate() {
    super.invalidate()
    synchronized(Companion) {
      if (activeModuleRef?.get() === this) {
        activeModuleRef = null
        activeToken = null
        activeViewRef = null
        interceptedEnterKeyCode = null
        interceptedEnterDeviceId = null
      }
    }
  }

  companion object {
    const val MODULE_NAME = "DshRemoteHardwareEnter"
    const val EVENT_NAME = "onHardwareEnter"

    private const val SEND_BLOCKING_MODIFIER_MASK =
      KeyEvent.META_SHIFT_ON or
        KeyEvent.META_CTRL_ON or
        KeyEvent.META_ALT_ON or
        KeyEvent.META_META_ON or
        KeyEvent.META_SYM_ON or
        KeyEvent.META_FUNCTION_ON

    private var activeModuleRef: WeakReference<RemoteHardwareEnterModule>? = null
    private var activeToken: Int? = null
    private var activeViewRef: WeakReference<EditText>? = null
    private var interceptedEnterKeyCode: Int? = null
    private var interceptedEnterDeviceId: Int? = null

    private fun isEnterKey(keyCode: Int): Boolean =
      keyCode == KeyEvent.KEYCODE_ENTER || keyCode == KeyEvent.KEYCODE_NUMPAD_ENTER

    private fun isHardwareKeyboardEvent(event: KeyEvent): Boolean {
      if (event.isCanceled) return false
      if ((event.flags and KeyEvent.FLAG_SOFT_KEYBOARD) != 0) return false
      if (event.deviceId == KeyCharacterMap.VIRTUAL_KEYBOARD) return false
      if (!event.isFromSource(InputDevice.SOURCE_KEYBOARD)) return false
      val device = event.device ?: return false
      if (device.isVirtual) return false
      return device.keyboardType == InputDevice.KEYBOARD_TYPE_ALPHABETIC
    }

    private fun isImeComposing(editText: EditText): Boolean {
      val text = editText.text
      if (text is Spannable) {
        val start = BaseInputConnection.getComposingSpanStart(text)
        val end = BaseInputConnection.getComposingSpanEnd(text)
        if (start >= 0 && end >= 0 && start != end) return true
      }
      return false
    }

    fun handleDispatchKeyEvent(event: KeyEvent, focusedView: View?): Boolean {
      if (!isEnterKey(event.keyCode)) return false

      // Always consume the matching ACTION_UP (even if the composer closed/blurred
      // right after ACTION_DOWN) so EditText never sees an orphan key-up event.
      if (event.action == KeyEvent.ACTION_UP) {
        synchronized(Companion) {
          if (interceptedEnterKeyCode == event.keyCode && interceptedEnterDeviceId == event.deviceId) {
            interceptedEnterKeyCode = null
            interceptedEnterDeviceId = null
            return true
          }
        }
        return false
      }

      if (event.action != KeyEvent.ACTION_DOWN) return false

      if (event.repeatCount > 0) {
        return synchronized(Companion) {
          interceptedEnterKeyCode == event.keyCode && interceptedEnterDeviceId == event.deviceId
        }
      }

      if (!isHardwareKeyboardEvent(event)) return false
      if ((event.metaState and SEND_BLOCKING_MODIFIER_MASK) != 0) return false

      val (token, target, module) = synchronized(Companion) {
        Triple(activeToken, activeViewRef?.get(), activeModuleRef?.get())
      }
      if (token == null || target == null || module == null) return false
      if (focusedView !== target || !target.isFocused || !target.isEnabled) return false
      if (isImeComposing(target)) return false

      val ctx = module.reactContext
      if (!ctx.hasActiveReactInstance()) return false

      synchronized(Companion) {
        interceptedEnterKeyCode = event.keyCode
        interceptedEnterDeviceId = event.deviceId
      }

      return try {
        val payload = Arguments.createMap().apply {
          putInt("token", token)
        }
        ctx
          .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
          .emit(EVENT_NAME, payload)
        true
      } catch (_: Throwable) {
        synchronized(Companion) {
          interceptedEnterKeyCode = null
          interceptedEnterDeviceId = null
        }
        false
      }
    }
  }
}

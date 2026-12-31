package io.github.liguobao.dshremote

import android.graphics.Color
import android.os.Build
import androidx.core.view.WindowInsetsControllerCompat
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod

/**
 * Keeps the Android navigation bar (gesture handle / three-button icons)
 * appearance in sync with the app's resolved theme.
 *
 * With edge-to-edge enabled the system initially derives the
 * light-navigation-bar appearance from the system night mode only, so an
 * in-app forced dark theme under a light system (or vice versa) leaves a
 * mismatched light/dark bar band over the themed background. The JS theme
 * provider calls this whenever the resolved scheme/background changes.
 */
class RemoteSystemBarsModule(
  private val context: ReactApplicationContext,
) : ReactContextBaseJavaModule(context) {

  companion object {
    const val MODULE_NAME = "DshRemoteSystemBars"
  }

  override fun getName(): String = MODULE_NAME

  @ReactMethod
  @Suppress("DEPRECATION")
  fun setNavigationBarAppearance(lightAppearance: Boolean, backgroundColor: String, promise: Promise) {
    context.runOnUiQueueThread {
      try {
        val window = context.currentActivity?.window
        if (window == null) {
          promise.resolve(null)
          return@runOnUiQueueThread
        }
        val controller = WindowInsetsControllerCompat(window, window.decorView)
        controller.setAppearanceLightNavigationBars(lightAppearance)
        // The content already pads for the navigation-bar inset and the
        // decor background follows the theme, so the system contrast scrim
        // only shows up as a mismatched band. Opt out of it.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
          window.isNavigationBarContrastEnforced = false
        }
        // Theme-colored bar background (honored pre-Android 15 and by some
        // OEMs; ignored under enforced edge-to-edge on Android 15+, where
        // the themed decor background shows through instead).
        window.navigationBarColor = try {
          Color.parseColor(backgroundColor)
        } catch (_: Exception) {
          Color.TRANSPARENT
        }
        promise.resolve(null)
      } catch (error: Exception) {
        promise.reject("E_SYSTEM_BARS", error)
      }
    }
  }
}

package io.github.liguobao.dshremote

import android.graphics.Rect
import android.os.Build
import android.text.StaticLayout
import android.widget.EditText
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.uimanager.UIManagerHelper
import kotlin.math.ceil

class RemoteComposerMetricsModule(
  private val context: ReactApplicationContext,
) : ReactContextBaseJavaModule(context) {
  override fun getName(): String = "DshRemoteComposerMetrics"

  @ReactMethod
  fun measure(reactTag: Int, promise: Promise) {
    context.runOnUiQueueThread {
      try {
        val input = UIManagerHelper.getUIManagerForReactTag(context, reactTag)
          ?.resolveView(reactTag) as? EditText
        promise.resolve(input?.let {
          Arguments.createMap().apply {
            putDouble("cjk", offset(it, "中"))
            putDouble("latin", offset(it, "Ag"))
          }
        })
      } catch (error: RuntimeException) {
        // The input may already have unmounted.
        promise.reject("E_COMPOSER_METRICS", error)
      }
    }
  }

  // Android centers the whole line, including the font's descent. The hint can
  // use a different fallback font from the empty editable, so lay out a stable
  // sample with the input's own paint and line metrics for each script.
  private fun offset(input: EditText, sample: String): Double {
    val paint = input.paint
    val bounds = Rect()
    paint.getTextBounds(sample, 0, sample.length, bounds)
    val width = ceil(paint.measureText(sample)).toInt() + 1
    val builder = StaticLayout.Builder.obtain(sample, 0, sample.length, paint, width)
      .setIncludePad(input.includeFontPadding)
    if (Build.VERSION.SDK_INT >= 28) builder.setUseLineSpacingFromFallbacks(input.isFallbackLineSpacing)
    if (Build.VERSION.SDK_INT >= 35) builder.setMinimumFontMetrics(input.layout?.minimumFontMetrics)
    val line = builder.build()
    val shift = line.height / 2f - line.getLineBaseline(0) - bounds.exactCenterY()
    return (shift / input.resources.displayMetrics.density).toDouble()
  }
}

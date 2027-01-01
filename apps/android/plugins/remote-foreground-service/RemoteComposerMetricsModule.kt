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
        if (input == null || input.height == 0 || input.layout?.lineCount != 1) {
          promise.resolve(null)
          return@runOnUiQueueThread
        }
        promise.resolve(Arguments.createMap().apply {
          putDouble("cjk", offset(input, "中"))
          putDouble("latin", offset(input, "Ag"))
        })
      } catch (error: RuntimeException) {
        // The input may already have unmounted.
        promise.reject("E_COMPOSER_METRICS", error)
      }
    }
  }

  // Use the laid-out EditText baseline, including the platform's vertical
  // positioning. Never measure the draft or change the editable's spans.
  private fun offset(input: EditText, sample: String): Double {
    val paint = input.paint
    val bounds = Rect()
    paint.getTextBounds(sample, 0, sample.length, bounds)
    var baseline = input.baseline - input.scrollY
    if (input.length() == 0) {
      // An empty input reports its own baseline even when the hint uses a
      // taller fallback font, e.g. a Chinese hint on an English system.
      val hint = sampleLine(input, sample)
      if (hint.height > input.layout.height) {
        baseline = (input.height - hint.height).coerceAtLeast(0) / 2 + hint.getLineBaseline(0)
      }
    }
    val shift = input.height / 2f - baseline - bounds.exactCenterY()
    return (shift / input.resources.displayMetrics.density).toDouble()
  }

  private fun sampleLine(input: EditText, sample: String): StaticLayout {
    val paint = input.paint
    val width = ceil(paint.measureText(sample)).toInt() + 1
    val builder = StaticLayout.Builder.obtain(sample, 0, sample.length, paint, width)
      .setIncludePad(input.includeFontPadding)
    if (Build.VERSION.SDK_INT >= 28) builder.setUseLineSpacingFromFallbacks(input.isFallbackLineSpacing)
    if (Build.VERSION.SDK_INT >= 35) builder.setMinimumFontMetrics(input.layout?.minimumFontMetrics)
    return builder.build()
  }
}

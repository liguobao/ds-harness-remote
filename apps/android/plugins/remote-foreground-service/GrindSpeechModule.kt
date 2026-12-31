package io.github.liguobao.dshremote

import android.os.Handler
import android.os.Looper
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.modules.core.DeviceEventManagerModule

/** Android WebView doesn't expose the Web Speech API. Only advertise installed offline voices. */
class GrindSpeechModule(private val context: ReactApplicationContext) : ReactContextBaseJavaModule(context) {
  override fun getName() = "GrindSpeech"
  private val main = Handler(Looper.getMainLooper())
  private var engine: TextToSpeech? = null
  private var current: String? = null
  private var loading: Promise? = null

  private fun notify(id: String, event: String) {
    main.post {
      if (current != id) return@post
      if (event != "start") current = null
      context.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
        .emit("grindSpeech", Arguments.createMap().apply {
          putString("id", id)
          putString("event", event)
        })
    }
  }

  private val listener = object : UtteranceProgressListener() {
    override fun onStart(id: String) = notify(id, "start")
    override fun onDone(id: String) = notify(id, "end")
    @Deprecated("Required by UtteranceProgressListener")
    override fun onError(id: String) = notify(id, "error")
  }

  private fun offline() = engine?.voices.orEmpty().filter {
    !it.isNetworkConnectionRequired && "notInstalled" !in it.features.orEmpty() &&
      it.locale.language in setOf("zh", "en")
  }

  @ReactMethod fun open(promise: Promise) {
    main.post {
      release()
      loading = promise
      engine = TextToSpeech(context) { status ->
        main.post ready@{
          if (loading !== promise) return@ready
          loading = null
          val voices = Arguments.createArray()
          if (status == TextToSpeech.SUCCESS) {
            engine?.setOnUtteranceProgressListener(listener)
            for (voice in offline()) voices.pushMap(Arguments.createMap().apply {
              putString("name", voice.name)
              putString("lang", voice.locale.toLanguageTag())
            })
          }
          promise.resolve(voices)
        }
      }
    }
  }

  @ReactMethod fun speak(id: String, text: String, voiceName: String, rate: Double) {
    main.post {
      val tts = engine
      current = id
      val voice = offline().find { it.name == voiceName }
      if (tts == null || voice == null || text.length > TextToSpeech.getMaxSpeechInputLength()
        || tts.setVoice(voice) != TextToSpeech.SUCCESS || tts.setSpeechRate(rate.toFloat().coerceIn(0.5f, 3f)) != TextToSpeech.SUCCESS
        || tts.speak(text, TextToSpeech.QUEUE_FLUSH, null, id) != TextToSpeech.SUCCESS) notify(id, "error")
    }
  }

  @ReactMethod fun stop() { main.post { current = null; engine?.stop() } }
  private fun release() {
    current = null
    loading?.resolve(Arguments.createArray())
    loading = null
    engine?.stop()
    engine?.shutdown()
    engine = null
  }
  @ReactMethod fun close() { main.post { release() } }
  override fun invalidate() { close(); super.invalidate() }
}

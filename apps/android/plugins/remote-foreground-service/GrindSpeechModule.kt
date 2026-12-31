package io.github.liguobao.dshremote

import android.media.AudioAttributes
import android.media.MediaPlayer
import android.os.Build
import android.os.Bundle
import android.os.ParcelFileDescriptor
import android.speech.tts.Voice
import java.io.File
import android.os.Handler
import android.os.Looper
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReadableArray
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

  private var voices = emptyMap<String, Voice>()
  private var selected: Voice? = null
  private var speed = 0f
  private var serial = 0L
  private var playing: MediaPlayer? = null
  private var utterance: String? = null
  private class Clip(val text: String, val fd: ParcelFileDescriptor) {
    var player: MediaPlayer? = null
    var ready = false
  }
  private val clips = mutableMapOf<String, Clip>()

  private fun notify(id: String, event: String) {
    if (current != id) return
    if (event != "start") {
      current = null
      utterance = null
    }
    if (!context.hasActiveReactInstance()) return
    context.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
      .emit("grindSpeech", Arguments.createMap().apply {
        putString("id", id)
        putString("event", event)
      })
  }

  private fun progress(token: String, event: String) {
    main.post {
      if (token == utterance) current?.let { notify(it, event) }
      else clips[token]?.let { clip ->
        if (event == "end") warm(token, clip)
        if (event == "error") discard(token)
      }
    }
  }

  private val listener = object : UtteranceProgressListener() {
    override fun onStart(id: String) = progress(id, "start")
    override fun onDone(id: String) = progress(id, "end")
    @Deprecated("Required by UtteranceProgressListener")
    override fun onError(id: String) = progress(id, "error")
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
          val available = Arguments.createArray()
          if (status == TextToSpeech.SUCCESS) {
            engine?.setOnUtteranceProgressListener(listener)
            voices = offline().associateBy { it.name }
            for (voice in voices.values) available.pushMap(Arguments.createMap().apply {
              putString("name", voice.name)
              putString("lang", voice.locale.toLanguageTag())
            })
          }
          promise.resolve(available)
        }
      }
    }
  }

  private fun discard(token: String) {
    clips.remove(token)?.let {
      it.player?.release()
      runCatching { it.fd.close() }
    }
  }

  private fun halt() {
    current = null
    utterance = null
    playing?.release()
    playing = null
    engine?.stop()
    clips.keys.toList().forEach(::discard)
  }

  // A descriptor without a directory entry keeps speech private, even after a crash.
  @ReactMethod fun prepare(id: String, lines: ReadableArray) {
    if (Build.VERSION.SDK_INT < 30 || lines.size() !in 1..2) return
    main.post {
      val tts = engine ?: return@post
      if (current != id || selected == null) return@post
      val next = (0 until lines.size()).mapNotNull { lines.getString(it) }
      clips.filterValues { it.text !in next }.keys.forEach(::discard)
      for (text in next) {
        if (text.length !in 1..1000 || clips.values.any { it.text == text }) continue
        val token = "next-${++serial}"
        try {
          val file = File.createTempFile("grind-", ".wav", context.cacheDir)
          val fd = try {
            ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_WRITE)
          } catch (error: Exception) {
            file.delete()
            throw error
          }
          if (!file.delete()) {
            fd.close()
            continue
          }
          clips[token] = Clip(text, fd)
          if (tts.synthesizeToFile(text, Bundle(), fd, token) != TextToSpeech.SUCCESS) discard(token)
        } catch (_: Exception) { discard(token) }
      }
    }
  }

  private fun direct(tts: TextToSpeech, id: String, text: String) {
    val token = "live-${++serial}"
    utterance = token
    if (tts.speak(text, TextToSpeech.QUEUE_ADD, null, token) != TextToSpeech.SUCCESS) notify(id, "error")
  }

  // Prepare the decoder as soon as synthesis completes, but only the lesson clock starts it.
  private fun warm(token: String, clip: Clip) {
    try {
      val player = MediaPlayer()
      clip.player = player
      player.setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA)
        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
      player.setDataSource(clip.fd.fileDescriptor)
      player.setOnPreparedListener { if (clips[token] === clip) clip.ready = true }
      player.setOnErrorListener { _, _, _ -> discard(token); true }
      player.prepareAsync()
    } catch (_: Exception) { discard(token) }
    finally { runCatching { clip.fd.close() } }
  }

  private fun play(id: String, player: MediaPlayer) {
    playing = player
    fun finish(event: String) {
      if (playing !== player) return
      playing = null
      player.release()
      notify(id, event)
    }
    player.setOnPreparedListener(null)
    player.setOnCompletionListener { finish("end") }
    player.setOnErrorListener { _, _, _ -> finish("error"); true }
    try {
      player.start()
      notify(id, "start")
    } catch (_: IllegalStateException) { finish("error") }
  }

  @ReactMethod fun speak(id: String, text: String, voiceName: String, rate: Double) {
    main.post {
      val tts = engine
      val voice = voices[voiceName]
      val nextRate = rate.toFloat().coerceIn(0.5f, 3f)
      val changed = selected != voice || speed != nextRate
      if (current != null || changed) halt()
      current = id
      if (tts == null || voice == null || text.length > TextToSpeech.getMaxSpeechInputLength()) {
        notify(id, "error")
        return@post
      }
      if (changed) {
        if (tts.setVoice(voice) != TextToSpeech.SUCCESS || tts.setSpeechRate(nextRate) != TextToSpeech.SUCCESS) {
          selected = null
          notify(id, "error")
          return@post
        }
        selected = voice
        speed = nextRate
      }
      val hit = clips.entries.firstOrNull { it.value.ready && it.value.text == text }
      if (hit != null) {
        clips.remove(hit.key)
        play(id, checkNotNull(hit.value.player))
      } else {
        if (clips.isNotEmpty()) {
          tts.stop()
          clips.keys.toList().forEach(::discard)
        }
        direct(tts, id, text)
      }
    }
  }

  @ReactMethod fun stop() { main.post { halt() } }
  private fun release() {
    halt()
    selected = null
    voices = emptyMap()
    loading?.resolve(Arguments.createArray())
    loading = null
    engine?.shutdown()
    engine = null
  }
  @ReactMethod fun close() { main.post { release() } }
  override fun invalidate() { close(); super.invalidate() }
}

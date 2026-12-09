package io.github.liguobao.dshremote

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.provider.OpenableColumns
import com.facebook.react.bridge.ActivityEventListener
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.WritableMap
import com.facebook.react.modules.core.DeviceEventManagerModule
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.InputStream
import java.util.UUID
import java.util.concurrent.Executors

/**
 * Receives Android ACTION_SEND / ACTION_SEND_MULTIPLE shares into JS.
 * content:// streams are copied into the app cache so the URI remains readable.
 */
class RemoteShareIntentModule(
  private val reactContext: ReactApplicationContext
) : ReactContextBaseJavaModule(reactContext), ActivityEventListener {

  private var pendingShare: WritableMap? = null
  private val consumedReceipts = LinkedHashSet<String>()
  private val shareExecutor = Executors.newSingleThreadExecutor { runnable ->
    Thread(runnable, "dsh-inbound-share").apply { isDaemon = true }
  }

  init {
    reactContext.addActivityEventListener(this)
    shareExecutor.execute { purgeExpiredShareCache() }
  }

  override fun getName(): String = "DshShareIntent"

  @ReactMethod
  fun getInitialShare(promise: Promise) {
    shareExecutor.execute {
      try {
        purgeExpiredShareCache()
        val currentActivity = reactContext.currentActivity
        val fromIntent = extractShare(currentActivity?.intent)
        if (fromIntent != null) {
          val intent = currentActivity?.intent
          currentActivity?.runOnUiThread { neutralizeShareIntent(intent) }
        }
        val payload = fromIntent ?: pendingShare
        pendingShare = null
        promise.resolve(payload)
      } catch (error: Throwable) {
        promise.reject("share_intent_failed", error)
      }
    }
  }

  override fun onNewIntent(intent: Intent) {
    shareExecutor.execute {
      var payload: WritableMap? = null
      try {
        purgeExpiredShareCache()
        payload = extractShare(intent)
        if (payload == null) return@execute
        reactContext.currentActivity?.runOnUiThread { neutralizeShareIntent(intent) }
          ?: neutralizeShareIntent(intent)
        if (reactContext.hasActiveReactInstance()) {
          reactContext
            .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
            .emit("onShareIntent", payload)
        } else {
          pendingShare = payload
        }
      } catch (_: Throwable) {
        // Keep the already-extracted payload; re-running extractShare after
        // neutralize / receipt consume would always return null.
        if (payload != null) pendingShare = payload
      }
    }
  }

  override fun onActivityResult(activity: Activity, requestCode: Int, resultCode: Int, data: Intent?) {}

  override fun invalidate() {
    super.invalidate()
    reactContext.removeActivityEventListener(this)
    shareExecutor.shutdownNow()
  }

  private fun extractShare(intent: Intent?): WritableMap? {
    if (intent == null) return null
    val action = intent.action ?: return null
    if (action != Intent.ACTION_SEND && action != Intent.ACTION_SEND_MULTIPLE) return null

    val receipt = receiptFor(intent)
    if (!consumedReceipts.add(receipt)) return null
    while (consumedReceipts.size > 32) {
      val first = consumedReceipts.firstOrNull() ?: break
      consumedReceipts.remove(first)
    }

    val texts = mutableListOf<String>()
    val textExtra = intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString()?.trim().orEmpty()
    if (textExtra.isNotEmpty()) texts.add(textExtra)
    val subject = intent.getCharSequenceExtra(Intent.EXTRA_SUBJECT)?.toString()?.trim().orEmpty()
    if (subject.isNotEmpty() && subject !in texts) texts.add(subject)

    val items = Arguments.createArray()
    val uris = mutableListOf<Uri>()
    when (action) {
      Intent.ACTION_SEND -> {
        @Suppress("DEPRECATION")
        val stream = intent.getParcelableExtra<Uri>(Intent.EXTRA_STREAM)
        if (stream != null) uris.add(stream)
      }
      Intent.ACTION_SEND_MULTIPLE -> {
        @Suppress("DEPRECATION")
        val streams = intent.getParcelableArrayListExtra<Uri>(Intent.EXTRA_STREAM)
        if (streams != null) uris.addAll(streams.filterNotNull())
      }
    }
    intent.clipData?.let { clip ->
      for (index in 0 until clip.itemCount) {
        val uri = clip.getItemAt(index)?.uri ?: continue
        if (uris.none { it == uri }) uris.add(uri)
      }
    }

    val defaultMime = intent.type?.takeIf { it.isNotBlank() && it != "*/*" }
    for (uri in uris) {
      val copied = copyUriToCache(uri, defaultMime) ?: continue
      items.pushMap(copied)
    }

    if (texts.isEmpty() && items.size() == 0) return null

    val payload = Arguments.createMap()
    payload.putString("id", receipt)
    val textArray = Arguments.createArray()
    for (text in texts) textArray.pushString(text)
    payload.putArray("texts", textArray)
    payload.putArray("items", items)
    return payload
  }

  private fun receiptFor(intent: Intent): String {
    // Android does not expose a stable share operation id. A private nonce keeps
    // cold-start getInitialShare and the same process's onNewIntent from double-delivering.
    val existing = intent.getStringExtra(RECEIPT_EXTRA)
    if (!existing.isNullOrBlank()) return existing
    val created = UUID.randomUUID().toString()
    intent.putExtra(RECEIPT_EXTRA, created)
    return created
  }

  private fun neutralizeShareIntent(intent: Intent?) {
    if (intent == null) return
    intent.action = Intent.ACTION_MAIN
    intent.removeExtra(Intent.EXTRA_TEXT)
    intent.removeExtra(Intent.EXTRA_SUBJECT)
    intent.removeExtra(Intent.EXTRA_STREAM)
    intent.clipData = null
    intent.type = null
  }

  private fun copyUriToCache(uri: Uri, defaultMime: String?): WritableMap? {
    val resolver = reactContext.contentResolver
    val mimeType = resolver.getType(uri) ?: defaultMime
    val displayName = queryDisplayName(uri) ?: uri.lastPathSegment ?: "shared"
    val safeName = sanitizeFileName(displayName, mimeType)
    val cacheDir = File(reactContext.cacheDir, INBOUND_SHARE_DIR).apply { mkdirs() }
    val target = File(cacheDir, "${UUID.randomUUID()}-$safeName")
    try {
      // Open while the share Intent grant is still valid; copy is bounded and off the UI thread.
      val input = openShareInputStream(uri) ?: return null
      input.use { stream ->
        FileOutputStream(target).use { output -> copyBounded(stream, output) }
      }
    } catch (_: Throwable) {
      target.delete()
      return null
    }
    if (!target.isFile || target.length() <= 0L) {
      target.delete()
      return null
    }

    val item = Arguments.createMap()
    // Uri.fromFile percent-encodes non-ASCII names so Expo File can open the cache copy.
    item.putString("uri", Uri.fromFile(target).toString())
    if (!mimeType.isNullOrBlank()) item.putString("mimeType", mimeType)
    item.putString("name", safeName)
    item.putDouble("size", target.length().toDouble())
    return item
  }

  private fun copyBounded(input: InputStream, output: FileOutputStream): Long {
    val buffer = ByteArray(COPY_BUFFER_BYTES)
    var total = 0L
    while (true) {
      val read = input.read(buffer)
      if (read < 0) break
      total += read
      if (total > MAX_SHARE_COPY_BYTES) {
        throw IllegalArgumentException("share_too_large")
      }
      output.write(buffer, 0, read)
    }
    return total
  }

  private fun openShareInputStream(uri: Uri): InputStream? {
    if (uri.scheme.equals("file", ignoreCase = true)) {
      // Keep a narrow OEM file:// fallback, but never read this app's private tree
      // (exported SEND targets could otherwise exfiltrate shared_prefs / databases).
      val path = uri.path ?: return null
      val file = try {
        File(path).canonicalFile
      } catch (_: Throwable) {
        return null
      }
      if (!file.isFile || !file.canRead()) return null
      if (isDeniedPrivateSharePath(file)) return null
      return FileInputStream(file)
    }
    // One-shot share grants are scoped to this Activity Intent; open fail-closed.
    return reactContext.contentResolver.openInputStream(uri)
  }

  private fun isDeniedPrivateSharePath(file: File): Boolean {
    val path = file.path
    val deniedRoots = linkedSetOf<String>()
    fun addRoot(raw: String?) {
      if (raw.isNullOrBlank()) return
      try {
        deniedRoots.add(File(raw).canonicalFile.path)
      } catch (_: Throwable) {
        deniedRoots.add(raw)
      }
    }
    addRoot(reactContext.applicationInfo.dataDir)
    addRoot(reactContext.filesDir?.path)
    addRoot(reactContext.cacheDir?.path)
    addRoot(reactContext.noBackupFilesDir?.path)
    addRoot("/proc")
    addRoot("/sys")
    return deniedRoots.any { root ->
      path == root || path.startsWith("$root/")
    }
  }

  private fun purgeExpiredShareCache() {
    val cacheDir = File(reactContext.cacheDir, INBOUND_SHARE_DIR)
    if (!cacheDir.isDirectory) return
    val cutoff = System.currentTimeMillis() - CACHE_TTL_MS
    cacheDir.listFiles()?.forEach { file ->
      if (file.isFile && file.lastModified() < cutoff) {
        file.delete()
      }
    }
  }

  private fun queryDisplayName(uri: Uri): String? {
    return try {
      reactContext.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
        if (!cursor.moveToFirst()) return@use null
        val index = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
        if (index < 0) null else cursor.getString(index)
      }
    } catch (_: Throwable) {
      null
    }
  }

  private fun sanitizeFileName(raw: String, mimeType: String?): String {
    var base = raw.substringAfterLast('/').substringAfterLast('\\')
      .replace(Regex("[\\x00-\\x1f\\x7f]"), "")
      .replace(Regex("[<>:\"|?*]"), "_")
      .trim()
      .trimEnd('.', ' ')
    if (base.isEmpty() || base == "." || base == "..") {
      val lower = mimeType?.lowercase().orEmpty()
      base = when {
        lower.startsWith("image/") -> "image"
        lower.startsWith("audio/") || lower.contains("mpegurl") -> "audio"
        else -> "file"
      }
    }
    if (!base.contains('.') && mimeType != null) {
      val ext = when (mimeType.lowercase().substringBefore(';').trim()) {
        "image/png" -> ".png"
        "image/jpeg" -> ".jpg"
        "image/webp" -> ".webp"
        "image/gif" -> ".gif"
        "audio/mpeg", "audio/mp3" -> ".mp3"
        "audio/mp4", "audio/x-m4a" -> ".m4a"
        "audio/aac", "audio/aacp" -> ".aac"
        "audio/wav", "audio/x-wav", "audio/wave" -> ".wav"
        "audio/ogg" -> ".ogg"
        "audio/opus" -> ".opus"
        "audio/flac" -> ".flac"
        "audio/amr" -> ".amr"
        "audio/3gpp" -> ".3gp"
        "audio/webm" -> ".webm"
        "audio/x-mpegurl", "audio/mpegurl" -> ".m3u"
        "application/vnd.apple.mpegurl", "application/x-mpegurl" -> ".m3u8"
        "application/pdf" -> ".pdf"
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document" -> ".docx"
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" -> ".xlsx"
        "application/vnd.openxmlformats-officedocument.presentationml.presentation" -> ".pptx"
        "application/msword" -> ".doc"
        "application/vnd.ms-excel" -> ".xls"
        "application/vnd.ms-powerpoint" -> ".ppt"
        "text/plain" -> ".txt"
        else -> ""
      }
      if (ext.isNotEmpty()) base = "$base$ext"
    }
    return base.take(180)
  }

  companion object {
    private const val RECEIPT_EXTRA = "io.github.liguobao.dshremote.SHARE_RECEIPT"
    private const val INBOUND_SHARE_DIR = "inbound-share"
    // Match the LAN/P2P workspace upload ceiling so staging never exceeds what Host can accept.
    private const val MAX_SHARE_COPY_BYTES = 1024L * 1024 * 1024
    private const val COPY_BUFFER_BYTES = 64 * 1024
    private const val CACHE_TTL_MS = 60L * 60 * 1000
  }
}

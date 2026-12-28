package io.github.liguobao.dshremote

import android.app.Activity
import android.app.Dialog
import android.content.ClipData
import android.content.ContentValues
import android.content.Intent
import android.graphics.Color
import android.media.MediaPlayer
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.view.Gravity
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.webkit.MimeTypeMap
import android.widget.FrameLayout
import android.widget.ImageButton
import android.widget.MediaController
import android.widget.VideoView
import com.facebook.react.bridge.*
import com.facebook.react.common.LifecycleState
import java.io.File
import java.util.concurrent.Executors

/** Publishes or plays only completed, bounded app-cache transfers. */
class RemoteDownloadsModule(private val context: ReactApplicationContext) : ReactContextBaseJavaModule(context), LifecycleEventListener {
  // The transfer enforces the current network quota. Bound local publication by the largest direct transfer.
  private val maxFileBytes = 1024L * 1024 * 1024
  private val worker = Executors.newSingleThreadExecutor()
  private val pending = mutableSetOf<Uri>()
  @Volatile private var closed = false
  private val videoName = Regex("""remote-video-[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}\.(mp4|mov|m4v|3gp|webm|mkv)""")
  private var playback: Playback? = null

  init {
    context.addLifecycleEventListener(this)
  }

  override fun getName() = "DshRemoteDownloads"
  override fun getConstants(): Map<String, Any> = mapOf("supported" to (Build.VERSION.SDK_INT >= 29))

  // Playback and settlement stay on the UI thread. JS removes the file after settlement.
  private inner class Playback(val uri: String, activity: Activity, val promise: Promise) {
    private val dialog = Dialog(activity, android.R.style.Theme_Material_NoActionBar_Fullscreen)
    private val video = VideoView(dialog.context)

    fun show(file: File) {
      val root = FrameLayout(dialog.context)
      root.setBackgroundColor(Color.BLACK)
      root.fitsSystemWindows = true
      root.addView(video, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT, Gravity.CENTER))
      val close = ImageButton(dialog.context).apply {
        setImageResource(android.R.drawable.ic_menu_close_clear_cancel)
        contentDescription = context.getString(android.R.string.cancel)
        setOnClickListener { finish() }
      }
      val size = (48 * root.resources.displayMetrics.density).toInt()
      root.addView(close, FrameLayout.LayoutParams(size, size, Gravity.TOP or Gravity.END))
      dialog.setContentView(root)
      dialog.setOnDismissListener { finish() }
      video.setMediaController(MediaController(dialog.context))
      video.setOnInfoListener { _, what, _ ->
        if (what == MediaPlayer.MEDIA_INFO_VIDEO_NOT_PLAYING) finish(failed = true)
        true
      }
      video.setOnErrorListener { _, _, _ ->
        finish(failed = true)
        true
      }
      video.setVideoURI(Uri.fromFile(file))
      dialog.show()
      video.start()
    }

    fun finish(failed: Boolean = false) {
      if (playback !== this) return
      playback = null
      dialog.setOnDismissListener(null)
      runCatching { video.stopPlayback() }
      runCatching { dialog.dismiss() }
      if (failed) promise.reject("VIDEO_FAILED", "Could not play this video")
      else promise.resolve(null)
    }
  }

  @ReactMethod
  fun playVideo(uri: String, promise: Promise) {
    context.runOnUiQueueThread {
      if (playback != null) {
        promise.reject("VIDEO_FAILED", "Another video is already playing")
        return@runOnUiQueueThread
      }
      try {
        val activity = requireNotNull(context.currentActivity)
        check(!closed && context.lifecycleState == LifecycleState.RESUMED && !activity.isFinishing && !activity.isDestroyed)
        val source = Uri.parse(uri)
        require(source.scheme == "file" && source.authority.isNullOrEmpty() && source.query == null && source.fragment == null)
        val file = File(requireNotNull(source.path))
        val cache = context.cacheDir.canonicalFile
        require(videoName.matches(file.name) && file.parentFile?.canonicalFile == cache)
        require(file.canonicalFile == File(cache, file.name) && file.isFile && file.length() in 1L..maxFileBytes)
        val player = Playback(uri, activity, promise)
        playback = player
        player.show(file)
      } catch (_: Exception) {
        playback?.finish(failed = true) ?: promise.reject("VIDEO_FAILED", "Could not open this video")
      }
    }
  }

  @ReactMethod
  fun stopVideo(uri: String, promise: Promise) {
    context.runOnUiQueueThread {
      playback?.takeIf { it.uri == uri }?.finish()
      promise.resolve(null)
    }
  }

  @ReactMethod
  fun mimeForExtension(extension: String, promise: Promise) {
    promise.resolve(MimeTypeMap.getSingleton().getMimeTypeFromExtension(extension))
  }

  // The viewer supplies an Expo FileProvider URI or a verified MediaStore/SAF export.
  // Only the explicit "Open with" action overrides the user's default viewer.
  @ReactMethod
  fun chooseFileViewer(uri: String, mimeType: String, title: String, promise: Promise) {
    launchFile(uri, mimeType, title, false, promise)
  }

  @ReactMethod
  fun openDownload(uri: String, mimeType: String, promise: Promise) {
    launchFile(uri, mimeType, null, false, promise)
  }

  @ReactMethod
  fun shareDownload(uri: String, mimeType: String, title: String, promise: Promise) {
    launchFile(uri, mimeType, title, true, promise)
  }

  private fun launchFile(uri: String, mimeType: String, title: String?, share: Boolean, promise: Promise) {
    context.runOnUiQueueThread {
      try {
        val activity = requireNotNull(context.currentActivity)
        check(!closed && context.lifecycleState == LifecycleState.RESUMED && !activity.isFinishing && !activity.isDestroyed)
        val source = Uri.parse(uri)
        require(source.scheme == "content" && !source.authority.isNullOrEmpty())
        val intent = if (share) {
          Intent(Intent.ACTION_SEND).apply {
            type = mimeType
            putExtra(Intent.EXTRA_STREAM, source)
          }
        } else {
          Intent(Intent.ACTION_VIEW).setDataAndType(source, mimeType)
        }
        intent.clipData = ClipData.newRawUri(null, source)
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        activity.startActivity(if (title == null) intent else Intent.createChooser(intent, title))
        promise.resolve(null)
      } catch (_: Exception) {
        promise.reject("FILE_CHOOSER_FAILED", "Could not open the file chooser")
      }
    }
  }

  override fun onHostResume() = Unit
  override fun onHostPause() { playback?.finish() }
  override fun onHostDestroy() { playback?.finish() }

  // Pre-cache exports have no version receipt. Only detect app-owned, published files
  // in Downloads so the UI can ask before creating another copy. Never infer identity here.
  @ReactMethod
  fun hasPriorExport(name: String, bytes: Double, promise: Promise) {
    worker.execute {
      val found = runCatching {
        if (Build.VERSION.SDK_INT < 29 || !bytes.isFinite() || bytes < 0 || bytes > maxFileBytes) return@runCatching false
        val columns = arrayOf(MediaStore.Downloads._ID)
        val selection = "${MediaStore.Downloads.DISPLAY_NAME} = ? AND ${MediaStore.Downloads.SIZE} = ? AND " +
          "${MediaStore.Downloads.OWNER_PACKAGE_NAME} = ? AND ${MediaStore.Downloads.IS_PENDING} = 0 AND " +
          "${MediaStore.Downloads.RELATIVE_PATH} = ?"
        val args = arrayOf(name, bytes.toLong().toString(), context.packageName, Environment.DIRECTORY_DOWNLOADS + "/")
        context.contentResolver.query(MediaStore.Downloads.EXTERNAL_CONTENT_URI, columns, selection, args, null)
          ?.use { it.moveToFirst() } ?: false
      }.getOrDefault(false)
      promise.resolve(found)
    }
  }

  @ReactMethod
  fun prepare(source: String, name: String, promise: Promise) {
    worker.execute {
      var target: Uri? = null
      try {
        check(Build.VERSION.SDK_INT >= 29)
        val sourceUri = Uri.parse(source)
        require(sourceUri.scheme == "file")
        val file = File(requireNotNull(sourceUri.path)).canonicalFile
        require(file.parentFile == context.cacheDir.canonicalFile && file.name.startsWith("workspace-download-"))
        require(file.isFile && file.length() <= maxFileBytes)
        require(name.isNotBlank() && name != "." && name != ".." && !name.any { it == '/' || it == '\\' || it.code < 32 })
        val mime = MimeTypeMap.getSingleton().getMimeTypeFromExtension(name.substringAfterLast('.', "").lowercase()) ?: "application/octet-stream"
        val values = ContentValues().apply {
          put(MediaStore.Downloads.DISPLAY_NAME, name)
          put(MediaStore.Downloads.MIME_TYPE, mime)
          put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS)
          put(MediaStore.Downloads.IS_PENDING, 1)
        }
        target = requireNotNull(context.contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values))
        file.inputStream().use { input ->
          requireNotNull(context.contentResolver.openOutputStream(target, "w")).use { output ->
            val buffer = ByteArray(64 * 1024)
            var total = 0L
            while (true) {
              val count = input.read(buffer)
              if (count < 0) break
              total += count
              check(total <= maxFileBytes)
              output.write(buffer, 0, count)
            }
          }
        }
        synchronized(pending) {
          check(!closed)
          pending.add(target)
        }
        promise.resolve(target.toString())
      } catch (_: Exception) {
        target?.let { runCatching { context.contentResolver.delete(it, null, null) } }
        promise.reject("DOWNLOAD_FAILED", "Could not save file to Downloads")
      }
    }
  }

  @ReactMethod
  fun finish(value: String, publish: Boolean, promise: Promise) {
    worker.execute {
      val uri = Uri.parse(value)
      try {
        synchronized(pending) {
          require(pending.contains(uri))
          if (publish) {
            check(!closed)
            check(context.contentResolver.update(uri, ContentValues().apply { put(MediaStore.Downloads.IS_PENDING, 0) }, null, null) == 1)
          } else context.contentResolver.delete(uri, null, null)
          pending.remove(uri)
        }
        promise.resolve(null)
      } catch (_: Exception) {
        synchronized(pending) {
          if (pending.remove(uri)) runCatching { context.contentResolver.delete(uri, null, null) }
        }
        promise.reject("DOWNLOAD_FAILED", "Could not finalize download")
      }
    }
  }

  override fun invalidate() {
    closed = true
    context.removeLifecycleEventListener(this)
    context.runOnUiQueueThread { playback?.finish() }
    synchronized(pending) {
      pending.forEach { runCatching { context.contentResolver.delete(it, null, null) } }
      pending.clear()
    }
    worker.shutdown()
    super.invalidate()
  }
}

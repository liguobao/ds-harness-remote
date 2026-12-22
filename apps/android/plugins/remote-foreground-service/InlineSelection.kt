package io.github.liguobao.dshremote

import android.content.ClipData
import android.content.ClipboardManager
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.Path
import android.graphics.PointF
import android.graphics.Rect
import android.view.ActionMode
import android.view.Menu
import android.view.MenuItem
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.view.ViewConfiguration
import android.view.ViewTreeObserver
import android.view.accessibility.AccessibilityManager
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import android.widget.EditText
import android.widget.ScrollView
import android.widget.TextView
import kotlin.math.abs

/** Use the real Layout of each mounted prose block, without flattening the chat into an editor. */
internal class InlineSelection private constructor(
  private val origin: TextView,
  private val blocks: List<TextView>,
  private val group: String,
) : View(origin.context), ViewTreeObserver.OnPreDrawListener {
  private data class Edge(val block: Int, val offset: Int)
  private val root = origin.rootView as ViewGroup
  private val initial = blocks.indexOf(origin)
  private var start = Edge(initial, minOf(origin.selectionStart, origin.selectionEnd))
  private var end = Edge(initial, maxOf(origin.selectionStart, origin.selectionEnd))
  private val initialText = blocks.map { it.text.toString() }
  private val density = resources.displayMetrics.density
  private val paint = Paint(Paint.ANTI_ALIAS_FLAG)
  private val path = Path()
  private val location = IntArray(2)
  private val leftHandle = PointF()
  private val rightHandle = PointF()
  private var dragging: PointF? = null
  private var mode: ActionMode? = null
  private var onClose: (() -> Unit)? = null
  private val viewport = Rect()
  private var scrollPending = false
  private var dragX = 0f
  private var dragY = 0f
  private val scroll = generateSequence(origin.parent) { it.parent }.filterIsInstance<ScrollView>().firstOrNull()

  fun show(done: () -> Unit) {
    // Cancelling a long press before ActionMode starts can leave a local highlight.
    (origin.text as? android.text.Spannable)?.let { android.text.Selection.removeSelection(it) }
    onClose = done
    root.addView(this, ViewGroup.LayoutParams(-1, -1))
    updateViewport()
    viewTreeObserver.addOnPreDrawListener(this)
    mode = startActionMode(actions, ActionMode.TYPE_FLOATING)
    if (mode == null) close()
  }

  fun close() {
    val done = onClose ?: return
    onClose = null
    removeCallbacks(autoScroll)
    viewTreeObserver.removeOnPreDrawListener(this)
    mode?.finish()
    root.removeView(this)
    done()
  }

  override fun onPreDraw(): Boolean {
    // Never retain a selection across a recycled list row, a new turn or a changed stream.
    if (blocks.any { !it.isShown || it.layout == null } || marker(origin) != group) {
      post { close() }
    }
    return true
  }

  private fun position(tv: TextView) {
    tv.getLocationInWindow(location)
    location[0] += tv.totalPaddingLeft - tv.scrollX
    location[1] += tv.totalPaddingTop - tv.scrollY
  }

  private fun locate(edge: Edge, point: PointF) {
    val tv = blocks[edge.block]
    val layout = tv.layout ?: return
    position(tv)
    val offset = edge.offset.coerceIn(0, layout.text.length)
    point.set(location[0] + layout.getPrimaryHorizontal(offset),
      location[1] + layout.getLineBottom(layout.getLineForOffset(offset)).toFloat())
  }

  private fun updateViewport() {
    viewport.set(0, 0, root.width, root.height)
    scroll?.getGlobalVisibleRect(viewport)
    val bars = ViewCompat.getRootWindowInsets(root)?.getInsets(
      WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.ime()
    ) ?: return
    viewport.intersect(bars.left, bars.top, root.width - bars.right, root.height - bars.bottom)
  }

  override fun onDraw(canvas: Canvas) {
    updateViewport()
    canvas.clipRect(viewport)
    paint.color = origin.highlightColor
    for (i in start.block..end.block) {
      val tv = blocks[i]
      val layout = tv.layout ?: continue
      val from = if (i == start.block) start.offset else 0
      val to = if (i == end.block) end.offset else layout.text.length
      if (from >= to || to > layout.text.length) continue
      position(tv)
      layout.getSelectionPath(from, to, path)
      path.offset(location[0].toFloat(), location[1].toFloat())
      canvas.drawPath(path, paint)
    }
    paint.color = origin.highlightColor or android.graphics.Color.BLACK
    locate(start, leftHandle)
    locate(end, rightHandle)
    for (handle in listOf(leftHandle, rightHandle)) {
      val x = handle.x + (if (handle === leftHandle) -1 else 1) * 7 * density
      canvas.drawCircle(x, handle.y + 9 * density, 9 * density, paint)
      canvas.drawRect(minOf(x, handle.x), handle.y, maxOf(x, handle.x), handle.y + 9 * density, paint)
    }
  }

  fun beginDrag(backwards: Boolean) {
    dragging = if (backwards) leftHandle else rightHandle
    mode?.hide(-1L)
  }

  override fun onTouchEvent(event: MotionEvent): Boolean {
    if (event.actionMasked == MotionEvent.ACTION_DOWN) {
      val nearest = listOf(leftHandle, rightHandle).minBy { abs(it.x - event.x) + abs(it.y + 9 * density - event.y) }
      if (abs(nearest.x - event.x) > 26 * density || abs(nearest.y + 9 * density - event.y) > 24 * density) {
        close()
        return false
      }
      beginDrag(nearest === leftHandle)
      return true
    }
    if (dragging == null) return false
    if (event.actionMasked == MotionEvent.ACTION_MOVE) {
      dragX = event.x
      dragY = event.y
      moveHandle()
      if (!scrollPending) {
        scrollPending = true
        postOnAnimation(autoScroll)
      }
    } else if (event.actionMasked == MotionEvent.ACTION_UP || event.actionMasked == MotionEvent.ACTION_CANCEL) {
      val handle = dragging ?: return true
      locate(if (handle === leftHandle) start else end, handle)
      val overflow = when {
        handle.y + 22 * density > viewport.bottom -> handle.y + 22 * density - viewport.bottom
        handle.y - 26 * density < viewport.top -> handle.y - 26 * density - viewport.top
        else -> 0f
      }
      scroll?.scrollBy(0, overflow.toInt())
      invalidate()
      dragging = null
      scrollPending = false
      removeCallbacks(autoScroll)
      mode?.hide(0)
      mode?.invalidateContentRect()
    }
    return true
  }

  private val autoScroll = object : Runnable {
    override fun run() {
      scrollPending = false
      val container = scroll ?: return
      if (dragging == null || !isAttachedToWindow) return
      position(blocks.first())
      val top = location[1]
      position(blocks.last())
      val bottom = location[1] + blocks.last().height
      val delta = when {
        dragY < viewport.top + 40 * density && top < viewport.top -> -6
        dragY > viewport.bottom - 40 * density && bottom > viewport.bottom -> 6
        else -> return
      }
      val before = container.scrollY
      container.scrollBy(0, (delta * density).toInt())
      if (before == container.scrollY) return
      moveHandle()
      scrollPending = true
      postOnAnimation(this)
    }
  }

  private fun moveHandle() {
    val handle = dragging ?: return
    val y = dragY - 14 * density
    val index = blocks.indices.minBy {
      val tv = blocks[it]
      position(tv)
      maxOf(location[1] - y, y - location[1] - tv.height, 0f)
    }
    val tv = blocks[index]
    position(tv)
    val layout = tv.layout ?: return
    val line = layout.getLineForVertical((y - location[1]).toInt())
    val edge = Edge(index, layout.getOffsetForHorizontal(line, dragX - location[0]))
    if (handle === leftHandle && (index < end.block || index == end.block && edge.offset < end.offset)) start = edge
    if (handle === rightHandle && (index > start.block || index == start.block && edge.offset > start.offset)) end = edge
    invalidate()
  }

  private fun selectedText(): String = (start.block..end.block).joinToString("\n\n") { i ->
    val text = initialText[i]
    text.substring(if (i == start.block) start.offset else 0, if (i == end.block) end.offset else text.length)
  }.replace(linkGlyph, "")

  private val actions = object : ActionMode.Callback2() {
    override fun onCreateActionMode(mode: ActionMode, menu: Menu): Boolean {
      menu.add(0, android.R.id.copy, 0, android.R.string.copy).setShowAsAction(MenuItem.SHOW_AS_ACTION_ALWAYS)
      menu.add(0, R.string.ask_agent_process_text, 1, R.string.ask_agent_process_text).setShowAsAction(MenuItem.SHOW_AS_ACTION_ALWAYS)
      menu.add(0, android.R.id.selectAll, 2, android.R.string.selectAll)
      menu.add(0, R.string.expand_selection_action, 3, R.string.expand_selection_action)
      return true
    }

    override fun onPrepareActionMode(mode: ActionMode, menu: Menu) = false
    override fun onDestroyActionMode(mode: ActionMode) { close() }
    override fun onGetContentRect(mode: ActionMode, view: View, outRect: Rect) {
      locate(start, leftHandle)
      locate(end, rightHandle)
      val anchor = if (leftHandle.y < viewport.top) rightHandle else leftHandle
      val x = anchor.x.toInt()
      val y = anchor.y.toInt().coerceIn(viewport.top, viewport.bottom.coerceAtLeast(viewport.top))
      outRect.set(x, y - (28 * density).toInt(), x + 1, y + (20 * density).toInt())
    }

    override fun onActionItemClicked(mode: ActionMode, item: MenuItem): Boolean {
      if (blocks.indices.any { !blocks[it].isShown || marker(blocks[it]) != group || blocks[it].text.toString() != initialText[it] }) {
        close()
        return true
      }
      when (item.itemId) {
        android.R.id.copy -> context.getSystemService(ClipboardManager::class.java)
          .setPrimaryClip(ClipData.newPlainText(null, selectedText()))
        R.string.ask_agent_process_text -> RemoteProcessTextModule.askAgent(selectedText())
        R.string.expand_selection_action -> {
          // Keep UTF-16 offsets in the raw snapshot. JS removes link glyphs and
          // adjusts both offsets together when projecting onto the message.
          val snapshot = initialText.subList(start.block, end.block + 1).joinToString("\n\n")
          val endOffset = snapshot.length - initialText[end.block].length + end.offset
          RemoteProcessTextModule.emitExpandSelection(snapshot, start.offset, endOffset)
        }
        android.R.id.selectAll -> {
          start = Edge(0, 0)
          end = Edge(blocks.lastIndex, initialText.last().length)
          invalidate()
          mode.invalidateContentRect()
          return true
        }
      }
      close()
      return true
    }
  }

  companion object {
    private val linkGlyph = Regex("\u2066[\uE000-\uE008]\u2069\u00a0?")
    private fun marker(view: View): String? = generateSequence(view) { it.parent as? View }
      .mapNotNull { it.getTag(com.facebook.react.R.id.view_tag_native_id) as? String }
      .firstOrNull { it.startsWith("dsh-prose-") }

    fun canSelect(origin: TextView): Boolean =
      origin.hasSelection() && origin.isAttachedToWindow && origin !is EditText &&
        marker(origin) != null &&
        origin.context.getSystemService(AccessibilityManager::class.java)?.isTouchExplorationEnabled != true

    fun create(origin: TextView): InlineSelection? {
      if (!canSelect(origin)) return null
      val group = marker(origin) ?: return null
      val blocks = mutableListOf<TextView>()
      fun visit(view: View) {
        if (view.visibility != VISIBLE) return
        if (view is TextView && view !is EditText && view.isTextSelectable &&
            view.layout != null && view.text.isNotEmpty() && marker(view) == group) blocks.add(view)
        if (view is ViewGroup) for (i in 0 until view.childCount) visit(view.getChildAt(i))
      }
      visit(origin.rootView)
      if (blocks.size < 2 || origin !in blocks) return null
      return InlineSelection(origin, blocks, group)
    }
  }
}

// Android can defer the floating ActionMode until finger-up. Intercept the first
// drag only after a TextView has selected a word under the original long press.
internal class ProseGesture(context: android.content.Context) {
  private val slop = ViewConfiguration.get(context).scaledTouchSlop
  private val bounds = Rect()
  private var downX = 0f
  private var downY = 0f
  private var downTime = 0L
  private var candidate = false
  private var captured = false

  fun dispatch(
    event: MotionEvent,
    active: InlineSelection?,
    findOrigin: () -> TextView?,
    takeOver: (InlineSelection) -> Unit,
  ): Boolean {
    when (event.actionMasked) {
      MotionEvent.ACTION_DOWN -> {
        downX = event.x
        downY = event.y
        downTime = event.eventTime
        candidate = active == null
        captured = false
      }
      MotionEvent.ACTION_POINTER_DOWN -> candidate = false
      MotionEvent.ACTION_MOVE -> if (candidate) {
        val dx = event.x - downX
        val dy = event.y - downY
        val withinSlop = abs(dx) <= slop && abs(dy) <= slop
        if (!withinSlop) candidate = false
        if (event.eventTime - downTime < ViewConfiguration.getLongPressTimeout()) return false
        // Even a one-pixel MOVE starts TextView's magnifier. Its drag controller
        // dismisses on UP, but our later handoff sends CANCEL. Keep jitter away
        // from the native selection without starting a drag or swallowing UP.
        if (withinSlop) {
          if (active != null) return true
          val tv = findOrigin() ?: return false
          return tv.getGlobalVisibleRect(bounds) && bounds.contains(downX.toInt(), downY.toInt()) &&
            InlineSelection.canSelect(tv)
        }
        val selection = active ?: run {
          val tv = findOrigin() ?: return false
          if (!tv.getGlobalVisibleRect(bounds) || !bounds.contains(downX.toInt(), downY.toInt())) return false
          InlineSelection.create(tv) ?: return false
        }
        takeOver(selection)
        captured = true
        selection.beginDrag(if (abs(dy) > slop) dy < 0 else dx < 0)
        selection.onTouchEvent(event)
        return true
      }
    }
    if (!captured) return false
    active?.onTouchEvent(event)
    if (event.actionMasked == MotionEvent.ACTION_UP || event.actionMasked == MotionEvent.ACTION_CANCEL) captured = false
    return true
  }
}

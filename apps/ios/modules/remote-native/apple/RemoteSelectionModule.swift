import ExpoModulesCore
import UIKit

public final class RemoteSelectionModule: Module {
  public func definition() -> ModuleDefinition {
    Name("DshInlineSelection")
    View(ProseView.self) {
      Events("onAsk", "onActiveChange")
      Prop("groupId") { (view: ProseView, id: String) in view.groupId = id }
      Prop("askTitle") { (view: ProseView, title: String?) in view.askTitle = title }
    }
  }
}

// UIKit text positions use UTF-16 offsets throughout, including the paragraph separators.
private final class Position: UITextPosition {
  let index: Int
  init(_ index: Int) { self.index = index }
}

private final class Span: UITextRange {
  let lower: Int
  let upper: Int
  init(_ a: Int, _ b: Int) { lower = min(a, b); upper = max(a, b) }
  override var start: UITextPosition { Position(lower) }
  override var end: UITextPosition { Position(upper) }
  override var isEmpty: Bool { lower == upper }
}

private final class Highlight: UITextSelectionRect {
  let box: CGRect
  let first: Bool
  let last: Bool
  let direction: NSWritingDirection
  init(_ box: CGRect, first: Bool, last: Bool, direction: NSWritingDirection) {
    self.box = box
    self.first = first
    self.last = last
    self.direction = direction
  }
  override var rect: CGRect { box }
  override var writingDirection: NSWritingDirection { direction }
  override var containsStart: Bool { first }
  override var containsEnd: Bool { last }
  override var isVertical: Bool { false }
}

// A detached TextKit layout for each mounted paragraph keeps hit testing local.
// No text view is inserted over Markdown links, images or tool controls.
@MainActor private final class Paragraph {
  weak var source: UIView?
  let offset: Int
  let layout = UITextView(usingTextLayoutManager: false)
  var limit: Int { offset + layout.textStorage.length }

  init(_ source: UIView, text: NSAttributedString, offset: Int) {
    self.source = source
    self.offset = offset
    layout.frame = source.bounds
    layout.textContainerInset = .zero
    layout.textContainer.lineFragmentPadding = 0
    layout.isScrollEnabled = false
    layout.isEditable = false
    layout.attributedText = text
    layout.layoutManager.ensureLayout(for: layout.textContainer)
  }

  func position(_ index: Int) -> UITextPosition {
    layout.position(from: layout.beginningOfDocument, offset: min(limit, max(offset, index)) - offset)
      ?? layout.endOfDocument
  }
}

private final class ProseView: ExpoView, UITextInput, UITextInteractionDelegate, UIEditMenuInteractionDelegate, UIGestureRecognizerDelegate {
  private lazy var menu = UIEditMenuInteraction(delegate: self)
  let onActiveChange = EventDispatcher()
  let onAsk = EventDispatcher()
  var askTitle: String?
  var groupId = "" { didSet { if oldValue != groupId { clear() } } }
  private var paragraphs: [Paragraph] = []
  private var body: NSString = ""
  private let interaction = UITextInteraction(for: .nonEditable)

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    interaction.textInput = self
    interaction.delegate = self
    addInteraction(interaction)
    addInteraction(menu)
    let press = UILongPressGestureRecognizer(target: self, action: #selector(startSelection(_:)))
    addGestureRecognizer(press)
    for gesture in interaction.gesturesForFailureRequirements {
      gesture.require(toFail: press)
    }
  }

  private lazy var drag: UILongPressGestureRecognizer = {
    let gesture = UILongPressGestureRecognizer(target: self, action: #selector(adjust(_:)))
    gesture.minimumPressDuration = 0
    gesture.delegate = self
    return gesture
  }()
  private lazy var dismiss: UITapGestureRecognizer = {
    let gesture = UITapGestureRecognizer(target: self, action: #selector(clear))
    gesture.cancelsTouchesInView = false
    return gesture
  }()
  private var movingStart = false
  private weak var scroll: UIScrollView?
  private var timer: CADisplayLink?
  private weak var tracking: UIGestureRecognizer?

  func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
    guard gestureRecognizer === drag, let range = selectedTextRange else { return false }
    let point = touch.location(in: self)
    let a = caretRect(for: range.start), b = caretRect(for: range.end)
    let left = hypot(point.x - a.midX, point.y - a.minY)
    let right = hypot(point.x - b.midX, point.y - b.maxY)
    movingStart = left < right
    return min(left, right) <= 25
  }

  @objc private func adjust(_ gesture: UILongPressGestureRecognizer) {
    switch gesture.state {
    case .began:
      menu.dismissMenu()
      track(gesture)
    case .changed: extend(gesture)
    case .ended: finish()
    case .cancelled, .failed: clear()
    default: break
    }
  }

  private func track(_ gesture: UIGestureRecognizer) {
    tracking = gesture
    timer?.invalidate()
    let link = CADisplayLink(target: self, selector: #selector(scrollAtEdge))
    link.add(to: .main, forMode: .common)
    timer = link
  }

  @objc private func scrollAtEdge() {
    guard let gesture = tracking, let scroll, let window else { return }
    let y = gesture.location(in: window).y
    let box = scroll.convert(scroll.bounds, to: window).intersection(window.bounds)
    let step: CGFloat = y < box.minY + 36 ? -4 : y > box.maxY - 36 ? 4 : 0
    guard step != 0, let first = paragraphs.first?.source, let last = paragraphs.last?.source else { return }
    let top = first.convert(first.bounds, to: window).minY
    let bottom = last.convert(last.bounds, to: window).maxY
    guard step < 0 ? top < box.minY : bottom > box.maxY else { return }
    let limit = scroll.contentSize.height - scroll.bounds.height + scroll.adjustedContentInset.bottom
    scroll.contentOffset.y = max(-scroll.adjustedContentInset.top, min(limit, scroll.contentOffset.y + step))
    extend(gesture)
  }

  private func extend(_ gesture: UIGestureRecognizer) {
    guard let pos = closestPosition(to: gesture.location(in: self)), let range = selectedTextRange else { return }
    let i = index(pos)
    let next: Span
    if let anchor {
      next = Span(min(index(anchor.start), i), max(index(anchor.end), i))
    } else if movingStart && i < index(range.end) {
      next = Span(i, index(range.end))
    } else if !movingStart && i > index(range.start) {
      next = Span(index(range.start), i)
    } else { return }
    inputDelegate?.selectionWillChange(self)
    selectedTextRange = next
    inputDelegate?.selectionDidChange(self)
  }

  private func finish() {
    timer?.invalidate()
    timer = nil
    tracking = nil
    anchor = nil
    guard let range = selectedTextRange else { return }
    let rect = firstRect(for: range)
    menu.presentEditMenu(with: UIEditMenuConfiguration(identifier: nil, sourcePoint: CGPoint(x: rect.midX, y: rect.minY)))
  }

  private var anchor: UITextRange?

  @objc private func startSelection(_ press: UILongPressGestureRecognizer) {
    let point = press.location(in: self)
    switch press.state {
    case .began:
      guard interactionShouldBegin(interaction, at: point), let pos = closestPosition(to: point) else { return }
      let word = tokenizer.rangeEnclosingPosition(pos, with: .word, inDirection: UITextDirection.storage(.forward))
        ?? characterRange(at: point)
      guard let word else { return }
      anchor = word
      becomeFirstResponder()
      inputDelegate?.selectionWillChange(self)
      selectedTextRange = word
      inputDelegate?.selectionDidChange(self)
      track(press)
    case .changed: extend(press)
    case .ended: finish()
    case .cancelled, .failed:
      anchor = nil
      clear()
    default: break
    }
  }

  func editMenuInteraction(_ interaction: UIEditMenuInteraction, menuFor configuration: UIEditMenuConfiguration, suggestedActions: [UIMenuElement]) -> UIMenu? {
    guard let range = selectedTextRange else { return nil }
    return editMenu(for: range, suggestedActions: suggestedActions)
  }

  override var canBecomeFirstResponder: Bool { true }
  override func didMoveToWindow() {
    super.didMoveToWindow()
    if window == nil { clear() }
  }

  @objc private func clear() {
    timer?.invalidate()
    timer = nil
    tracking = nil
    anchor = nil
    menu.dismissMenu()
    selectedTextRange = nil
    if isFirstResponder { resignFirstResponder() }
    paragraphs.removeAll()
    body = ""
  }

  // Only marked SelectableText leaves inside this turn participate. Re-read the
  // mounted list on demand so an offscreen cell cannot outlive its source.
  func interactionShouldBegin(_ interaction: UITextInteraction, at point: CGPoint) -> Bool {
    guard !groupId.isEmpty, let window else { return false }
    if isFirstResponder, selectedTextRange != nil { return true }
    var nodes: [UIView] = []
    func collect(_ view: UIView, inside: Bool) {
      guard !view.isHidden, view.alpha > 0 else { return }
      let include = (view as? ProseView).map { $0.groupId == groupId } ?? inside
      if include, view.accessibilityIdentifier == "dsh-selectable-prose" {
        nodes.append(view)
        return
      }
      for child in view.subviews { collect(child, inside: include) }
    }
    var root: UIView = self
    while let parent = root.superview, !(root is UIScrollView) { root = parent }
    scroll = root as? UIScrollView
    collect(root, inside: false)
    guard nodes.contains(where: { $0.convert($0.bounds, to: self).contains(point) }) else { return false }
    nodes.sort {
      let a = $0.convert($0.bounds, to: window), b = $1.convert($1.bounds, to: window)
      return a.minY == b.minY ? a.minX < b.minX : a.minY < b.minY
    }
    let text = NSMutableString()
    paragraphs.removeAll()
    for node in nodes {
      let getter = #selector(getter: UILabel.attributedText)
      guard node.responds(to: getter),
            let value = node.perform(getter)?.takeUnretainedValue() as? NSAttributedString,
            value.length > 0 else { continue }
      if text.length > 0 { text.append("\n\n") }
      paragraphs.append(Paragraph(node, text: value, offset: text.length))
      text.append(value.string)
    }
    body = text
    return hasText
  }

  override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
    if action == #selector(copy(_:)) { return selectedTextRange?.isEmpty == false }
    if action == #selector(selectAll(_:)) { return hasText }
    return false
  }

  override func copy(_ sender: Any?) {
    guard let range = selectedTextRange, let value = text(in: range), !value.isEmpty else { return }
    UIPasteboard.general.string = value
    clear()
  }

  override func selectAll(_ sender: Any?) {
    inputDelegate?.selectionWillChange(self)
    selectedTextRange = Span(0, body.length)
    inputDelegate?.selectionDidChange(self)
  }

  func editMenu(for textRange: UITextRange, suggestedActions: [UIMenuElement]) -> UIMenu? {
    guard let askTitle else { return UIMenu(children: suggestedActions) }
    let ask = UIAction(title: askTitle) { [weak self] _ in
      guard let self, let range = self.selectedTextRange, let value = self.text(in: range) else { return }
      self.clear()
      self.onAsk(["text": value])
    }
    return UIMenu(children: suggestedActions + [ask])
  }

  weak var inputDelegate: UITextInputDelegate?
  lazy var tokenizer: UITextInputTokenizer = UITextInputStringTokenizer(textInput: self)
  var selectedTextRange: UITextRange? {
    didSet {
      let active = selectedTextRange?.isEmpty == false
      if active != (oldValue?.isEmpty == false) {
        if active {
          window?.addGestureRecognizer(drag)
          window?.addGestureRecognizer(dismiss)
        } else {
          drag.view?.removeGestureRecognizer(drag)
          dismiss.view?.removeGestureRecognizer(dismiss)
        }
        onActiveChange(["active": active])
      }
      if #available(iOS 17.0, *) {
        var display = interactions.compactMap { $0 as? UITextSelectionDisplayInteraction }.first
        if display == nil, selectedTextRange != nil {
          let created = UITextSelectionDisplayInteraction(textInput: self, delegate: self)
          addInteraction(created)
          display = created
        }
        display?.isActivated = selectedTextRange?.isEmpty == false
        display?.setNeedsSelectionUpdate()
      }
    }
  }
  var markedTextRange: UITextRange? { nil }
  var markedTextStyle: [NSAttributedString.Key: Any]?
  var hasText: Bool { body.length > 0 }
  var beginningOfDocument: UITextPosition { Position(0) }
  var endOfDocument: UITextPosition { Position(body.length) }
  func insertText(_ text: String) {}
  func deleteBackward() {}
  func setMarkedText(_ markedText: String?, selectedRange: NSRange) {}
  func unmarkText() {}
  func replace(_ range: UITextRange, withText text: String) {}
  func setBaseWritingDirection(_ writingDirection: NSWritingDirection, for range: UITextRange) {}
  func baseWritingDirection(for position: UITextPosition, in direction: UITextStorageDirection) -> NSWritingDirection { .natural }

  private func index(_ position: UITextPosition) -> Int {
    min(body.length, max(0, (position as? Position)?.index ?? 0))
  }

  func text(in range: UITextRange) -> String? {
    let a = index(range.start), b = index(range.end)
    return body.substring(with: NSRange(location: a, length: max(0, b - a)))
  }

  func textRange(from fromPosition: UITextPosition, to toPosition: UITextPosition) -> UITextRange? {
    Span(index(fromPosition), index(toPosition))
  }

  func position(from position: UITextPosition, offset: Int) -> UITextPosition? {
    let i = index(position)
    guard offset >= -i, offset <= body.length - i else { return nil }
    return Position(i + offset)
  }

  func position(from p: UITextPosition, in direction: UITextLayoutDirection, offset: Int) -> UITextPosition? {
    position(from: p, offset: direction == .left || direction == .up ? -offset : offset)
  }

  func compare(_ position: UITextPosition, to other: UITextPosition) -> ComparisonResult {
    NSNumber(value: index(position)).compare(NSNumber(value: index(other)))
  }

  func offset(from: UITextPosition, to: UITextPosition) -> Int { index(to) - index(from) }

  func position(within range: UITextRange, farthestIn direction: UITextLayoutDirection) -> UITextPosition? {
    direction == .left || direction == .up ? range.start : range.end
  }

  func characterRange(byExtending p: UITextPosition, in direction: UITextLayoutDirection) -> UITextRange? {
    let i = index(p) - (direction == .left || direction == .up ? 1 : 0)
    guard i >= 0, i < body.length else { return nil }
    let range = body.rangeOfComposedCharacterSequence(at: i)
    return Span(range.location, NSMaxRange(range))
  }

  func closestPosition(to point: CGPoint) -> UITextPosition? {
    var distance = CGFloat.infinity
    var result: Position?
    for p in paragraphs {
      guard let source = p.source else { continue }
      let local = source.convert(point, from: self)
      let box = source.bounds
      let d = hypot(max(0, -local.x, local.x - box.width), max(0, -local.y, local.y - box.height))
      if d < distance, let pos = p.layout.closestPosition(to: local) {
        distance = d
        result = Position(p.offset + p.layout.offset(from: p.layout.beginningOfDocument, to: pos))
      }
    }
    return result
  }

  func closestPosition(to point: CGPoint, within range: UITextRange) -> UITextPosition? {
    guard let p = closestPosition(to: point) else { return nil }
    return Position(min(index(range.end), max(index(range.start), index(p))))
  }

  func characterRange(at point: CGPoint) -> UITextRange? {
    guard let p = closestPosition(to: point) else { return nil }
    return characterRange(byExtending: p, in: .right) ?? characterRange(byExtending: p, in: .left)
  }

  func caretRect(for position: UITextPosition) -> CGRect {
    let i = index(position)
    guard let p = paragraphs.last(where: { $0.offset <= i }), let source = p.source else { return .zero }
    return source.convert(p.layout.caretRect(for: p.position(i)), to: self)
  }

  func firstRect(for range: UITextRange) -> CGRect {
    selectionRects(for: range).first?.rect ?? caretRect(for: range.start)
  }

  func selectionRects(for range: UITextRange) -> [UITextSelectionRect] {
    let a = index(range.start), b = index(range.end)
    var result: [UITextSelectionRect] = []
    for p in paragraphs where p.limit > a && p.offset < b {
      guard let source = p.source,
            let local = p.layout.textRange(from: p.position(a), to: p.position(b)) else { continue }
      for rect in p.layout.selectionRects(for: local) {
        result.append(Highlight(source.convert(rect.rect, to: self),
          first: rect.containsStart && a >= p.offset,
          last: rect.containsEnd && b <= p.limit, direction: rect.writingDirection))
      }
    }
    return result
  }
}

@available(iOS 17.0, *)
extension ProseView: UITextSelectionDisplayInteractionDelegate {}

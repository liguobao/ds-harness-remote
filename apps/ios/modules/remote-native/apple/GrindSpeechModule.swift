import AVFoundation
import ExpoModulesCore

public final class GrindSpeechModule: Module {
  private lazy var speech = GrindSpeech()

  public func definition() -> ModuleDefinition {
    Name("GrindSpeech")
    Events("grindSpeech")

    AsyncFunction("open") { [self] () -> [[String: String]] in
      self.speech.open { [weak self] id, event in
        self?.sendEvent("grindSpeech", ["id": id, "event": event])
      }
    }.runOnQueue(GrindSpeech.queue)
    AsyncFunction("speak") { (id: String, text: String, name: String, rate: Double) in
      self.speech.speak(id, text, name, rate)
    }.runOnQueue(GrindSpeech.queue)
    AsyncFunction("prepare") { (id: String, lines: [String]) in
      self.speech.prepare(id, lines)
    }.runOnQueue(GrindSpeech.queue)
    AsyncFunction("stop") { self.speech.stop() }.runOnQueue(GrindSpeech.queue)
    AsyncFunction("close") { self.speech.close() }.runOnQueue(GrindSpeech.queue)
    OnAppContextDestroys {
      GrindSpeech.queue.async { self.speech.close() }
    }
  }
}

// Synthesis callbacks and player commands share one serial queue, independent
// of WebView rendering. Only the lesson clock can promote a prepared clip.
final class GrindSpeech {
  static let queue = DispatchQueue(label: "GrindSpeech", qos: .userInitiated)
  private static let preRoll: TimeInterval = 0.7

  private final class Clip {
    let text: String
    var buffers: [AVAudioPCMBuffer] = []
    var frames = 0
    var finished = false
    var scheduled = 0
    var started = false
    init(_ text: String) { self.text = text }
  }

  private var notify: ((String, String) -> Void)?
  private var voices = [String: AVSpeechSynthesisVoice]()
  private var voice: AVSpeechSynthesisVoice?
  private var rate: Float = 0
  private var synthesizer: AVSpeechSynthesizer?
  private var rendering: Clip?
  private var current: Clip?
  private var upcoming: [Clip] = []
  private var id = ""
  private let engine = AVAudioEngine()
  private let player = AVAudioPlayerNode()
  private var releaseAudio: DispatchWorkItem?
  private var previousCategory: AVAudioSession.Category?
  private var observers: [NSObjectProtocol] = []

  // A stopped audio graph can discard scheduled buffers without a playback
  // callback. End the utterance so the lesson clock never waits indefinitely.
  private func observeAudio() {
    let center = NotificationCenter.default
    observers.append(center.addObserver(forName: AVAudioSession.interruptionNotification,
      object: AVAudioSession.sharedInstance(), queue: nil) { [weak self] event in
      guard let type = event.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
            type == AVAudioSession.InterruptionType.began.rawValue else { return }
      GrindSpeech.queue.async { [weak self] in
        guard let self, let clip = self.current else { return }
        self.fail(clip)
      }
    })
    observers.append(center.addObserver(forName: .AVAudioEngineConfigurationChange,
      object: engine, queue: nil) { [weak self] _ in
      GrindSpeech.queue.async { [weak self] in
        guard let self, let clip = self.current, clip.started, !self.engine.isRunning else { return }
        self.fail(clip)
      }
    })
  }

  // Ambient audio is muted by the iPhone silent switch. Only take ownership
  // of the default ambient session, never an active recording or call.
  private func startAudio() throws {
    let session = AVAudioSession.sharedInstance()
    if session.category == .soloAmbient || session.category == .ambient {
      let previous = session.category
      try session.setCategory(.playback, mode: .spokenAudio, options: .mixWithOthers)
      previousCategory = previous
    }
    try session.setActive(true)
    try engine.start()
  }

  // Interrupt the node immediately, but avoid tearing down and rebuilding
  // the audio graph for every tap in a burst of lesson navigation.
  private func stopPlayback() {
    player.stop()
    releaseAudio?.cancel()
    let release = DispatchWorkItem { [weak self] in self?.stopAudio() }
    releaseAudio = release
    Self.queue.asyncAfter(deadline: .now() + 1, execute: release)
  }

  private func stopAudio() {
    releaseAudio?.cancel()
    releaseAudio = nil
    engine.stop()
    guard let previousCategory else { return }
    self.previousCategory = nil
    let session = AVAudioSession.sharedInstance()
    guard session.category == .playback, session.mode == .spokenAudio else { return }
    try? session.setActive(false, options: .notifyOthersOnDeactivation)
    try? session.setCategory(previousCategory, mode: .default)
  }

  init() {
    engine.attach(player)
  }

  func open(_ notify: @escaping (String, String) -> Void) -> [[String: String]] {
    close()
    self.notify = notify
    observeAudio()
    for voice in AVSpeechSynthesisVoice.speechVoices() {
      guard voice.identifier.hasPrefix("com.apple."),
            voice.language.hasPrefix("en-") || voice.language.hasPrefix("zh-") else { continue }
      if #available(iOS 17, *), !voice.voiceTraits.isEmpty { continue }
      let name = "\(voice.name) (\(voice.language))"
      if let existing = voices[name], existing.quality.rawValue >= voice.quality.rawValue { continue }
      voices[name] = voice
    }
    // Grind keeps the first voice on a language-score tie. Prefer downloaded
    // higher-quality voices, then local Siri voices over older compact voices.
    return voices.sorted { lhs, rhs in
      let a = lhs.value, b = rhs.value
      if a.quality != b.quality { return a.quality.rawValue > b.quality.rawValue }
      func preference(_ voice: AVSpeechSynthesisVoice) -> Int {
        if voice.language == "zh-CN", voice.identifier.contains("Yu-shu") { return 2 }
        return voice.identifier.contains(".siri_") ? 1 : 0
      }
      if preference(a) != preference(b) { return preference(a) > preference(b) }
      return lhs.key < rhs.key
    }.map { ["name": $0.key, "lang": $0.value.language] }
  }

  func close() {
    for observer in observers { NotificationCenter.default.removeObserver(observer) }
    observers.removeAll()
    stop()
    stopAudio()
    voices.removeAll()
    notify = nil
  }

  private func cancelRendering() {
    rendering = nil
    synthesizer?.stopSpeaking(at: .immediate)
    synthesizer = nil
  }

  func stop() {
    current = nil
    upcoming.removeAll()
    stopPlayback()
    cancelRendering()
    voice = nil
  }

  func speak(_ id: String, _ text: String, _ name: String, _ speed: Double) {
    guard let selected = voices[name], !text.isEmpty, text.utf16.count <= 4000, speed.isFinite else {
      stop()
      notify?(id, "error")
      return
    }
    let nextRate = min(AVSpeechUtteranceMaximumSpeechRate,
      AVSpeechUtteranceDefaultSpeechRate * Float(min(3, max(0.5, speed))))
    let prepared = current == nil && voice == selected && rate == nextRate && upcoming.first?.text == text
    if !prepared { stop() }
    voice = selected
    rate = nextRate
    self.id = id
    let clip = prepared ? upcoming.removeFirst() : Clip(text)
    current = clip
    if prepared {
      flush(clip)
      renderNext()
    } else {
      // Coalesce rapid skips before starting a new synthesizer. prepare()
      // can still populate the lookahead during this short interval.
      Self.queue.asyncAfter(deadline: .now() + 0.08) { [weak self, weak clip] in
        guard let self, let clip, self.current === clip else { return }
        self.renderNext()
      }
    }
  }

  func prepare(_ id: String, _ lines: [String]) {
    guard current != nil, self.id == id else { return }
    let previous = upcoming
    upcoming = lines.prefix(2).enumerated().compactMap { index, text in
      guard !text.isEmpty, text.utf16.count <= 1000 else { return nil }
      return index < previous.count && previous[index].text == text ? previous[index] : Clip(text)
    }
    if let rendering, rendering !== current, !upcoming.contains(where: { $0 === rendering }) {
      cancelRendering()
    }
    if current?.finished == true { renderNext() }
  }

  private func renderNext() {
    guard rendering == nil, let voice,
          let clip = ([current].compactMap { $0 } + upcoming).first(where: { !$0.finished }) else { return }
    rendering = clip
    let synth = synthesizer ?? AVSpeechSynthesizer()
    synthesizer = synth
    let utterance = AVSpeechUtterance(string: clip.text)
    utterance.voice = voice
    utterance.rate = rate
    synth.write(utterance) { [weak self, weak clip] audio in
      GrindSpeech.queue.async {
        guard let self, let clip, self.rendering === clip else { return }
        guard let buffer = audio as? AVAudioPCMBuffer, buffer.frameLength > 1 else {
          self.rendering = nil
          clip.finished = true
          if clip.frames == 0 { self.fail(clip) }
          else if self.current === clip {
            self.flush(clip)
            self.finishIfPlayed(clip)
          }
          self.renderNext()
          return
        }
        clip.frames += Int(buffer.frameLength)
        if self.current === clip {
          clip.buffers.append(buffer)
          self.flush(clip)
        } else if self.upcoming.contains(where: { $0 === clip }) {
          // Bound speculative audio in memory. Never stage speech on disk.
          if Double(clip.frames) > 90 * buffer.format.sampleRate { self.fail(clip) }
          else { clip.buffers.append(buffer) }
        }
      }
    }
  }

  // Some voices deliver only a few milliseconds in the first callback.
  // Queue the entire pre-roll before starting, including on a partial cache hit.
  private func flush(_ clip: Clip) {
    guard current === clip, let first = clip.buffers.first else { return }
    let format = first.format
    guard clip.started || clip.finished || Double(clip.frames) >= Self.preRoll * format.sampleRate else { return }
    releaseAudio?.cancel()
    releaseAudio = nil
    if engine.isRunning && player.outputFormat(forBus: 0) != format {
      if clip.started { fail(clip); return }
      stopAudio()
    }
    if !engine.isRunning {
      guard !clip.started else { fail(clip); return }
      engine.connect(player, to: engine.mainMixerNode, format: format)
      do { try startAudio() } catch { fail(clip); return }
    }
    for buffer in clip.buffers {
      guard buffer.format == format else { fail(clip); return }
      clip.scheduled += 1
      player.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { [weak self, weak clip] _ in
        GrindSpeech.queue.async {
          guard let self, let clip, self.current === clip else { return }
          clip.scheduled -= 1
          self.finishIfPlayed(clip)
        }
      }
    }
    clip.buffers.removeAll(keepingCapacity: true)
    if !clip.started {
      guard engine.isRunning else { fail(clip); return }
      clip.started = true
      player.play()
      notify?(id, "start")
    }
  }

  private func finishIfPlayed(_ clip: Clip) {
    guard current === clip, clip.finished, clip.scheduled == 0 else { return }
    current = nil
    stopPlayback()
    notify?(id, "end")
  }

  private func fail(_ clip: Clip) {
    if current === clip {
      stop()
      notify?(id, "error")
    } else {
      upcoming.removeAll { $0 === clip }
      if rendering === clip {
        cancelRendering()
        renderNext()
      }
    }
  }
}

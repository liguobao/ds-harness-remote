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
    }.runOnQueue(.main)
    AsyncFunction("speak") { (id: String, text: String, name: String, rate: Double) in
      self.speech.speak(id, text, name, rate)
    }.runOnQueue(.main)
    AsyncFunction("prepare") { (id: String, lines: [String]) in
      self.speech.prepare(id, lines)
    }.runOnQueue(.main)
    AsyncFunction("stop") { self.speech.stop() }.runOnQueue(.main)
    AsyncFunction("close") { self.speech.close() }.runOnQueue(.main)
    OnAppContextDestroys {
      DispatchQueue.main.async { self.speech.close() }
    }
  }
}

// All state belongs to the main queue. The lesson clock promotes a clip to
// current, never the synthesizer. A cancelled clip cannot advance a new lesson.
final class GrindSpeech {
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
  private var previousCategory: AVAudioSession.Category?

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

  private func stopAudio() {
    player.stop()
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
    stop()
    voices.removeAll()
    notify = nil
  }

  func stop() {
    current = nil
    upcoming.removeAll()
    rendering = nil
    synthesizer?.stopSpeaking(at: .immediate)
    synthesizer = nil
    voice = nil
    stopAudio()
  }

  func speak(_ id: String, _ text: String, _ name: String, _ speed: Double) {
    guard let selected = voices[name], !text.isEmpty, text.utf16.count <= 4000, speed.isFinite else {
      stop()
      notify?(id, "error")
      return
    }
    let nextRate = min(AVSpeechUtteranceMaximumSpeechRate,
      AVSpeechUtteranceDefaultSpeechRate * Float(min(3, max(0.5, speed))))
    if current != nil || voice != selected || rate != nextRate || upcoming.first?.text != text {
      stop()
    }
    voice = selected
    rate = nextRate
    self.id = id
    let clip = upcoming.isEmpty ? Clip(text) : upcoming.removeFirst()
    current = clip
    for buffer in clip.buffers {
      guard current === clip else { return }
      play(buffer, clip)
    }
    clip.buffers.removeAll()
    renderNext()
  }

  func prepare(_ id: String, _ lines: [String]) {
    guard current != nil, self.id == id else { return }
    let previous = upcoming
    upcoming = lines.prefix(2).enumerated().compactMap { index, text in
      guard !text.isEmpty, text.utf16.count <= 1000 else { return nil }
      return index < previous.count && previous[index].text == text ? previous[index] : Clip(text)
    }
    renderNext()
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
      DispatchQueue.main.async {
        guard let self, let clip, self.rendering === clip else { return }
        guard let buffer = audio as? AVAudioPCMBuffer, buffer.frameLength > 1 else {
          self.rendering = nil
          clip.finished = true
          if clip.frames == 0 { self.fail(clip) }
          else { self.finishIfPlayed(clip) }
          self.renderNext()
          return
        }
        clip.frames += Int(buffer.frameLength)
        if self.current === clip {
          self.play(buffer, clip)
        } else if self.upcoming.contains(where: { $0 === clip }) {
          // Bound speculative audio in memory. Never stage speech on disk.
          if Double(clip.frames) > 90 * buffer.format.sampleRate { self.fail(clip) }
          else { clip.buffers.append(buffer) }
        }
      }
    }
  }

  private func play(_ buffer: AVAudioPCMBuffer, _ clip: Clip) {
    if !engine.isRunning {
      engine.connect(player, to: engine.mainMixerNode, format: buffer.format)
      do { try startAudio() } catch { fail(clip); return }
    }
    clip.scheduled += 1
    player.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { [weak self, weak clip] _ in
      DispatchQueue.main.async {
        guard let self, let clip, self.current === clip else { return }
        clip.scheduled -= 1
        self.finishIfPlayed(clip)
      }
    }
    if !clip.started {
      clip.started = true
      player.play()
      notify?(id, "start")
    }
  }

  private func finishIfPlayed(_ clip: Clip) {
    guard current === clip, clip.finished, clip.scheduled == 0 else { return }
    current = nil
    if upcoming.isEmpty { stopAudio() }
    notify?(id, "end")
  }

  private func fail(_ clip: Clip) {
    if current === clip {
      stop()
      notify?(id, "error")
    } else {
      upcoming.removeAll { $0 === clip }
    }
  }
}

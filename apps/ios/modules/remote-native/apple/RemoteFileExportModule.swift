import AVFoundation
import AVKit
import ExpoModulesCore
import Photos
import UIKit

public final class RemoteFileExportModule: Module {
  @MainActor private var exportDelegate: FileExportDelegate?
  @MainActor private var playback: VideoPlayback?

  public func definition() -> ModuleDefinition {
    Name("RemoteFileExport")

    AsyncFunction("playVideo") { [self] (uri: String, promise: Promise) in
      MainActor.assumeIsolated {
        guard self.playback == nil, let url = stagedVideoURL(uri),
              let presenter = self.appContext?.utilities?.currentViewController(),
              presenter.viewIfLoaded?.window?.windowScene?.activationState == .foregroundActive,
              !presenter.isBeingPresented, !presenter.isBeingDismissed,
              presenter.presentedViewController == nil else {
          promise.reject("ERR_VIDEO_PLAYBACK", "The video could not be opened.")
          return
        }
        let playback = VideoPlayback(uri: uri, url: url) { [weak self] failed in
          self?.playback = nil
          if failed {
            promise.reject("ERR_VIDEO_PLAYBACK", "The video could not be played.")
          } else {
            promise.resolve()
          }
        }
        self.playback = playback
        playback.present(from: presenter)
      }
    }.runOnQueue(.main)

    AsyncFunction("stopVideo") { (uri: String) in
      MainActor.assumeIsolated {
        if self.playback?.uri == uri { self.playback?.stop() }
      }
    }.runOnQueue(.main)

    OnAppContextDestroys {
      DispatchQueue.main.async { self.playback?.stop() }
    }

    AsyncFunction("exportFile") { (uri: String, destination: String, promise: Promise) in
      // Only export explicitly staged files from this app's cache.
      guard let url = URL(string: uri), url.isFileURL,
            let cache = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first else {
        promise.reject("ERR_FILE_EXPORT", "The export file is unavailable.")
        return
      }
      let path = url.resolvingSymlinksInPath().standardizedFileURL
      let cachePath = cache.resolvingSymlinksInPath().standardizedFileURL.path
      guard path.deletingLastPathComponent().deletingLastPathComponent().path == cachePath,
            path.deletingLastPathComponent().lastPathComponent.hasPrefix("remote-export-"),
            (try? path.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true else {
        promise.reject("ERR_FILE_EXPORT", "The export file is unavailable.")
        return
      }
      MainActor.assumeIsolated {
        self.export(path, to: destination, promise: promise)
      }
    }.runOnQueue(.main)
  }

  @MainActor private func export(_ url: URL, to destination: String, promise: Promise) {
    if destination == "photos" {
      PHPhotoLibrary.requestAuthorization(for: .addOnly) { status in
        guard status == .authorized || status == .limited else {
          promise.reject("ERR_PHOTOS_PERMISSION", "Photos access was denied.")
          return
        }
        PHPhotoLibrary.shared().performChanges {
          PHAssetCreationRequest.forAsset().addResource(with: .photo, fileURL: url, options: nil)
        } completionHandler: { success, _ in
          if success {
            promise.resolve(true)
          } else {
            promise.reject("ERR_FILE_EXPORT", "The image could not be saved.")
          }
        }
      }
      return
    }

    guard let presenter = appContext?.utilities?.currentViewController(),
          let view = presenter.viewIfLoaded, view.window != nil,
          !presenter.isBeingPresented, !presenter.isBeingDismissed,
          presenter.presentedViewController == nil else {
      promise.reject("ERR_FILE_EXPORT", "The export panel could not be opened.")
      return
    }

    switch destination {
    case "files":
      let picker = UIDocumentPickerViewController(forExporting: [url], asCopy: true)
      let delegate = FileExportDelegate { [weak self] exported in
        self?.exportDelegate = nil
        promise.resolve(exported)
      }
      exportDelegate = delegate
      picker.delegate = delegate
      picker.presentationController?.delegate = delegate
      presenter.present(picker, animated: true)
    case "share":
      let sheet = UIActivityViewController(activityItems: [url], applicationActivities: nil)
      sheet.popoverPresentationController?.sourceView = view
      sheet.popoverPresentationController?.sourceRect = CGRect(x: view.bounds.midX, y: view.bounds.midY, width: 1, height: 1)
      sheet.completionWithItemsHandler = { _, completed, _, error in
        if error != nil {
          promise.reject("ERR_FILE_EXPORT", "The file could not be shared.")
        } else {
          promise.resolve(completed)
        }
      }
      presenter.present(sheet, animated: true)
    default:
      promise.reject("ERR_FILE_EXPORT", "The export destination is unavailable.")
    }
  }
}

private func stagedVideoURL(_ uri: String) -> URL? {
  guard let url = URL(string: uri), url.isFileURL, url.host?.isEmpty != false,
        url.query == nil, url.fragment == nil,
        let cache = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first,
        url.deletingLastPathComponent().resolvingSymlinksInPath().standardizedFileURL.path
          == cache.resolvingSymlinksInPath().standardizedFileURL.path,
        ["mp4", "mov", "m4v", "3gp"].contains(url.pathExtension) else { return nil }
  let name = url.deletingPathExtension().lastPathComponent
  let prefix = "remote-video-"
  guard name.hasPrefix(prefix), UUID(uuidString: String(name.dropFirst(prefix.count))) != nil else { return nil }
  let file = cache.appendingPathComponent(url.lastPathComponent)
  guard let values = try? file.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey]),
        values.isRegularFile == true, values.isSymbolicLink == false else { return nil }
  return file
}

@MainActor
private final class VideoPlayback: NSObject, @MainActor AVPlayerViewControllerDelegate, UIAdaptivePresentationControllerDelegate {
  let uri: String
  private let asset: AVURLAsset
  private let controller = AVPlayerViewController()
  private var status: NSKeyValueObservation?
  private var complete: ((Bool) -> Void)?
  private var stopping = false
  private var failed = false

  init(uri: String, url: URL, complete: @escaping (Bool) -> Void) {
    self.uri = uri
    self.complete = complete
    // A local QuickTime container can itself reference other files or a network URL.
    asset = AVURLAsset(url: url, options: [AVURLAssetReferenceRestrictionsKey: AVAssetReferenceRestrictions.forbidAll.rawValue])
  }

  func present(from presenter: UIViewController) {
    controller.modalPresentationStyle = .fullScreen
    controller.allowsPictureInPicturePlayback = false
    controller.allowsVideoFrameAnalysis = false
    controller.updatesNowPlayingInfoCenter = false
    controller.delegate = self
    controller.presentationController?.delegate = self
    presenter.present(controller, animated: true) { [weak self] in
      guard let self else { return }
      if self.stopping { self.stop(); return }
      Task { await self.play() }
    }
    if controller.presentingViewController == nil { stop(failed: true) }
  }

  private func play() async {
    do {
      let tracks = try await asset.loadTracks(withMediaType: .video)
      guard let track = tracks.first, try await track.load(.isPlayable) else { stop(failed: true); return }
    } catch {
      stop(failed: true)
      return
    }
    guard !stopping, complete != nil, !controller.isBeingDismissed else { return }
    let item = AVPlayerItem(asset: asset)
    status = item.observe(\.status, options: [.new]) { [weak self] item, _ in
      if item.status == .failed { Task { @MainActor in self?.stop(failed: true) } }
    }
    NotificationCenter.default.addObserver(self, selector: #selector(playbackFailed),
      name: AVPlayerItem.failedToPlayToEndTimeNotification, object: item)
    let player = AVPlayer(playerItem: item)
    player.allowsExternalPlayback = false
    player.audiovisualBackgroundPlaybackPolicy = .pauses
    controller.player = player
    if controller.view.window?.windowScene?.activationState == .foregroundActive { player.play() }
  }

  @objc nonisolated private func playbackFailed(_ notification: Notification) {
    Task { @MainActor in self.stop(failed: true) }
  }

  func stop(failed: Bool = false) {
    guard complete != nil else { return }
    if !stopping {
      self.failed = failed
      stopping = true
      controller.player?.pause()
    }
    if controller.isBeingPresented || controller.isBeingDismissed { return }
    if controller.presentingViewController == nil { finish(); return }
    controller.dismiss(animated: true) { [weak self] in self?.finish() }
  }

  func playerViewController(_ playerViewController: AVPlayerViewController,
                            willEndFullScreenPresentationWithAnimationCoordinator coordinator: UIViewControllerTransitionCoordinator) {
    coordinator.animate(alongsideTransition: nil) { [weak self] context in
      if !context.isCancelled { self?.finish() }
      else if self?.stopping == true { self?.stop() }
    }
  }

  func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
    finish()
  }

  private func finish() {
    guard let complete else { return }
    self.complete = nil
    status = nil
    NotificationCenter.default.removeObserver(self)
    controller.player?.pause()
    controller.player = nil
    asset.cancelLoading()
    complete(failed)
  }
}

@MainActor
private final class FileExportDelegate: NSObject, UIDocumentPickerDelegate, UIAdaptivePresentationControllerDelegate {
  private var complete: ((Bool) -> Void)?

  init(complete: @escaping (Bool) -> Void) {
    self.complete = complete
  }

  func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
    finish(!urls.isEmpty)
  }

  func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
    finish(false)
  }

  func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
    finish(false)
  }

  private func finish(_ exported: Bool) {
    let completion = complete
    complete = nil
    completion?(exported)
  }
}

import ExpoModulesCore
import Photos
import UIKit

public final class RemoteFileExportModule: Module {
  @MainActor private var exportDelegate: FileExportDelegate?

  public func definition() -> ModuleDefinition {
    Name("RemoteFileExport")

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

import ExpoModulesCore
import Foundation
import UIKit

private let hardwareEnterStateChangedNotification = Notification.Name("DSHRemoteHardwareEnterStateChanged")
private let hardwareEnterPressedNotification = Notification.Name("DSHRemoteHardwareEnterPressed")

public final class RemoteHardwareEnterModule: Module {
  private let stateLock = NSLock()
  private var activeToken: Int?
  private var pressedObserver: NSObjectProtocol?

  deinit {
    tearDownSynchronously()
  }

  public func definition() -> ModuleDefinition {
    Name("RemoteHardwareEnter")
    Events("onHardwareEnter")

    OnCreate {
      let observer = NotificationCenter.default.addObserver(
        forName: hardwareEnterPressedNotification,
        object: nil,
        queue: .main
      ) { [weak self] notification in
        guard let self,
              let token = notification.userInfo?["token"] as? Int,
              self.currentActiveToken() == token else {
          return
        }
        self.sendEvent("onHardwareEnter", ["token": token])
      }
      self.stateLock.lock()
      let stale = self.pressedObserver
      self.pressedObserver = observer
      self.stateLock.unlock()
      if let stale {
        NotificationCenter.default.removeObserver(stale)
      }
    }

    AsyncFunction("setActive") { [weak self] (active: Bool, token: Int, reactTag: Int) in
      guard let self else { return }
      if !active {
        let cleared = self.clearActiveTokenIfMatching(token)
        if cleared {
          NotificationCenter.default.post(
            name: hardwareEnterStateChangedNotification,
            object: nil,
            userInfo: ["active": false, "token": token]
          )
        }
        return
      }
      guard reactTag > 0,
            let rootView = self.appContext?.findView(withTag: reactTag, ofType: UIView.self),
            let textView = Self.findTextView(in: rootView) else {
        return
      }
      self.setActiveToken(token)
      NotificationCenter.default.post(
        name: hardwareEnterStateChangedNotification,
        object: nil,
        userInfo: ["active": true, "token": token, "textView": textView]
      )
    }.runOnQueue(.main)

    OnDestroy {
      self.tearDownSynchronously()
    }

    OnAppContextDestroys {
      self.tearDownSynchronously()
    }
  }

  private func currentActiveToken() -> Int? {
    stateLock.lock()
    defer { stateLock.unlock() }
    return activeToken
  }

  private func setActiveToken(_ token: Int) {
    stateLock.lock()
    activeToken = token
    stateLock.unlock()
  }

  private func clearActiveTokenIfMatching(_ token: Int) -> Bool {
    stateLock.lock()
    defer { stateLock.unlock() }
    guard activeToken == token else { return false }
    activeToken = nil
    return true
  }

  private func tearDownSynchronously() {
    stateLock.lock()
    let observer = pressedObserver
    pressedObserver = nil
    let token = activeToken
    activeToken = nil
    stateLock.unlock()

    if let observer {
      NotificationCenter.default.removeObserver(observer)
    }
    if let token {
      if Thread.isMainThread {
        NotificationCenter.default.post(
          name: hardwareEnterStateChangedNotification,
          object: nil,
          userInfo: ["active": false, "token": token]
        )
      } else {
        DispatchQueue.main.async {
          NotificationCenter.default.post(
            name: hardwareEnterStateChangedNotification,
            object: nil,
            userInfo: ["active": false, "token": token]
          )
        }
      }
    }
  }

  private static func findTextView(in view: UIView) -> UITextView? {
    if let textView = view as? UITextView {
      return textView
    }
    for subview in view.subviews {
      if let found = findTextView(in: subview) {
        return found
      }
    }
    return nil
  }
}

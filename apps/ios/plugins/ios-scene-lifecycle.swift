extension AppDelegate {
  fileprivate func startReactNative(in sceneWindow: UIWindow, connectionOptions: UIScene.ConnectionOptions) {
    guard let factory = reactNativeFactory else {
      fatalError("DSH Remote: React Native factory was not initialized")
    }

    var launchOptions = dshRemoteLaunchOptions ?? [:]
    if let context = connectionOptions.urlContexts.first {
      launchOptions[.url] = context.url
      if let sourceApplication = context.options.sourceApplication {
        launchOptions[.sourceApplication] = sourceApplication
      }
    }
    if let activity = connectionOptions.userActivities.first {
      launchOptions[.userActivityDictionary] = [
        UIApplication.LaunchOptionsKey.userActivityType.rawValue: activity.activityType,
        "UIApplicationLaunchOptionsUserActivityKey": activity,
      ]
    }

    // Keep Expo subscribers' access to the application window working.
    window = sceneWindow
    factory.startReactNative(withModuleName: "main", in: sceneWindow, launchOptions: launchOptions)
    dshRemoteLaunchOptions = nil
  }
}

class DSHRemoteWindow: UIWindow {
  private static let stateChangedNotification = Notification.Name("DSHRemoteHardwareEnterStateChanged")
  private static let enterPressedNotification = Notification.Name("DSHRemoteHardwareEnterPressed")

  private var hardwareEnterToken: Int?
  private weak var hardwareEnterTextView: UITextView?
  private var stateObserver: NSObjectProtocol?

  private lazy var hardwareEnterCommands: [UIKeyCommand] = {
    let returnCommand = UIKeyCommand(
      input: "\r",
      modifierFlags: [],
      action: #selector(handleHardwareEnter(_:))
    )
    returnCommand.wantsPriorityOverSystemBehavior = true

    let numpadEnterCommand = UIKeyCommand(
      input: "\u{03}",
      modifierFlags: [],
      action: #selector(handleHardwareEnter(_:))
    )
    numpadEnterCommand.wantsPriorityOverSystemBehavior = true

    return [returnCommand, numpadEnterCommand]
  }()

  override init(windowScene: UIWindowScene) {
    super.init(windowScene: windowScene)
    observeHardwareEnterState()
  }

  required init?(coder: NSCoder) {
    super.init(coder: coder)
    observeHardwareEnterState()
  }

  deinit {
    if let stateObserver {
      NotificationCenter.default.removeObserver(stateObserver)
    }
  }

  private func observeHardwareEnterState() {
    stateObserver = NotificationCenter.default.addObserver(
      forName: Self.stateChangedNotification,
      object: nil,
      queue: .main
    ) { [weak self] notification in
      guard let self,
            let active = notification.userInfo?["active"] as? Bool,
            let token = notification.userInfo?["token"] as? Int else {
        return
      }
      if !active {
        if self.hardwareEnterToken == token {
          self.hardwareEnterToken = nil
          self.hardwareEnterTextView = nil
        }
        return
      }
      guard let textView = notification.userInfo?["textView"] as? UITextView,
            textView.window === self else {
        return
      }
      self.hardwareEnterToken = token
      self.hardwareEnterTextView = textView
    }
  }

  private func shouldInterceptHardwareEnter() -> Bool {
    guard hardwareEnterToken != nil, let textView = hardwareEnterTextView else {
      return false
    }
    return textView.window === self && textView.isFirstResponder && textView.markedTextRange == nil
  }

  override var keyCommands: [UIKeyCommand]? {
    let base = super.keyCommands ?? []
    return shouldInterceptHardwareEnter() ? base + hardwareEnterCommands : super.keyCommands
  }

  override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
    if action == #selector(handleHardwareEnter(_:)) {
      return shouldInterceptHardwareEnter()
    }
    return super.canPerformAction(action, withSender: sender)
  }

  @objc private func handleHardwareEnter(_ sender: UIKeyCommand) {
    guard let token = hardwareEnterToken, shouldInterceptHardwareEnter() else {
      return
    }
    NotificationCenter.default.post(
      name: Self.enterPressedNotification,
      object: nil,
      userInfo: ["token": token]
    )
  }
}

class DSHRemoteSceneDelegate: UIResponder, UIWindowSceneDelegate {
  var window: UIWindow?

  private var appDelegate: AppDelegate? {
    UIApplication.shared.delegate as? AppDelegate
  }

  func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
    guard let windowScene = scene as? UIWindowScene, let appDelegate else { return }
    let sceneWindow = DSHRemoteWindow(windowScene: windowScene)
    window = sceneWindow
    appDelegate.startReactNative(in: sceneWindow, connectionOptions: connectionOptions)
  }

  // UIKit no longer calls these application delegate methods with scenes.
  // Forward to Expo subscribers and the existing connection grace hooks.
  func sceneDidBecomeActive(_ scene: UIScene) {
    appDelegate?.applicationDidBecomeActive(UIApplication.shared)
  }

  func sceneWillResignActive(_ scene: UIScene) {
    appDelegate?.applicationWillResignActive(UIApplication.shared)
  }

  func sceneDidEnterBackground(_ scene: UIScene) {
    appDelegate?.applicationDidEnterBackground(UIApplication.shared)
  }

  func sceneWillEnterForeground(_ scene: UIScene) {
    appDelegate?.applicationWillEnterForeground(UIApplication.shared)
  }

  func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
    for context in URLContexts {
      var options: [UIApplication.OpenURLOptionsKey: Any] = [.openInPlace: context.options.openInPlace]
      if let sourceApplication = context.options.sourceApplication {
        options[.sourceApplication] = sourceApplication
      }
      if let annotation = context.options.annotation {
        options[.annotation] = annotation
      }
      _ = appDelegate?.application(UIApplication.shared, open: context.url, options: options)
    }
  }

  func scene(_ scene: UIScene, continue userActivity: NSUserActivity) {
    _ = appDelegate?.application(UIApplication.shared, continue: userActivity, restorationHandler: { _ in })
  }
}

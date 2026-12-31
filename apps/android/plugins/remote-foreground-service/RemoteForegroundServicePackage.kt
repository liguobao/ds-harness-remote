package io.github.liguobao.dshremote

import com.facebook.react.ReactPackage
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.uimanager.ViewManager

class RemoteForegroundServicePackage : ReactPackage {
  override fun createNativeModules(reactContext: ReactApplicationContext): List<NativeModule> = listOf(
    RemoteForegroundServiceModule(reactContext),
    RemoteDownloadsModule(reactContext),
    GrindSpeechModule(reactContext),
    RemoteProcessTextModule(reactContext),
    RemoteShareIntentModule(reactContext),
    RemoteKeyboardInsetsModule(reactContext),
    RemoteComposerMetricsModule(reactContext),
    RemoteHardwareEnterModule(reactContext),
    RemoteSystemBarsModule(reactContext),
  )

  override fun createViewManagers(reactContext: ReactApplicationContext): List<ViewManager<*, *>> = emptyList()
}


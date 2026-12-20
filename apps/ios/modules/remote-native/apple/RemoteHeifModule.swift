import ExpoModulesCore
import Foundation
import ImageIO
import UniformTypeIdentifiers

public final class RemoteHeifModule: Module {
  public func definition() -> ModuleDefinition {
    Name("RemoteHeif")
    Function("dimensions") { (data: Data) -> [Int] in
      heifDimensions(data)
    }
    AsyncFunction("thumbnail") { (data: Data, mime: String) -> String in
      autoreleasepool { previewThumbnail(data, mime: mime) }
    }
  }
}

// Query the same decoder used for display without allocating a bitmap. Exclude
// sequences so the dimensions of one frame cannot mask the cost of others.
func heifDimensions(_ data: Data) -> [Int] {
  let options = [kCGImageSourceShouldCache: false] as CFDictionary
  guard let source = CGImageSourceCreateWithData(data as CFData, options),
        let type = CGImageSourceGetType(source) as String?,
        type == UTType.heic.identifier || type == UTType.heif.identifier,
        CGImageSourceGetStatus(source) == .statusComplete,
        CGImageSourceGetCount(source) == 1,
        let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, options) as? [CFString: Any],
        let width = properties[kCGImagePropertyPixelWidth] as? Int,
        let height = properties[kCGImagePropertyPixelHeight] as? Int else { return [] }
  return [width, height]
}

// Decode directly at preview size off the JS thread. Never pass an oversized
// source through to the normal image view when thumbnail generation fails.
func previewThumbnail(_ data: Data, mime: String) -> String {
  let options = [kCGImageSourceShouldCache: false] as CFDictionary
  guard let source = CGImageSourceCreateWithData(data as CFData, options),
        CGImageSourceGetStatus(source) == .statusComplete,
        CGImageSourceGetCount(source) == 1,
        let type = CGImageSourceGetType(source) as String? else { return "" }
  switch mime {
  case "image/heic": guard type == UTType.heic.identifier || type == UTType.heif.identifier else { return "" }
  case "image/jpeg": guard type == UTType.jpeg.identifier else { return "" }
  case "image/png": guard type == UTType.png.identifier else { return "" }
  case "image/webp": guard type == UTType.webP.identifier else { return "" }
  case "image/gif": guard type == UTType.gif.identifier else { return "" }
  default: return ""
  }
  let limit = 2560
  let settings: [CFString: Any] = [
    kCGImageSourceCreateThumbnailFromImageAlways: true,
    kCGImageSourceCreateThumbnailWithTransform: true,
    kCGImageSourceThumbnailMaxPixelSize: limit
  ]
  guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, settings as CFDictionary),
        max(image.width, image.height) <= limit else { return "" }
  let output = NSMutableData()
  guard let destination = CGImageDestinationCreateWithData(output, UTType.jpeg.identifier as CFString, 1, nil) else { return "" }
  CGImageDestinationAddImage(destination, image, [kCGImageDestinationLossyCompressionQuality: 0.88] as CFDictionary)
  guard CGImageDestinationFinalize(destination) else { return "" }
  return output.base64EncodedString()
}

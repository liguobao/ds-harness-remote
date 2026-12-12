import ExpoModulesCore
import ImageIO
import UniformTypeIdentifiers

public final class RemoteHeifModule: Module {
  public func definition() -> ModuleDefinition {
    Name("RemoteHeif")
    Function("dimensions") { (data: Data) -> [Int] in
      heifDimensions(data)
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

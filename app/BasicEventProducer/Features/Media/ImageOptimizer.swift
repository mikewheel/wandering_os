import UIKit

/// Photo upload compression (PRD §4.4, decision D-1): long-edge 2048 px JPEG at
/// q≈0.8 lands around 1–2 MB, under the 4 MB limit for a file sent inside the
/// produce request, so a photo goes out in one request.
enum ImageOptimizer {
    static let maxLongEdgePixels: CGFloat = 2048
    static let jpegQuality: CGFloat = 0.8

    /// Downscale + re-encode. Returns the JPEG bytes and final pixel dimensions.
    static func optimizedJPEG(from image: UIImage) -> (data: Data, pixelWidth: Int, pixelHeight: Int)? {
        let pixelWidth = image.size.width * image.scale
        let pixelHeight = image.size.height * image.scale
        let longEdge = max(pixelWidth, pixelHeight)

        guard longEdge > maxLongEdgePixels else {
            guard let data = image.jpegData(compressionQuality: jpegQuality) else { return nil }
            return (data, Int(pixelWidth), Int(pixelHeight))
        }

        let factor = maxLongEdgePixels / longEdge
        let target = CGSize(width: (pixelWidth * factor).rounded(.down),
                            height: (pixelHeight * factor).rounded(.down))
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let resized = UIGraphicsImageRenderer(size: target, format: format).image { _ in
            image.draw(in: CGRect(origin: .zero, size: target))
        }
        guard let data = resized.jpegData(compressionQuality: jpegQuality) else { return nil }
        return (data, Int(target.width), Int(target.height))
    }
}

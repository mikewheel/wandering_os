import SwiftUI
import UIKit
import UniformTypeIdentifiers

/// Thin SwiftUI wrapper over UIImagePickerController for capturing a photo or a
/// short video with the camera. (The system camera UI is still the simplest,
/// most reliable way to grab a one-off snapshot.)
struct CameraPicker: UIViewControllerRepresentable {
    enum Capture {
        case image(UIImage)
        case movie(URL)
    }

    var allowsMovies: Bool
    var onCapture: (Capture) -> Void
    @Environment(\.dismiss) private var dismiss

    static var isAvailable: Bool { UIImagePickerController.isSourceTypeAvailable(.camera) }

    func makeUIViewController(context: Context) -> UIImagePickerController {
        let picker = UIImagePickerController()
        picker.sourceType = .camera
        Self.configure(picker, allowsMovies: allowsMovies)
        picker.delegate = context.coordinator
        return picker
    }

    /// What the camera captures: photos, and with `allowsMovies` clips that
    /// stop at `VideoLength.maximum`. Kept apart from the camera source, which
    /// a simulator lacks.
    static func configure(_ picker: UIImagePickerController, allowsMovies: Bool) {
        picker.mediaTypes = allowsMovies
            ? [UTType.image.identifier, UTType.movie.identifier]
            : [UTType.image.identifier]
        picker.videoQuality = .typeHigh
        picker.videoMaximumDuration = VideoLength.maximum
    }

    func updateUIViewController(_ uiViewController: UIImagePickerController, context: Context) {}

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    final class Coordinator: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
        let parent: CameraPicker
        init(_ parent: CameraPicker) { self.parent = parent }

        func imagePickerController(_ picker: UIImagePickerController,
                                   didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
            if let url = info[.mediaURL] as? URL {
                parent.onCapture(.movie(url))
            } else if let image = info[.originalImage] as? UIImage {
                parent.onCapture(.image(image))
            }
            parent.dismiss()
        }

        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) {
            parent.dismiss()
        }
    }
}

/// Lets `PhotosPicker` return a picked video as a file URL we can adopt.
struct PickedMovie: Transferable {
    let url: URL

    static var transferRepresentation: some TransferRepresentation {
        FileRepresentation(contentType: .movie) { movie in
            SentTransferredFile(movie.url)
        } importing: { received in
            let copy = URL.temporaryDirectory.appendingPathComponent(UUID().uuidString + "." + received.file.pathExtension)
            try? FileManager.default.removeItem(at: copy)
            try FileManager.default.copyItem(at: received.file, to: copy)
            return PickedMovie(url: copy)
        }
    }
}

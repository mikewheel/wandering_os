import SwiftUI
import PhotosUI
import AVFoundation

/// "Send a picture / video" — take a snapshot or pick from the library, add an
/// optional caption, and send it up.
struct MediaCaptureView: View {
    @Environment(EventStore.self) private var store
    @Environment(EventProducer.self) private var producer
    @Environment(AppSettings.self) private var settings
    @Environment(LocationService.self) private var location
    @Environment(LocationStreamEngine.self) private var engine
    @Environment(PrivacyZoneStore.self) private var zoneStore
    @Environment(\.dismiss) private var dismiss

    @State private var pendingImage: UIImage?
    @State private var pendingVideoURL: URL?
    @State private var caption = ""
    @State private var includeLocation = true

    @State private var photoItem: PhotosPickerItem?
    @State private var showCamera = false
    @State private var cameraAllowsMovies = false
    @State private var isSending = false

    var body: some View {
        Form {
            Section("Source") {
                if CameraPicker.isAvailable {
                    Button { cameraAllowsMovies = false; showCamera = true } label: {
                        Label("Take photo", systemImage: "camera")
                    }
                    Button { cameraAllowsMovies = true; showCamera = true } label: {
                        Label("Record video", systemImage: "video")
                    }
                }
                PhotosPicker(selection: $photoItem, matching: .any(of: [.images, .videos])) {
                    Label("Choose from library", systemImage: "photo.on.rectangle")
                }
            }

            if pendingImage != nil || pendingVideoURL != nil {
                Section("Preview") { preview }
            }

            Section("Caption / notes") {
                TextField("Optional caption", text: $caption, axis: .vertical)
                    .lineLimit(1...4)
            }

            IncludeLocationSection(isOn: $includeLocation)

            if settings.photoUploadOriginal, pendingImage != nil {
                Section {
                    Label("Uploading at original quality — the server rejects attachments over 4 MB. Switch to Optimized in Settings if the send fails.",
                          systemImage: "exclamationmark.triangle")
                        .font(.caption)
                        .foregroundStyle(.orange)
                }
            }
        }
        .navigationTitle("Photo / Video")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button(action: { Task { await send() } }) {
                    if isSending { ProgressView() } else { Text("Send") }
                }
                .disabled(!hasSelection || isSending)
            }
        }
        .fullScreenCover(isPresented: $showCamera) {
            CameraPicker(allowsMovies: cameraAllowsMovies) { capture in
                switch capture {
                case .image(let image): pendingImage = image; pendingVideoURL = nil
                case .movie(let url): pendingVideoURL = Self.stableCopy(of: url) ?? url; pendingImage = nil
                }
            }
            .ignoresSafeArea()
        }
        .onChange(of: photoItem) { _, newItem in
            Task { await loadPicked(newItem) }
        }
    }

    private var hasSelection: Bool { pendingImage != nil || pendingVideoURL != nil }

    @ViewBuilder private var preview: some View {
        if let image = pendingImage {
            Image(uiImage: image)
                .resizable()
                .scaledToFit()
                .frame(maxWidth: .infinity, maxHeight: 280)
        } else if pendingVideoURL != nil {
            Label("Video selected", systemImage: "video.fill").foregroundStyle(.secondary)
        }
    }

    private func loadPicked(_ item: PhotosPickerItem?) async {
        guard let item else { return }
        if let data = try? await item.loadTransferable(type: Data.self),
           let image = UIImage(data: data) {
            pendingImage = image
            pendingVideoURL = nil
        } else if let movie = try? await item.loadTransferable(type: PickedMovie.self) {
            pendingVideoURL = movie.url
            pendingImage = nil
        }
    }

    private func send() async {
        isSending = true
        defer { isSending = false }
        let text = caption.trimmingCharacters(in: .whitespacesAndNewlines)
        let captionOrNil = text.isEmpty ? nil : text
        let geotag = includeLocation
            ? await CaptureGeotagger.metadata(location: location, engine: engine, zones: zoneStore)
            : nil

        if let image = pendingImage, let jpeg = encodedJPEG(from: image) {
            var metadata: [String: JSONValue] = [
                "width": .int(jpeg.pixelWidth),
                "height": .int(jpeg.pixelHeight),
            ]
            if let geotag {
                metadata = CaptureLocationPolicy.merged(formMetadata: metadata, locationMetadata: geotag)
            }
            let event = store.create(
                type: .photo,
                text: captionOrNil,
                metadata: metadata,
                blob: (jpeg.data, "image/jpeg", "jpg")
            )
            await producer.trySend(event)
            dismiss()
        } else if let url = pendingVideoURL {
            var metadata: [String: JSONValue] = [:]
            if let seconds = try? await AVURLAsset(url: url).load(.duration) {
                metadata["durationSeconds"] = .double(CMTimeGetSeconds(seconds))
            }
            if let geotag {
                metadata = CaptureLocationPolicy.merged(formMetadata: metadata, locationMetadata: geotag)
            }
            let event = store.create(
                type: .video,
                fileURL: url,
                mimeType: mimeType(for: url),
                text: captionOrNil,
                metadata: metadata
            )
            await producer.trySend(event)
            dismiss()
        }
    }

    /// Compression default ON (PRD §4.4 / D-1): 2048 px long edge, JPEG q≈0.8.
    /// "Original" re-encodes at high quality without downscaling.
    private func encodedJPEG(from image: UIImage) -> (data: Data, pixelWidth: Int, pixelHeight: Int)? {
        if settings.photoUploadOriginal {
            guard let data = image.jpegData(compressionQuality: 0.95) else { return nil }
            return (data, Int(image.size.width * image.scale), Int(image.size.height * image.scale))
        }
        return ImageOptimizer.optimizedJPEG(from: image)
    }

    /// Copy a picker-provided temp video into our own temp dir so it survives
    /// until the user taps Send (the camera's URL may be cleaned up).
    private static func stableCopy(of url: URL) -> URL? {
        let ext = url.pathExtension.isEmpty ? "mov" : url.pathExtension
        let dest = URL.temporaryDirectory.appendingPathComponent(UUID().uuidString + "." + ext)
        do {
            try? FileManager.default.removeItem(at: dest)
            try FileManager.default.copyItem(at: url, to: dest)
            return dest
        } catch {
            return nil
        }
    }

    private func mimeType(for url: URL) -> String {
        switch url.pathExtension.lowercased() {
        case "mp4": return "video/mp4"
        case "mov", "qt": return "video/quicktime"
        case "m4v": return "video/x-m4v"
        default: return "video/quicktime"
        }
    }
}

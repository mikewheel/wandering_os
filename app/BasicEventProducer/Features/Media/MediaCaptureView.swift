import SwiftUI
import PhotosUI
import AVFoundation

/// "Send a picture / video" — take a snapshot or pick from the library, add an
/// optional caption, and send it up. Camera captures use the current time, place
/// and trip; library items use their own (`LibraryCapturePlan`).
struct MediaCaptureView: View {
    @Environment(EventStore.self) private var store
    @Environment(EventProducer.self) private var producer
    @Environment(AppSettings.self) private var settings
    @Environment(LocationService.self) private var location
    @Environment(LocationStreamEngine.self) private var engine
    @Environment(PrivacyZoneStore.self) private var zoneStore
    @Environment(TripManager.self) private var trips
    @Environment(\.dismiss) private var dismiss
    @OpenedTrip private var openedTrip

    @State private var pendingImage: UIImage?
    @State private var pendingVideoURL: URL?
    /// Date and place of a library item; nil for a camera capture.
    @State private var origin: MediaOrigin?
    @State private var caption = ""
    @State private var includeLocation = true

    @State private var photoItem: PhotosPickerItem?
    @State private var showCamera = false
    @State private var cameraAllowsMovies = false
    @State private var isLoading = false
    @State private var isSending = false
    @State private var isPreparingVideo = false
    @State private var errorText: String?

    /// `photo` or `video` is one already taken with the camera.
    init(photo: UIImage? = nil, video: URL? = nil) {
        _pendingImage = State(initialValue: photo)
        _pendingVideoURL = State(initialValue: video)
    }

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
                    HStack {
                        Label("Choose from library", systemImage: "photo.on.rectangle")
                        Spacer()
                        if isLoading { ProgressView() }
                    }
                }
                if let errorText {
                    Label(errorText, systemImage: "exclamationmark.triangle")
                        .font(.caption)
                        .foregroundStyle(.orange)
                }
            }

            if pendingImage != nil || pendingVideoURL != nil {
                Section("Preview") { preview }
            }

            if hasSelection, let plan = libraryPlan() { LibraryCaptureSection(plan: plan) }

            Section("Caption / notes") {
                TextField("Optional caption", text: $caption, axis: .vertical)
                    .lineLimit(1...4)
            }

            if origin == nil {
                IncludeLocationSection(isOn: $includeLocation)
            } else if origin?.place != nil {
                IncludeLocationSection(isOn: $includeLocation,
                                       footer: "Attaches the place stored in this photo or video.")
            }

            if settings.photoUploadOriginal, hasSelection {
                Section {
                    Label(pendingImage != nil
                          ? "Original quality: the photo is sent at full resolution, up to 50 MB."
                          : "Original quality: the video is sent as recorded, up to 250 MB.",
                          systemImage: "info.circle")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }
        }
        // `send()` reads the caption, the location choice and the selection
        // before it waits for the place and the video conversion, so later edits would be lost.
        .disabled(isSending)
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
                origin = nil
                photoItem = nil
                errorText = nil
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
            if isPreparingVideo {
                HStack(spacing: 8) {
                    ProgressView()
                    Text("Preparing video…")
                }
                .foregroundStyle(.secondary)
            } else {
                Label("Video selected", systemImage: "video.fill").foregroundStyle(.secondary)
            }
        }
    }

    private func libraryPlan() -> LibraryCapturePlan? {
        origin.map {
            LibraryCapturePlan(origin: $0, includeLocation: includeLocation,
                               filter: zoneStore.filter, trips: trips, openedDuring: openedTrip)
        }
    }

    private func loadPicked(_ item: PhotosPickerItem?) async {
        guard let item else { return }
        isLoading = true
        defer { isLoading = false }
        errorText = nil
        if let data = try? await item.loadTransferable(type: Data.self),
           let image = UIImage(data: data) {
            guard photoItem == item else { return }   // another item was picked meanwhile
            pendingImage = image
            pendingVideoURL = nil
            origin = MediaOrigin(imageData: data)
        } else if let movie = try? await item.loadTransferable(type: PickedMovie.self) {
            let found = await MediaOrigin(videoAt: movie.url)
            let refusal = await VideoLength.refusal(forClipAt: movie.url)
            guard photoItem == item else { return }
            if let refusal {
                errorText = refusal
                photoItem = nil   // so the same clip, once trimmed, counts as a new pick
                try? FileManager.default.removeItem(at: movie.url)
                return
            }
            pendingVideoURL = movie.url
            pendingImage = nil
            origin = found
        } else if photoItem == item {
            errorText = "This item couldn't be loaded from the library."
        }
    }

    private func send() async {
        isSending = true
        defer { isSending = false }
        errorText = nil
        // Read before the first wait: a library pick that finishes loading
        // meanwhile must not change what is sent.
        let selectedImage = pendingImage
        let selectedVideo = pendingVideoURL
        let text = caption.trimmingCharacters(in: .whitespacesAndNewlines)
        let captionOrNil = text.isEmpty ? nil : text
        let plan = libraryPlan()
        let geotag: [String: JSONValue]? = if let plan {
            plan.locationMetadata
        } else if includeLocation {
            await CaptureGeotagger.metadata(location: location, engine: engine, zones: zoneStore)
        } else {
            nil
        }
        let createdAt = plan?.createdAt ?? Date()
        let trip: EventStore.TripStamp = plan.map { .fixed($0.trip?.id) } ?? .capture(openedDuring: openedTrip)

        if let image = selectedImage, let jpeg = encodedJPEG(from: image) {
            var metadata: [String: JSONValue] = [
                "width": .int(jpeg.pixelWidth),
                "height": .int(jpeg.pixelHeight),
            ]
            if let geotag {
                metadata = CaptureLocationPolicy.merged(formMetadata: metadata, locationMetadata: geotag)
            }
            do {
                let event = try store.create(
                    type: .photo,
                    createdAt: createdAt,
                    text: captionOrNil,
                    metadata: metadata,
                    tzOffsetMin: plan?.tzOffsetMin,
                    trip: trip,
                    blob: (jpeg.data, "image/jpeg", "jpg")
                )
                producer.submit(event)
                dismiss()
            } catch {
                errorText = error.localizedDescription
            }
        } else if let recorded = selectedVideo {
            var url = recorded
            var metadata: [String: JSONValue] = [:]
            if let seconds = try? await AVURLAsset(url: url).load(.duration) {
                metadata["durationSeconds"] = .double(CMTimeGetSeconds(seconds))
            }
            if let geotag {
                metadata = CaptureLocationPolicy.merged(formMetadata: metadata, locationMetadata: geotag)
            }
            // Photos lose their metadata when they are re-encoded. An Optimized video is
            // re-encoded without it; an Original one loses only its place, when that must not be sent.
            if !settings.photoUploadOriginal {
                isPreparingVideo = true
                defer { isPreparingVideo = false }
                // With background time, so the conversion can end if the owner leaves the app meanwhile.
                let source = url
                let conversion = Task { try await VideoOptimizer.optimized(from: source) }
                BackgroundTime.cover("Prepare video", Task { _ = await conversion.result })
                do {
                    url = try await conversion.value
                } catch {
                    errorText = VideoOptimizer.failureMessage(for: error)
                    return
                }
            } else if plan?.mustRemovePlaceFromFile == true {
                do {
                    url = try await VideoMetadata.removingPlace(from: url)
                } catch {
                    errorText = "Not sent: the location stored in this video couldn't be removed."
                    return
                }
            }
            defer { if url != recorded { try? FileManager.default.removeItem(at: url) } }
            do {
                let event = try store.create(
                    type: .video,
                    fileURL: url,
                    mimeType: mimeType(for: url),
                    createdAt: createdAt,
                    text: captionOrNil,
                    metadata: metadata,
                    tzOffsetMin: plan?.tzOffsetMin,
                    trip: trip
                )
                producer.submit(event)
                dismiss()
            } catch {
                errorText = error.localizedDescription
            }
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

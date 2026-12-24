import Foundation

/// What a photo or video from the library will be saved with, or a voice memo
/// from an earlier visit to the Audio screen. The capture screen shows it
/// before sending.
struct LibraryCapturePlan: Equatable {
    enum Item { case media, memo }

    enum Place: Equatable {
        case recorded(MediaOrigin.Place)
        /// None is known. The phone's own is never used instead.
        case missing
        /// "Include Location" is off.
        case switchedOff
        /// Inside a zone that drops coordinates, or zones may be missing on
        /// the phone.
        case privacyZone
    }

    let item: Item
    let createdAt: Date
    let tzOffsetMin: Int
    /// False when the file has no date and the current time stands in.
    let hasOwnDate: Bool
    let place: Place
    let trip: TripRecord?
    /// Set when the trip is marked deleted, which keeps the item on this phone.
    let tripMark: TripDeletedMark?

    @MainActor
    init(origin: MediaOrigin, item: Item = .media, includeLocation: Bool, filter: ZoneFilter, trips: TripManager,
         openedDuring: UUID?, now: Date = Date(), timeZone: TimeZone = .current) {
        self.item = item
        createdAt = origin.takenAt ?? now
        tzOffsetMin = origin.tzOffsetMin ?? EnvelopeBuilder.tzOffsetMinutes(at: createdAt, in: timeZone)
        hasOwnDate = origin.takenAt != nil
        // Without a date of its own the item counts as captured now.
        trip = hasOwnDate ? trips.trip(on: createdAt)
                          : trips.tripForCapture(openedDuring: openedDuring).flatMap(trips.trip(withId:))
        tripMark = trips.deletedMark(of: trip?.id)
        place = if let found = origin.place {
            if !includeLocation {
                .switchedOff
            } else if CaptureLocationPolicy.mayAttach(lat: found.latitude, lon: found.longitude, filter: filter) {
                .recorded(found)
            } else {
                .privacyZone
            }
        } else {
            .missing
        }
    }

    /// The file holds coordinates that must not leave the phone.
    var mustRemovePlaceFromFile: Bool { place == .switchedOff || place == .privacyZone }

    var locationMetadata: [String: JSONValue] {
        guard case .recorded(let place) = place else { return [:] }
        var metadata: [String: JSONValue] = ["latitude": .double(place.latitude),
                                             "longitude": .double(place.longitude)]
        if let altitude = place.altitude { metadata["altitude"] = .double(altitude) }
        if let accuracy = place.horizontalAccuracy { metadata["horizontalAccuracy"] = .double(accuracy) }
        return metadata
    }
}

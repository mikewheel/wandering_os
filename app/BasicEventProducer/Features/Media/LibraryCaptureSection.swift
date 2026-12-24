import CoreLocation
import SwiftUI

/// The date, place and trip a library item or an earlier voice memo will be
/// saved with.
struct LibraryCaptureSection: View {
    let plan: LibraryCapturePlan
    @State private var locality: String?

    var body: some View {
        Section {
            LabeledContent("Date", value: dateText)
            LabeledContent("Place", value: placeText)
            LabeledContent("Trip", value: plan.tripText)
        } header: {
            Text("Will be saved as")
        } footer: {
            Text(plan.footerText)
        }
        .task(id: plan.place) {
            locality = nil
            guard case .recorded(let place) = plan.place else { return }
            locality = await ReverseGeocoder.locality(
                for: CLLocation(latitude: place.latitude, longitude: place.longitude))
        }
    }

    private var dateText: String {
        guard plan.hasOwnDate else { return "Now (none in the file)" }
        let zone = TimeZone(secondsFromGMT: plan.tzOffsetMin * 60) ?? .current
        var style = Date.FormatStyle(date: .abbreviated, time: .shortened, timeZone: zone)
        // Name the zone only when the clock there differs from the phone's.
        if zone.secondsFromGMT() != TimeZone.current.secondsFromGMT(for: plan.createdAt) {
            style = style.timeZone(.localizedGMT(.short))
        }
        return plan.createdAt.formatted(style)
    }

    private var placeText: String {
        switch plan.place {
        case .recorded(let place):
            return locality ?? String(format: "%.4f, %.4f", place.latitude, place.longitude)
        case .missing: return plan.missingPlaceText
        case .switchedOff: return "Not included"
        case .privacyZone: return "Left out (privacy zones)"
        }
    }
}

extension LibraryCapturePlan {
    var tripText: String {
        guard let trip else { return "No trip" }
        switch tripMark {
        case .waiting: return "\(trip.name) (being deleted)"
        case .confirmed: return "\(trip.name) (deleted)"
        case nil: return trip.name
        }
    }

    var missingPlaceText: String {
        switch item {
        case .media: "None in the file"
        case .memo: "Unknown"
        }
    }

    /// Where the values come from, and whether the item is sent.
    var footerText: String {
        let source = switch item {
        case .media: "The date and place come from the photo or video. The trip is the one under way on that date."
        case .memo: "The date and place are those of the recording. The trip is the one that was under way."
        }
        switch tripMark {
        case .waiting:
            return source + " It is being deleted, so the item stays on this phone and is sent only if the trip comes back."
        case .confirmed:
            return source + " It was deleted, so the item stays on this phone and is not sent."
        case nil:
            return source
        }
    }
}

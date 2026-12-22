import CoreLocation
import SwiftUI

/// The date, place and trip a library item will be saved with.
struct LibraryCaptureSection: View {
    let plan: LibraryCapturePlan
    @State private var locality: String?

    var body: some View {
        Section {
            LabeledContent("Date", value: dateText)
            LabeledContent("Place", value: placeText)
            LabeledContent("Trip", value: tripText)
        } header: {
            Text("Will be saved as")
        } footer: {
            Text(footerText)
        }
        .task(id: plan.place) {
            locality = nil
            guard case .recorded(let place) = plan.place else { return }
            locality = await ReverseGeocoder.locality(
                for: CLLocation(latitude: place.latitude, longitude: place.longitude))
        }
    }

    private var tripText: String {
        guard let trip = plan.trip else { return "No trip" }
        return plan.tripDeleted ? "\(trip.name) (deleted)" : trip.name
    }

    private var footerText: String {
        let source = "The date and place come from the photo or video. The trip is the one under way on that date."
        guard plan.tripDeleted else { return source }
        return source + " It was deleted on another device, so the item stays on this phone and is not sent."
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
        case .missing: return "None in the file"
        case .switchedOff: return "Not included"
        case .privacyZone: return "Left out (privacy zone)"
        }
    }
}

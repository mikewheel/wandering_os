import SwiftUI

/// The trip that was under way when a capture screen opened, or nil. The
/// screen saves with `trip: .capture(openedDuring: openedTrip)`, so that a
/// capture stays with a trip deleted while the screen was open.
@MainActor
@propertyWrapper
struct OpenedTrip: @preconcurrency DynamicProperty {
    @Environment(TripManager.self) private var trips
    @State private var opening = Opening()

    /// A class, so that recording the trip does not draw the screen again.
    private final class Opening {
        var isRecorded = false
        var tripID: UUID?
    }

    var wrappedValue: UUID? { opening.tripID }

    /// SwiftUI calls this as it draws the screen. An initial value would be
    /// too early: a `NavigationLink` makes its destination before it is tapped.
    func update() {
        guard !opening.isRecorded else { return }
        opening.isRecorded = true
        opening.tripID = trips.activeTrip?.id
    }
}

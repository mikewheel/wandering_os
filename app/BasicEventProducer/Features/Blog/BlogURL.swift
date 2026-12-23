import Foundation

/// Builds the Blog tab's target URL. The active trip rides in the viewer's
/// `?trip=trips/<id>` query parameter, which needs nothing from the host.
/// The path form `/trips/<id>/` opens the same page on the deployed site,
/// where CloudFront's `TripDeepLinkFn` (infra/lib/web-stack.ts) serves the
/// viewer for it.
enum BlogURL {
    /// The page for the active trip. A trip whose page the server holds until
    /// it ends or is released (Publish while live off) has none, so the home
    /// page opens.
    static func target(base: URL?, activeTrip: TripRecord?, token: String) -> URL? {
        let shown = activeTrip.flatMap { $0.isHeld ? nil : $0.id }
        return target(base: base, activeTripId: shown, token: token)
    }

    private static func target(base: URL?, activeTripId: UUID?, token: String) -> URL? {
        guard let base else { return nil }
        var absolute = base.absoluteString
        while absolute.hasSuffix("/") { absolute.removeLast() }
        guard var components = URLComponents(string: absolute + "/") else { return nil }
        var query = components.queryItems ?? []
        if let tripId = activeTripId {
            query.append(URLQueryItem(name: "trip", value: "trips/\(tripId.uuidString.lowercased())"))
        }
        if !token.isEmpty {
            query.append(URLQueryItem(name: "token", value: token))
        }
        if !query.isEmpty { components.queryItems = query }
        return components.url
    }
}

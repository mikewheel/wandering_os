import Foundation

/// Builds the Blog tab's target URL. The active trip rides in the viewer's
/// `?trip=trips/<id>` query parameter, which needs nothing from the host.
/// The path form `/trips/<id>/` opens the same page on the deployed site,
/// where CloudFront's `TripDeepLinkFn` (infra/lib/web-stack.ts) serves the
/// viewer for it.
enum BlogURL {
    static func target(base: URL?, activeTripId: UUID?, token: String) -> URL? {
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

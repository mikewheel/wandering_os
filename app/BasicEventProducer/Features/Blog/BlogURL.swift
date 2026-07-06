import Foundation

/// Builds the Blog tab's target URL. The active trip rides in the viewer's
/// `?trip=trips/<id>` query parameter — the publishers write no per-trip
/// index.html, so a path URL like `/trips/<id>/` would come back from
/// CloudFront as an S3 error instead of the trip page.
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

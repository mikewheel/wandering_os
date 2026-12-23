import Foundation

/// One trip as `GET /v1/trips/{tripId}` gives it to the owner (`OwnerTrip` in
/// services/api/src/trips.ts), with the fields the app reads.
struct OwnerTrip: Decodable, Equatable {
    let tripId: String
    /// Why friends cannot see the trip: `hidden`, `held`, or nil.
    let withheld: String?
    /// When the owner released the trip's hold from the website, or nil.
    let holdReleasedAt: Date?
}

/// What the server says about one trip.
enum TripServerState: Equatable {
    case found(OwnerTrip)
    /// 404: the server has no such trip, or has not stored its `trip_start` yet.
    case unknown
    /// 410: the trip was deleted with `trip_delete`.
    case deleted
}

/// Asks the server about a trip. `TripStateClient` is the one the app uses;
/// tests use a fake.
@MainActor
protocol TripStateFetching: AnyObject {
    /// Throws when nothing was learned: no endpoint or token, no network, a
    /// refused token, a server error or an answer that cannot be read.
    func state(of tripId: UUID) async throws -> TripServerState
}

enum TripStateError: LocalizedError, Equatable {
    /// No produce URL to derive the address from, or no token to ask with.
    case notConfigured
    case badResponse
    /// Any other status, with the `error` the server gave.
    case http(Int, String?)

    var errorDescription: String? {
        switch self {
        case .notConfigured: return "No produce endpoint or token configured"
        case .badResponse: return "Unexpected server response"
        case .http(let status, let message): return message ?? "HTTP \(status)"
        }
    }
}

/// `GET /v1/trips/{tripId}` with the owner token, on the produce URL's host.
@MainActor
final class TripStateClient: TripStateFetching {
    typealias Transport = (URLRequest) async throws -> (Data, URLResponse)

    /// A check runs while the owner waits on the Blog tab, so it gives up
    /// sooner than `URLSession`'s minute.
    static let timeout: TimeInterval = 15

    private let settings: AppSettings
    private let transport: Transport

    init(settings: AppSettings,
         transport: @escaping Transport = { try await URLSession.shared.data(for: $0) }) {
        self.settings = settings
        self.transport = transport
    }

    func state(of tripId: UUID) async throws -> TripServerState {
        guard let url = settings.tripURL(for: tripId), !settings.authToken.isEmpty else {
            throw TripStateError.notConfigured
        }
        var request = URLRequest(url: url, timeoutInterval: Self.timeout)
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue("Bearer \(settings.authToken)", forHTTPHeaderField: "Authorization")
        let (data, response) = try await transport(request)
        guard let http = response as? HTTPURLResponse else { throw TripStateError.badResponse }
        switch http.statusCode {
        case 200..<300:
            // An answer about another trip, or from something other than the
            // API (the mock server answers every GET with a list), says nothing.
            guard let trip = try? Self.decoder.decode(OwnerTrip.self, from: data),
                  trip.tripId == tripId.uuidString.lowercased() else { throw TripStateError.badResponse }
            return .found(trip)
        case 404:
            return .unknown
        case 410:
            return .deleted
        default:
            struct Refusal: Decodable { let error: String }
            throw TripStateError.http(http.statusCode, try? JSONDecoder().decode(Refusal.self, from: data).error)
        }
    }

    /// Reads the API's timestamps, which carry milliseconds, and the same
    /// form without them.
    private static let decoder: JSONDecoder = {
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .custom { decoder in
            let container = try decoder.singleValueContainer()
            let text = try container.decode(String.self)
            guard let date = Formatters.iso8601.date(from: text) ?? ISO8601DateFormatter().date(from: text) else {
                throw DecodingError.dataCorruptedError(in: container, debugDescription: "not an ISO 8601 time: \(text)")
            }
            return date
        }
        return decoder
    }()
}

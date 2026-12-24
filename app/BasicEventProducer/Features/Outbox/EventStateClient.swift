import Foundation

/// One event as `GET /v1/events/{eventId}` gives it to the owner (`OwnerEvent`
/// in services/api/src/trips.ts), with the fields the app reads. The text, the
/// time and the place are the newest edit's, else the ones it was sent with.
struct OwnerEvent: Decodable, Equatable {
    let eventId: String
    /// Nil for an event without text.
    let text: String?
    let createdAt: Date
    /// Nil when the server cannot tell it yet.
    let place: EventChanges.Place?
    let deleted: Bool
}

extension OwnerEvent {
    private enum Key: String, CodingKey { case eventId, text, createdAt, place, deleted }
    private struct Point: Decodable { let lat, lon: Double }

    /// `text` and `place` are null for an event without one, and `place` is
    /// left out when the server cannot tell it.
    init(from decoder: any Decoder) throws {
        let fields = try decoder.container(keyedBy: Key.self)
        eventId = try fields.decode(String.self, forKey: .eventId)
        text = try fields.decode(String?.self, forKey: .text)
        createdAt = try fields.decode(Date.self, forKey: .createdAt)
        place = fields.contains(.place)
            ? try fields.decode(Point?.self, forKey: .place).map { .at(latitude: $0.lat, longitude: $0.lon) } ?? .nowhere
            : nil
        deleted = try fields.decode(Bool.self, forKey: .deleted)
    }
}

/// What the server says about one event.
enum EventServerState: Equatable {
    case found(OwnerEvent)
    /// 409: the server has received the event and cannot tell about it yet.
    case notArchived
    /// 404: the server never received the event.
    case unknown
    /// 410: the event's trip was deleted with `trip_delete`.
    case tripDeleted
}

/// Asks the server about an event. `EventStateClient` is the one the app uses;
/// tests use a fake.
@MainActor
protocol EventStateFetching: AnyObject {
    /// Throws when nothing was learned: no endpoint or token, no network, a
    /// refused token, a server error or an answer that cannot be read.
    func state(of eventId: UUID) async throws -> EventServerState
}

enum EventStateError: Error, Equatable {
    /// No produce URL to derive the address from, or no token to ask with.
    case notConfigured
    case badResponse
    /// Any other status.
    case http(Int)
}

/// `GET /v1/events/{eventId}` with the owner token, on the produce URL's host.
@MainActor
final class EventStateClient: EventStateFetching {
    typealias Transport = (URLRequest) async throws -> (Data, URLResponse)

    private let settings: AppSettings
    private let transport: Transport

    init(settings: AppSettings,
         transport: @escaping Transport = { try await URLSession.shared.data(for: $0) }) {
        self.settings = settings
        self.transport = transport
    }

    func state(of eventId: UUID) async throws -> EventServerState {
        guard let url = settings.eventURL(for: eventId), !settings.authToken.isEmpty else {
            throw EventStateError.notConfigured
        }
        // The owner is reading the event meanwhile, so this gives up as soon as a trip check does.
        var request = URLRequest(url: url, timeoutInterval: TripStateClient.timeout)
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue("Bearer \(settings.authToken)", forHTTPHeaderField: "Authorization")
        let (data, response) = try await transport(request)
        guard let http = response as? HTTPURLResponse else { throw EventStateError.badResponse }
        switch http.statusCode {
        case 200..<300:
            // An answer about another event, from a server that does not give
            // the time yet, or from something other than the API says nothing.
            guard let event = try? Formatters.apiDecoder.decode(OwnerEvent.self, from: data),
                  event.eventId == eventId.uuidString.lowercased() else { throw EventStateError.badResponse }
            return .found(event)
        case 404:
            return .unknown
        case 409:
            return .notArchived
        case 410:
            return .tripDeleted
        default:
            throw EventStateError.http(http.statusCode)
        }
    }
}

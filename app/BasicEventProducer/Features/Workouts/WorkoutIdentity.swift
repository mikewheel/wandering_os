import CryptoKit
import Foundation

/// The ids of a workout's events, derived from its HealthKit UUID, so that
/// reading the same workout again gives the same events and the server's
/// ledger answers `duplicate: true` to a repeat.
///
/// `uuid(fromSHA256Of:)` mirrors `uuidFromSha256` in services/shared/src/ids.ts:
/// the first 16 bytes of the SHA-256 of the UTF-8 input, with the version
/// nibble set to 8 and the variant bits to `10`. services/shared/test/ids.test.ts
/// pins the same vectors as `WorkoutIdentityTests`.
enum WorkoutIdentity {
    static func uuid(fromSHA256Of input: String) -> UUID {
        var b = Array(SHA256.hash(data: Data(input.utf8)).prefix(16))
        b[6] = (b[6] & 0x0f) | 0x80
        b[8] = (b[8] & 0x3f) | 0x80
        return UUID(uuid: (b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7],
                           b[8], b[9], b[10], b[11], b[12], b[13], b[14], b[15]))
    }

    /// The `workout` event: `wos.workout.v1:<uuid>`.
    static func eventId(forWorkout workout: UUID) -> UUID {
        uuid(fromSHA256Of: key(workout))
    }

    /// The `streamSessionId` shared by the fixes of the workout's route:
    /// `wos.workout.v1:<uuid>:route`.
    static func routeSessionId(forWorkout workout: UUID) -> UUID {
        uuid(fromSHA256Of: key(workout) + ":route")
    }

    /// The route fix recorded at `timestamp`:
    /// `wos.workout.v1:<uuid>:fix:<milliseconds since 1970>`.
    static func fixId(forWorkout workout: UUID, at timestamp: Date) -> UUID {
        let milliseconds = Int64((timestamp.timeIntervalSince1970 * 1000).rounded())
        return uuid(fromSHA256Of: key(workout) + ":fix:\(milliseconds)")
    }

    private static func key(_ workout: UUID) -> String {
        "wos.workout.v1:" + workout.uuidString.lowercased()
    }
}

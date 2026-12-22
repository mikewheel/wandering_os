import XCTest
@testable import BasicEventProducer

/// The text, metadata and timezone offset of a workout's event.
final class WorkoutEnvelopeTests: XCTestCase {
    /// 2026-07-04T13:00:00Z.
    private let start = Date(timeIntervalSince1970: 1_783_170_000)
    private let tokyo = TimeZone(secondsFromGMT: 540 * 60)!

    private func sample(_ activity: WorkoutActivity = .ride, activeSeconds: TimeInterval = 3_310,
                        distance: Double? = 18_400, indoor: Bool? = false,
                        zone: String? = "America/Los_Angeles") -> WorkoutSample {
        WorkoutSample(uuid: UUID(), activity: activity, start: start, end: start.addingTimeInterval(3_400),
                      activeSeconds: activeSeconds, distanceMeters: distance, indoor: indoor,
                      timeZoneIdentifier: zone, sourceProductType: "Watch7,1")
    }

    private func envelope(_ sample: WorkoutSample) -> WorkoutEnvelope {
        WorkoutEnvelope(sample, phoneTimeZone: tokyo)
    }

    func testARide() {
        let ride = envelope(sample())
        XCTAssertEqual(ride.text, "Ride · 55 min · 18.4 km")
        XCTAssertEqual(ride.metadata, [
            "activityType": .string("ride"),
            "durationMin": .int(55),
            "distanceM": .int(18_400),
            "endedAt": .string("2026-07-04T13:56:40.000Z"),
            "indoor": .bool(false),
            "source": .string("apple_watch"),
        ])
    }

    func testTheMetadataStaysWithinTheAllowedKeys() {
        let allowed: Set<String> = ["activityType", "durationMin", "distanceM", "endedAt", "indoor", "source"]
        XCTAssertEqual(WorkoutEnvelope.metadataKeys, allowed)
        for sample in [sample(), sample(.yoga, distance: nil, indoor: nil, zone: nil), sample(.swim, indoor: true)] {
            let keys = Set(envelope(sample).metadata.keys)
            XCTAssertTrue(keys.isSubset(of: allowed), "\(keys)")
            for forbidden in ["latitude", "longitude", "lat", "lon", "device", "heartRate", "avgHeartRate", "kcal",
                              "activeEnergyBurned"] {
                XCTAssertNil(envelope(sample).metadata[forbidden], forbidden)
            }
        }
    }

    func testWithoutADistanceTheKeyAndTheTextPartAreLeftOut() {
        let yoga = envelope(sample(.yoga, activeSeconds: 1_800, distance: nil, indoor: nil))
        XCTAssertEqual(yoga.text, "Yoga · 30 min")
        XCTAssertNil(yoga.metadata["distanceM"])
        XCTAssertNil(yoga.metadata["indoor"], "left out when the workout does not say")
    }

    func testAShortDistanceKeepsItsMetersButNotTheText() {
        let swim = envelope(sample(.swim, activeSeconds: 600, distance: 40))
        XCTAssertEqual(swim.text, "Swim · 10 min")
        XCTAssertEqual(swim.metadata["distanceM"], .int(40))
        XCTAssertEqual(envelope(sample(.swim, distance: 60)).text, "Swim · 55 min · 0.1 km")
    }

    func testDurations() {
        XCTAssertEqual(envelope(sample(activeSeconds: 4_320)).text, "Ride · 1 h 12 min · 18.4 km")
        XCTAssertEqual(envelope(sample(activeSeconds: 3_600)).text, "Ride · 1 h · 18.4 km")
        XCTAssertEqual(envelope(sample(activeSeconds: 7_290)).metadata["durationMin"], .int(122))
        let brief = envelope(sample(activeSeconds: 20, distance: nil))
        XCTAssertEqual(brief.metadata["durationMin"], .int(1), "at least a minute")
        XCTAssertEqual(brief.text, "Ride · 1 min")
    }

    func testTheOffsetComesFromTheWorkoutsZone() {
        XCTAssertEqual(envelope(sample(zone: "America/Los_Angeles")).tzOffsetMin, -420, "PDT in July")
        XCTAssertEqual(envelope(sample(zone: nil)).tzOffsetMin, 540, "the phone's zone")
        XCTAssertEqual(envelope(sample(zone: "Not/AZone")).tzOffsetMin, 540)
    }
}

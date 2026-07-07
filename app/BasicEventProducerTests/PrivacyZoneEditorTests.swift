import XCTest
@testable import BasicEventProducer

/// The zone editor hides the radius for polygon zones (radius is meaningless
/// there) and shows where in-zone captures resolve to. These cover the model
/// helpers that drive those two decisions: `polygonCoordinates` (radius vs
/// read-only boundary) and `inZoneBehavior` (resolves-to vs dropped), the
/// latter mirroring the server `zoneVerdict`.
final class PrivacyZoneEditorTests: XCTestCase {
    private let ring: [[Double]] = [
        [-71.071, 42.3608],
        [-71.0672, 42.3689],
        [-71.058, 42.3655],
    ]
    private let northStation = PrivacyZone.MaskPoint(
        lat: 42.36664, lon: -71.06196, name: "North Station commuter rail platform")

    private func zone(polygon: [[Double]]?, maskTo: PrivacyZone.MaskPoint?) -> PrivacyZone {
        PrivacyZone(name: "West End", lat: 42.3651, lon: -71.0645,
                    radiusM: 800, kind: .home, polygon: polygon, maskTo: maskTo)
    }

    // MARK: radius vs polygon boundary

    func testPolygonZoneHidesRadius() {
        // A polygon boundary → the editor drops the radius control.
        XCTAssertNotNil(zone(polygon: ring, maskTo: northStation).polygonCoordinates)
    }

    func testRadiusZoneKeepsRadius() {
        // No polygon → the editor still shows the radius slider.
        XCTAssertNil(zone(polygon: nil, maskTo: nil).polygonCoordinates)
    }

    // MARK: resolves-to vs dropped

    func testMaskZoneResolvesToDecoy() {
        XCTAssertEqual(zone(polygon: ring, maskTo: northStation).inZoneBehavior,
                       .resolvesTo(northStation))
    }

    func testDropZoneIsDropped() {
        XCTAssertEqual(zone(polygon: ring, maskTo: nil).inZoneBehavior, .dropped)
    }

    func testMaskAppliesToRadiusZonesToo() {
        // Masking is independent of shape — a radius zone can resolve to a decoy.
        XCTAssertEqual(zone(polygon: nil, maskTo: northStation).inZoneBehavior,
                       .resolvesTo(northStation))
    }
}

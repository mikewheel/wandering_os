import Foundation
import CoreMotion
import UIKit

/// One-shot capture of the iPhone's ambient sensors: device motion (attitude,
/// rotation, acceleration, magnetometer, heading), barometric pressure/altitude,
/// step count, and basic device telemetry.
@MainActor
final class SensorSnapshotService {
    private let motion = CMMotionManager()
    private let altimeter = CMAltimeter()

    func capture() async -> [String: JSONValue] {
        var m: [String: JSONValue] = [:]

        // Device telemetry.
        let device = UIDevice.current
        device.isBatteryMonitoringEnabled = true
        device.isProximityMonitoringEnabled = true
        if device.batteryLevel >= 0 { m["batteryLevel"] = .double(Double(device.batteryLevel)) }
        m["proximityClose"] = .bool(device.proximityState)
        if let brightness = Self.screenBrightness() { m["screenBrightness"] = .double(brightness) }
        m["thermalState"] = .string(Self.thermal(ProcessInfo.processInfo.thermalState))
        m["lowPowerMode"] = .bool(ProcessInfo.processInfo.isLowPowerModeEnabled)
        device.isProximityMonitoringEnabled = false

        // Device motion (needs a moment to produce a sample).
        if motion.isDeviceMotionAvailable {
            motion.deviceMotionUpdateInterval = 1.0 / 30.0
            motion.startDeviceMotionUpdates(using: .xMagneticNorthZVertical)
            try? await Task.sleep(nanoseconds: 400_000_000)
            if let dm = motion.deviceMotion {
                m["attitude"] = .object([
                    "roll": .double(dm.attitude.roll),
                    "pitch": .double(dm.attitude.pitch),
                    "yaw": .double(dm.attitude.yaw),
                ])
                m["rotationRate"] = xyz(dm.rotationRate.x, dm.rotationRate.y, dm.rotationRate.z)
                m["userAcceleration"] = xyz(dm.userAcceleration.x, dm.userAcceleration.y, dm.userAcceleration.z)
                m["gravity"] = xyz(dm.gravity.x, dm.gravity.y, dm.gravity.z)
                if dm.heading >= 0 { m["heading"] = .double(dm.heading) }
                let field = dm.magneticField.field
                m["magneticField"] = .object([
                    "x": .double(field.x), "y": .double(field.y), "z": .double(field.z),
                    "accuracy": .int(Int(dm.magneticField.accuracy.rawValue)),
                ])
            }
            motion.stopDeviceMotionUpdates()
        }

        // Barometer.
        if CMAltimeter.isRelativeAltitudeAvailable(), let barometer = await sampleAltitude() {
            m["barometer"] = barometer
        }

        // Steps today.
        if CMPedometer.isStepCountingAvailable(), let steps = await stepsToday() {
            m["stepsToday"] = .int(steps)
        }

        return m
    }

    private func xyz(_ x: Double, _ y: Double, _ z: Double) -> JSONValue {
        .object(["x": .double(x), "y": .double(y), "z": .double(z)])
    }

    private func sampleAltitude() async -> JSONValue? {
        await withCheckedContinuation { continuation in
            final class Once { var done = false }
            let once = Once()
            altimeter.startRelativeAltitudeUpdates(to: .main) { [weak self] data, _ in
                guard !once.done, let data else { return }
                once.done = true
                self?.altimeter.stopRelativeAltitudeUpdates()
                continuation.resume(returning: .object([
                    "pressure_kPa": .double(data.pressure.doubleValue),
                    "relativeAltitude_m": .double(data.relativeAltitude.doubleValue),
                ]))
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + 2) { [weak self] in
                guard !once.done else { return }
                once.done = true
                self?.altimeter.stopRelativeAltitudeUpdates()
                continuation.resume(returning: nil)
            }
        }
    }

    private func stepsToday() async -> Int? {
        let pedometer = CMPedometer()
        let start = Calendar.current.startOfDay(for: Date())
        return await withCheckedContinuation { continuation in
            final class Once { var done = false }
            let once = Once()
            // queryPedometerData's completion runs on an arbitrary queue; hop both
            // it and the timeout onto main so the `once` guard is never raced.
            pedometer.queryPedometerData(from: start, to: Date()) { data, _ in
                let steps = data?.numberOfSteps.intValue
                DispatchQueue.main.async {
                    guard !once.done else { return }
                    once.done = true
                    continuation.resume(returning: steps)
                }
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + 2) {
                guard !once.done else { return }
                once.done = true
                continuation.resume(returning: nil)
            }
        }
    }

    /// Screen brightness via the active window scene (UIScreen.main is deprecated in iOS 26).
    private static func screenBrightness() -> Double? {
        let scene = UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .first
        return scene.map { Double($0.screen.brightness) }
    }

    private static func thermal(_ state: ProcessInfo.ThermalState) -> String {
        switch state {
        case .nominal: return "nominal"
        case .fair: return "fair"
        case .serious: return "serious"
        case .critical: return "critical"
        @unknown default: return "unknown"
        }
    }
}

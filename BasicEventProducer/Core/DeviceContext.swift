import Foundation
import UIKit

/// A compact snapshot of device/runtime context attached to each event (optional).
enum DeviceContext {
    static func snapshot() -> [String: JSONValue] {
        let device = UIDevice.current
        device.isBatteryMonitoringEnabled = true

        var dict: [String: JSONValue] = [
            "model": .string(modelIdentifier),
            "systemName": .string(device.systemName),
            "systemVersion": .string(device.systemVersion),
            "appVersion": .string(appVersion),
            "thermalState": .string(thermalStateString(ProcessInfo.processInfo.thermalState)),
            "lowPowerMode": .bool(ProcessInfo.processInfo.isLowPowerModeEnabled),
        ]

        if let idfv = device.identifierForVendor?.uuidString {
            dict["idfv"] = .string(idfv)
        }

        let level = device.batteryLevel // -1 when unknown
        if level >= 0 { dict["batteryLevel"] = .double(Double(level)) }
        dict["batteryState"] = .string(batteryStateString(device.batteryState))

        return dict
    }

    static var appVersion: String {
        let v = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "?"
        let b = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "?"
        return "\(v) (\(b))"
    }

    /// e.g. "iPhone13,3" for iPhone 12 Pro.
    static let modelIdentifier: String = {
        var systemInfo = utsname()
        uname(&systemInfo)
        let machine = withUnsafeBytes(of: &systemInfo.machine) { raw -> String in
            let bytes = raw.prefix { $0 != 0 }
            return String(decoding: bytes, as: UTF8.self)
        }
        return machine.isEmpty ? "unknown" : machine
    }()

    private static func batteryStateString(_ state: UIDevice.BatteryState) -> String {
        switch state {
        case .charging: return "charging"
        case .full: return "full"
        case .unplugged: return "unplugged"
        case .unknown: return "unknown"
        @unknown default: return "unknown"
        }
    }

    private static func thermalStateString(_ state: ProcessInfo.ThermalState) -> String {
        switch state {
        case .nominal: return "nominal"
        case .fair: return "fair"
        case .serious: return "serious"
        case .critical: return "critical"
        @unknown default: return "unknown"
        }
    }
}

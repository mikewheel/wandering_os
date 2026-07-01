import Foundation
import CoreBluetooth
import Observation

struct DiscoveredPeripheral: Identifiable {
    let id: UUID
    var name: String
    var rssi: Int
}

/// BLE central: scan for peripherals, connect, subscribe to notifying
/// characteristics, and accumulate the received byte stream for sending.
///
/// Note: iOS only exposes Bluetooth Low Energy to third-party apps. Classic
/// Bluetooth serial (RFCOMM/SPP) requires the MFi program via ExternalAccessory
/// and is out of reach for a sideloaded app.
@MainActor
@Observable
final class BluetoothService: NSObject, @preconcurrency CBCentralManagerDelegate, @preconcurrency CBPeripheralDelegate {
    var stateDescription = "Unknown"
    var isPoweredOn = false
    var isScanning = false
    var discovered: [DiscoveredPeripheral] = []
    var connectedName: String?
    var capturedByteCount = 0
    var packetCount = 0
    var lastPacketHex: String?
    var subscribedCharacteristics: [String] = []
    var lastError: String?

    @ObservationIgnored private var central: CBCentralManager!
    @ObservationIgnored private var peripherals: [UUID: CBPeripheral] = [:]
    @ObservationIgnored private var connected: CBPeripheral?
    @ObservationIgnored private var buffer = Data()

    override init() {
        super.init()
        central = CBCentralManager(delegate: self, queue: nil)
    }

    func startScan() {
        guard isPoweredOn else { lastError = "Bluetooth is not powered on."; return }
        lastError = nil
        discovered.removeAll()
        isScanning = true
        central.scanForPeripherals(withServices: nil,
                                   options: [CBCentralManagerScanOptionAllowDuplicatesKey: false])
    }

    func stopScan() {
        isScanning = false
        central.stopScan()
    }

    func connect(_ id: UUID) {
        guard let peripheral = peripherals[id] else { return }
        stopScan()
        connected = peripheral
        peripheral.delegate = self
        central.connect(peripheral, options: nil)
    }

    func disconnectAndReset() {
        if let peripheral = connected { central.cancelPeripheralConnection(peripheral) }
        connected = nil
        connectedName = nil
        subscribedCharacteristics = []
    }

    func resetCapture() {
        buffer = Data()
        capturedByteCount = 0
        packetCount = 0
        lastPacketHex = nil
        subscribedCharacteristics = []
    }

    func capturedData() -> Data { buffer }

    // MARK: CBCentralManagerDelegate

    func centralManagerDidUpdateState(_ central: CBCentralManager) {
        isPoweredOn = central.state == .poweredOn
        stateDescription = Self.describe(central.state)
        if !isPoweredOn { isScanning = false }
    }

    func centralManager(_ central: CBCentralManager, didDiscover peripheral: CBPeripheral,
                        advertisementData: [String: Any], rssi RSSI: NSNumber) {
        let id = peripheral.identifier
        peripherals[id] = peripheral
        let name = peripheral.name
            ?? (advertisementData[CBAdvertisementDataLocalNameKey] as? String)
            ?? "Unknown"
        if let index = discovered.firstIndex(where: { $0.id == id }) {
            discovered[index].name = name
            discovered[index].rssi = RSSI.intValue
        } else {
            discovered.append(DiscoveredPeripheral(id: id, name: name, rssi: RSSI.intValue))
        }
    }

    func centralManager(_ central: CBCentralManager, didConnect peripheral: CBPeripheral) {
        connectedName = peripheral.name ?? "Connected device"
        resetCapture()
        peripheral.discoverServices(nil)
    }

    func centralManager(_ central: CBCentralManager, didFailToConnect peripheral: CBPeripheral, error: Error?) {
        lastError = error?.localizedDescription ?? "Failed to connect"
        connected = nil
    }

    func centralManager(_ central: CBCentralManager, didDisconnectPeripheral peripheral: CBPeripheral, error: Error?) {
        connectedName = nil
        connected = nil
        subscribedCharacteristics = []
        if let error { lastError = error.localizedDescription }
    }

    // MARK: CBPeripheralDelegate

    func peripheral(_ peripheral: CBPeripheral, didDiscoverServices error: Error?) {
        for service in peripheral.services ?? [] {
            peripheral.discoverCharacteristics(nil, for: service)
        }
    }

    func peripheral(_ peripheral: CBPeripheral, didDiscoverCharacteristicsFor service: CBService, error: Error?) {
        for characteristic in service.characteristics ?? [] {
            if characteristic.properties.contains(.notify) || characteristic.properties.contains(.indicate) {
                peripheral.setNotifyValue(true, for: characteristic)
                subscribedCharacteristics.append(characteristic.uuid.uuidString)
            } else if characteristic.properties.contains(.read) {
                peripheral.readValue(for: characteristic)
            }
        }
    }

    func peripheral(_ peripheral: CBPeripheral, didUpdateValueFor characteristic: CBCharacteristic, error: Error?) {
        guard let data = characteristic.value else { return }
        buffer.append(data)
        capturedByteCount = buffer.count
        packetCount += 1
        lastPacketHex = data.prefix(32).map { String(format: "%02x", $0) }.joined(separator: " ")
    }

    // MARK: Helpers

    static func describe(_ state: CBManagerState) -> String {
        switch state {
        case .poweredOn: return "Powered on"
        case .poweredOff: return "Powered off"
        case .unauthorized: return "Unauthorized"
        case .unsupported: return "Unsupported"
        case .resetting: return "Resetting"
        case .unknown: return "Unknown"
        @unknown default: return "Unknown"
        }
    }
}

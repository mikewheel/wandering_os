# What you might be missing — sensors, connectivity & honest iOS limits

Your brief covered text, photo/video, single + streaming location, audio, BLE, and
an on-device LLM. Here's the wider survey for an iPhone 12 Pro (A14, LiDAR,
barometer, Lightning) on iOS 26 — what's worth adding, and what iOS simply won't
let a sideloaded app do.

## The on-device LLM reality check (important)

Apple's **FoundationModels** on-device LLM requires **Apple Intelligence**, which
needs an **A17 Pro or M-series** chip. The **iPhone 12 Pro's A14 is not eligible**
— `SystemLanguageModel.default.availability` returns `.unavailable(.deviceNotEligible)`.

The app is built and shipped with this feature (it compiles and runs), but on your
specific phone it will show the unavailable banner and won't generate text. It works
for real on an iPhone 15 Pro / 16 / 17 or an Apple-silicon iPad/Mac. The prompt can
still be pushed up so you can test the flow. There is **no way** to run Apple's
system model on the A14 — that's a hardware gate, not a settings toggle.

## Sensors worth adding

Already shipped a **Sensor snapshot** (motion, barometer, magnetometer, steps,
battery, proximity, brightness, thermal). Beyond that:

| Sensor / source | Framework | iPhone 12 Pro | Notes / verdict |
| --- | --- | --- | --- |
| Accel / gyro / magnetometer / attitude | CoreMotion | ✅ | **Shipped** (one-shot). Could add continuous streaming like location. |
| Barometric pressure + rel. altitude | CMAltimeter | ✅ (has barometer) | **Shipped.** Nice for altitude/weather-edge data. |
| Pedometer steps / cadence / floors | CoreMotion | ✅ | **Shipped** (steps today). Needs Motion usage string. |
| Compass heading | CoreLocation / CoreMotion | ✅ | Partially (motion heading). Could add true/magnetic heading stream. |
| **LiDAR depth / room scan** | ARKit / RoomPlan | ✅ (12 Pro has LiDAR) | **High-value & distinctive.** Capture a depth map or a `.usdz`/`RoomPlan` model and push it. Bigger lift (ARSession/RoomCaptureSession). Recommend next. |
| Camera depth (Portrait/dual-cam) | AVFoundation | ✅ | Attach `AVDepthData` alongside a photo. Medium lift. |
| **On-device OCR / object detection** on captured photos | Vision | ✅ | **Cheap, high value.** Run `RecognizeTextRequest`/classification before upload; attach extracted text/labels to metadata. Recommend next. |
| On-device speech-to-text | Speech | ✅ | **Shipped** as optional transcript on audio. |
| NFC tag read (NDEF) | CoreNFC | ✅ | Tap-to-read a tag → push its payload. Needs an entitlement + usage string; easy-ish. Good stretch. |
| Ambient light | — | ⚠️ | No public API for lux. Only screen brightness (shipped) as a proxy. |
| Health data (HR, sleep, workouts) | HealthKit | ✅ (HR needs a Watch) | Rich, but heavy consent model. Stretch. |
| Local weather | WeatherKit | ✅ | Derived from location, not a sensor; needs a (free-tier) Apple entitlement. Stretch. |
| Fall/crash-style motion events | CoreMotion | ✅ | Detect significant motion and auto-capture. Fun edge trigger. |

## Connectivity — what's actually possible

You asked specifically about serial/UART and "other devices plugged in." Here's the
honest picture on iOS:

| Modality | Feasible on a sideloaded app? | Reality |
| --- | --- | --- |
| **BLE (Bluetooth Low Energy)** | ✅ Yes | **Shipped.** Scan/connect/subscribe as a central. Full access. |
| Classic Bluetooth serial (RFCOMM/SPP) | ❌ No | Requires the **MFi Program** + ExternalAccessory. Not available to hobby apps. |
| **USB / UART / serial to a plugged-in device** | ❌ Effectively no | iOS gives no general USB-serial API. Wired accessories need **MFi** (ExternalAccessory). The 12 Pro's **Lightning** port makes this worse than USB-C iPads. Practical answer: bridge the UART device to **BLE** (e.g. an nRF/ESP32) and use the BLE capture already in the app. |
| Wi-Fi scanning / nearby SSIDs | ❌ No | `NEHotspotHelper` needs a special Apple entitlement (not granted to indie apps). Only the *current* SSID via `NEHotspotNetwork` with location permission. |
| **TCP/UDP/WebSocket client** to ingest another device's stream | ✅ Yes | Great option: use **Network.framework** (`NWConnection`) to connect to a device/server on the LAN and capture its byte stream — same "capture → event" pattern as BLE. Recommend as the general "other devices" answer. |
| **Bonjour / local discovery** | ✅ Yes | `NWBrowser` to find services on the LAN (needs local-network permission, already declared). |
| **Multipeer Connectivity** | ✅ Yes | Peer-to-peer to nearby iPhones/Macs over Wi-Fi/BLE. Good for phone-to-phone capture. |
| **Ultra-wideband ranging** | ✅ (12 Pro has U1) | `NearbyInteraction` distance/direction to another U1 device. Niche but the hardware's there. |
| Push *receive* (server → app) | ⚠️ Needs paid account | Real remote push needs APNs + a paid membership. For the "inbox/consume" idea, **polling** (as built) or a WebSocket is the sideload-friendly path. |

**Takeaway for "serial/other devices":** you can't touch the wire directly on iOS.
The two realistic ingestion paths are **BLE** (built) and a **Network.framework
socket client** (recommended next) — plus Multipeer for phone-to-phone.

## Beyond the brief — what this draft already added

- **Sensor snapshot** modality (motion/barometer/magnetometer/steps/telemetry).
- **On-device transcription** of voice memos (Speech), attached as metadata.
- **Device context** stamped on every event (model, OS, battery, thermal, IDFV).
- **Local outbox with retry** so nothing is lost without a backend.
- **Mock server** to exercise the whole push/pull loop locally.

## Suggested priority order for the next pass

1. **Network.framework socket client** — the real answer to "capture other devices."
2. **Vision OCR/labels** on photos — cheap, high signal, on-device.
3. **LiDAR depth / RoomPlan capture** — distinctive to this exact phone.
4. **NFC tag read** — quick, tactile capture trigger.
5. **Continuous sensor streaming** (mirror the location switch for motion).
6. **Background upload + retry queue** via `URLSession` background configuration so
   large media finishes uploading after you leave the app.

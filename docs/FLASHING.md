# Flashing to your iPhone 12 Pro

Step-by-step to build and run this on a physical iPhone 12 Pro (iOS 26.5) using a
**free** Apple ID. You do not need a paid Developer Program membership for personal
testing (see the free-provisioning limits at the bottom).

## 0. One-time toolchain setup (already done on this machine)

```bash
sudo xcode-select -s /Applications/Xcode.app/Contents/Developer
sudo xcodebuild -license accept
```

Launch Xcode once so it installs any additional required components.

## 1. Open the project

```bash
open app/BasicEventProducer.xcodeproj
```

> The Xcode project lives at `app/BasicEventProducer.xcodeproj`, **not** the repo
> root. Opening the wrong path fails with *"missing its project.pbxproj file"*.

There are no external dependencies and nothing to `pod install` — it's a plain
SwiftUI app that opens straight in Xcode.

## 2. Set your signing team

1. In the Project navigator, select the **BasicEventProducer** project → the
   **BasicEventProducer** target → **Signing & Capabilities**.
2. Tick **Automatically manage signing**.
3. **Team:** pick your Apple ID. If it isn't listed, click *Add an Account…*
   (or Xcode ▸ Settings ▸ Accounts ▸ **+** ▸ Apple ID) and sign in. A free Apple
   ID becomes a **Personal Team**.
4. The bundle identifier ships as `dev.mbw.BasicEventProducer`. If Xcode complains
   it's unavailable, change it to anything unique, e.g. `dev.mbw.BasicEventProducer1`.

> The project intentionally ships with an **empty `DEVELOPMENT_TEAM`** so it opens
> without a signing error — you must set the team once as above.

## 3. Prepare the phone

1. Connect the iPhone with a Lightning cable. On the phone, tap **Trust This
   Computer** and enter your passcode.
2. Enable **Developer Mode**: Settings ▸ Privacy & Security ▸ **Developer Mode** ▸
   on ▸ restart. (On the very first install Xcode will prompt you to do this.)

## 4. Build & run

Once signing (step 2) and the phone (step 3) are set up, the fastest path is one
command from the repo root — no need to open Xcode:

```bash
just flash            # Release
just flash Debug      # Debug
```

This runs `tools/flash.sh`, which builds, installs and launches on the connected
iPhone via `xcodebuild`/`devicectl`. If device auto-detection misfires, run
`xcrun devicectl list devices` and `export WOS_DEVICE=<udid>`.

To do it from Xcode instead:

1. In Xcode's toolbar, set the run destination (next to the scheme) to **your
   iPhone** (not a simulator).
2. Press **Run** (⌘R). Xcode builds, signs, installs and launches.

## 5. Trust the developer certificate

The first launch shows *"Untrusted Developer"*. On the phone:

Settings ▸ General ▸ **VPN & Device Management** ▸ under *Developer App* tap your
Apple ID ▸ **Trust**. Re-launch the app.

## 6. Grant permissions

As you exercise each feature the app requests: Location, Microphone, Camera,
Bluetooth, Motion & Fitness, Speech Recognition, and **Local Network** (for a
LAN endpoint). Approve each. You can revisit these in Settings ▸ *Event Producer*.

## 7. Try it with no backend (default)

Leave the **Produce endpoint** blank in the app's Settings tab. Every capture is
stored locally and shows up in the **Outbox** as `pending`. This is the intended
fallback behaviour until you have a server.

## 8. Try it against the local mock server (optional)

A tiny stdlib server is included to prove the push path end-to-end:

```bash
python3 tools/mock_server.py        # listens on 0.0.0.0:8080
```

Find your Mac's LAN IP:

```bash
ipconfig getifaddr en0              # e.g. 192.168.1.42
```

In the app's **Settings**, with the phone on the **same Wi-Fi**:

- Produce endpoint: `http://192.168.1.42:8080/produce`
- Consume endpoint: `http://192.168.1.42:8080/consume`

Capture a note/photo/etc. — the terminal running the server prints the event JSON
and saves any blob to disk. The first request triggers iOS's **Local Network**
permission prompt; allow it. (Plain-HTTP LAN calls work because `Info.plist`
relaxes App Transport Security for local dev — tighten that before shipping.)

## Free-provisioning limits (personal team)

- Apps signed with a free Apple ID **expire after 7 days** — re-run from Xcode to
  refresh. A paid Apple Developer Program membership ($99/yr) removes this.
- Up to **3 sideloaded apps** per device and up to **10 devices** per account.
- Some capabilities (push, associated domains, etc.) need a paid account; none of
  this app's features do.

## Command-line build (optional)

Compile-check without a device (what was used to verify this project):

```bash
xcodebuild -project app/BasicEventProducer.xcodeproj -scheme BasicEventProducer \
  -sdk iphonesimulator -destination 'generic/platform=iOS Simulator' \
  CODE_SIGNING_ALLOWED=NO build
```

Install to a connected device from the CLI (needs your team id):

```bash
xcodebuild -project app/BasicEventProducer.xcodeproj -scheme BasicEventProducer \
  -destination 'platform=iOS,name=<Your iPhone>' \
  -allowProvisioningUpdates DEVELOPMENT_TEAM=<YOUR_TEAM_ID> build
```

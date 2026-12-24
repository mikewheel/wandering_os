---
name: flash-the-iphone
description: Build, install, and launch the iOS capture app on a physical iPhone over USB with just flash (sideload, install the app on the phone, re-flash an expired build).
---
# Flash the iPhone

`just flash` builds the app with `xcodebuild`, then installs and launches it on a USB-connected iPhone with `xcrun devicectl`. It needs a Mac with
Xcode and an iPhone on iOS 26 or later. AWS and the backend are not involved.

## Read first
- docs/GETTING_STARTED.md §6: the one-time setup of the signing team, Developer Mode and certificate trust.
- app/README.md, "Building and flashing".

## Commands
```bash
just flash                     # Release build, install, launch
just flash Debug
xcrun devicectl list devices   # find the UDID
WOS_DEVICE=<udid> just flash   # over Wi-Fi, or when detection fails
WOS_XCODE=/Applications/Xcode-beta.app just flash   # build with another Xcode
```

## Gotchas
- The project names the owner's Apple team in `DEVELOPMENT_TEAM`. With another Apple ID, pick your own team in Xcode under Signing & Capabilities, or signing fails.
- The app carries the HealthKit entitlement, so its profile is specific to the app instead of the team's wildcard profile. The first flash with it registers the App ID `dev.mbw.BasicEventProducer` with HealthKit and creates that profile: keep the Mac online and Xcode signed in to the Apple ID under Settings → Accounts, and accept any pending program agreement at https://developer.apple.com/account (the build's error then says "PLA Update available"). When registration fails, the build stops with a signing error before the install and the phone keeps its current build. After a successful flash, `codesign -d --entitlements - build/Build/Products/Release-iphoneos/BasicEventProducer.app` lists `com.apple.developer.healthkit`.
- With a free Apple ID the app stops launching after 7 days and a phone can hold 3 such apps. The paid program ($99/yr) extends this to a year. On a free account, flash shortly before a trip.
- On the first launch, trust the developer certificate on the phone under Settings → General → VPN & Device Management.
- Open `app/BasicEventProducer.xcodeproj` in Xcode. Opening the repo root fails with "missing its project.pbxproj file".
- To try the app without a backend, leave the produce URL blank and captures stay in the Outbox.

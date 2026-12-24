import AVFoundation
import CoreLocation
import SwiftUI
import XCTest
@testable import BasicEventProducer

/// A voice memo that was not sent outlives its screen and the app. The next
/// visit to the Audio screen offers it, with the time and place of the
/// recording.
@MainActor
final class UnsentMemoTests: XCTestCase {
    private let kyoto = MediaOrigin.Place(latitude: 35.0116, longitude: 135.7681, altitude: 50.5, horizontalAccuracy: 8)
    private var silence: Silence!
    private var memos: UnsentMemos!
    private var host: ScreenHost!

    override func setUp() async throws {
        silence = Silence()
        memos = .temporary()
        host = try ScreenHost()
    }

    override func tearDown() async throws {
        host.close()
        host.fixture.store.delete(host.fixture.allEvents)   // and their files
        try? FileManager.default.removeItem(at: memos.directory)
    }

    // MARK: Helpers

    private func newRecorder() -> AudioRecorder { AudioRecorder(microphone: silence.microphone, memos: memos) }

    /// The recorder of an Audio screen that has just opened.
    private func visit() -> AudioRecorder {
        let recorder = newRecorder()
        recorder.restore()
        return recorder
    }

    /// Records a memo, stops, and leaves the screen.
    @discardableResult
    private func leaveMemo(at place: MediaOrigin.Place? = nil) async throws -> URL {
        let recorder = newRecorder()
        await recorder.start(at: place)
        let spy = try XCTUnwrap(silence.recorders.last)
        try writeSilence(2.5, to: spy.url)
        recorder.stop()
        return spy.url
    }

    /// Leaves a memo that was recorded at another time.
    private func leaveMemo(from takenAt: Date) throws {
        let url = memos.newFile()
        try memos.note(MediaOrigin(takenAt: takenAt, tzOffsetMin: 540, place: kyoto), for: url)
        try writeSilence(2.5, to: url)
    }

    /// Leaves what is on the phone when iOS ends the app during a recording.
    private func leaveCutOffRecording(from takenAt: Date) throws {
        let url = memos.newFile()
        try memos.note(MediaOrigin(takenAt: takenAt, tzOffsetMin: 540), for: url)
        try Data("cut off".utf8).write(to: url)
    }

    /// Waits up to five seconds.
    private func wait(until done: () -> Bool) async throws {
        let end = Date() + 5
        while !done(), Date() < end { try await Task.sleep(for: .milliseconds(20)) }
    }

    // MARK: The recorder

    func testTheNextVisitOffersTheMemo() async throws {
        let before = Date()
        let url = try await leaveMemo(at: kyoto)
        let recorder = visit()
        XCTAssertEqual(recorder.recordedURL, url)
        XCTAssertEqual(recorder.recordedDuration, 2.5, accuracy: 0.1)
        XCTAssertEqual(recorder.summary, "Recorded 00:02")
        XCTAssertNil(recorder.lastError)

        let origin = try XCTUnwrap(recorder.origin)
        XCTAssertEqual(origin.place, kyoto)
        XCTAssertEqual(origin.tzOffsetMin, EnvelopeBuilder.tzOffsetMinutes(at: before))
        let takenAt = try XCTUnwrap(origin.takenAt)
        XCTAssertTrue((before...Date()).contains(takenAt))
    }

    func testNothingIsOfferedWithoutAMemo() {
        let recorder = visit()
        XCTAssertNil(recorder.recordedURL)
        XCTAssertNil(recorder.lastError)
    }

    /// SwiftUI can hand the next visit the recorder of the last one.
    func testTheNextVisitCanHaveTheSameRecorder() async throws {
        let recorder = visit()
        await recorder.start(at: kyoto)
        let started = Date()
        let spy = try XCTUnwrap(silence.recorders.last)
        recorder.restore()
        XCTAssertTrue(recorder.isRecording, "the recording goes on")
        XCTAssertNil(recorder.recordedURL)

        try writeSilence(2.5, to: spy.url)
        recorder.stop()
        XCTAssertNil(recorder.origin, "a memo of this visit is saved as of now")
        recorder.lastError = "Couldn't start recording."
        recorder.restore()
        XCTAssertEqual(recorder.recordedURL, spy.url)
        XCTAssertEqual(recorder.recordedDuration, 2.5, accuracy: 0.1)
        XCTAssertEqual(recorder.origin?.place, kyoto)
        XCTAssertLessThanOrEqual(try XCTUnwrap(recorder.origin?.takenAt), started)
        XCTAssertNil(recorder.lastError)

        recorder.discard()
        recorder.restore()
        XCTAssertNil(recorder.recordedURL)
    }

    func testADiscardedMemoIsGone() async throws {
        try await leaveMemo()
        let recorder = visit()
        XCTAssertNotNil(recorder.recordedURL)
        recorder.discard()
        XCTAssertNil(recorder.recordedURL)
        XCTAssertNil(recorder.origin)
        XCTAssertEqual(recorder.recordedDuration, 0)
        XCTAssertEqual(memos.files, [])
        XCTAssertNil(visit().recordedURL)
    }

    func testTheMemoStaysUntilTheNextRecordingRuns() async throws {
        let last = try await leaveMemo(at: kyoto)
        let kept = memos.files
        let recorder = visit()
        for failure in [Silence.Failure.opening, .recorder, .start] {
            silence.failure = failure
            await recorder.start()
            XCTAssertNotNil(recorder.lastError, "\(failure)")
            XCTAssertEqual(recorder.recordedURL, last, "\(failure)")
            XCTAssertEqual(recorder.origin?.place, kyoto, "\(failure)")
            XCTAssertEqual(memos.files, kept, "\(failure)")
        }

        silence.failure = nil
        await recorder.start()
        XCTAssertNil(recorder.origin)
        try writeSilence(1, to: try XCTUnwrap(silence.recorders.last).url)
        recorder.stop()
        XCTAssertEqual(Set(memos.files).intersection(kept), [])
        XCTAssertEqual(visit().recordedURL, silence.recorders.last?.url)
    }

    /// iOS ended the app, so nobody closed the file.
    func testARecordingThatTheAppDidNotOutlive() async throws {
        let recorder = newRecorder()
        await recorder.start()
        let cutOff = try XCTUnwrap(silence.recorders.last).url
        let whole = URL.temporaryDirectory.appending(path: "\(UUID().uuidString).m4a")
        defer { try? FileManager.default.removeItem(at: whole) }
        try writeSilence(1, to: whole) { try Data(contentsOf: whole).write(to: cutOff) }

        let next = visit()
        XCTAssertNil(next.recordedURL)
        XCTAssertEqual(next.lastError, "The last recording could not be saved.")
        XCTAssertEqual(memos.files, [])
        XCTAssertNil(visit().lastError, "it is said once")
        recorder.stop()
    }

    /// iOS ended the app just as a recording began that was to replace the memo.
    func testACutOffRecordingLeavesTheMemoBeforeIt() async throws {
        let now = Date()
        try leaveMemo(from: now - 3_600)
        try leaveCutOffRecording(from: now - 60)
        try await host.show(CaptureHomeView(memos: memos))
        try await host.scroll(to: audio)
        let saysSo = await host.says("A memo has not been sent")
        XCTAssertTrue(saysSo)

        let recorder = visit()
        XCTAssertEqual(try XCTUnwrap(recorder.origin?.takenAt).timeIntervalSince(now), -3_600, accuracy: 0.001)
        XCTAssertEqual(recorder.summary, "Recorded 00:02")
        XCTAssertEqual(recorder.lastError, "The last recording could not be saved.")
        XCTAssertEqual(memos.files.count, 2, "the memo and its note")
        XCTAssertNil(visit().lastError)
    }

    func testAFileThatCouldNotBeClosedIsNotKept() async throws {
        let recorder = newRecorder()
        await recorder.start()
        let spy = try XCTUnwrap(silence.recorders.last)
        try writeSilence(1, to: spy.url)
        recorder.stop()
        XCTAssertEqual(memos.files.count, 2, "the recording and its note")
        recorder.audioRecorderDidFinishRecording(spy, successfully: false)
        try await wait { recorder.lastError != nil }
        XCTAssertEqual(memos.files, [])
    }

    func testTheEndOfTheAppClosesTheRecording() async throws {
        let recorder = newRecorder()
        await recorder.start()
        let spy = try XCTUnwrap(silence.recorders.last)
        NotificationCenter.default.post(name: UIApplication.willTerminateNotification, object: nil)
        XCTAssertTrue(spy.isClosed)
        XCTAssertEqual(recorder.recordedURL, spy.url)
        XCTAssertFalse(recorder.wasInterrupted)
    }

    func testTheNewestMemoIsOffered() throws {
        let now = Date()
        for age in [3_600.0, 7_200, 5_400] { try leaveMemo(from: now - age) }
        XCTAssertEqual(try XCTUnwrap(visit().origin?.takenAt).timeIntervalSince(now), -3_600, accuracy: 0.001)
    }

    /// iOS can empty the temporary folder while the app is closed.
    func testMemosLieWhereIOSLeavesThem() {
        XCTAssertEqual(UnsentMemos.shared.directory.deletingLastPathComponent().path, URL.applicationSupportDirectory.path)
    }

    /// A fix without an altitude says 0.
    func testAPlaceWithoutAnAltitude() {
        host.location.latest = CLLocation(latitude: 35.0116, longitude: 135.7681)
        let place = CaptureGeotagger.placeInHand(location: host.location, engine: host.engine, zones: host.zones)
        XCTAssertNotNil(place)
        XCTAssertNil(place?.altitude)
    }

    // MARK: The Audio screen

    private let recordButton = IndexPath(item: 0, section: 0)
    private let discardButton = IndexPath(item: 2, section: 0)

    private func openAudio(_ recorder: AudioRecorder? = nil) async throws {
        let recorder = recorder ?? newRecorder()
        try await host.show(NavigationStack { AudioCaptureView(recorder: recorder) })
    }

    /// Sends the memo on screen and returns its event.
    private func send() async throws -> Event {
        try await host.pressBarButton("Send")
        await host.settle(10) { host.fixture.allEvents.first?.status == .sent }
        await host.producer.flushPending()
        XCTAssertEqual(host.fixture.allEvents.map(\.type), [.audio])
        return try XCTUnwrap(host.fixture.allEvents.first)
    }

    /// The phone is somewhere else by now, on another trip.
    func testAnEarlierMemoIsSentAsItWasRecorded() async throws {
        let now = Date()
        let past = host.fixture.trips.startTrip(named: "Autumn", publishWhileLive: true, at: now - 7_200)
        host.fixture.trips.endTrip(at: now - 3_600)
        host.fixture.trips.startTrip(named: "Osaka", publishWhileLive: true, at: now - 1_800)
        host.location.latest = CLLocation(latitude: 34.7, longitude: 135.5)
        try leaveMemo(from: now - 5_400)

        try await openAudio()
        let namesItsTrip = await host.says("Autumn")
        XCTAssertTrue(namesItsTrip)
        let event = try await send()
        XCTAssertEqual(event.createdAt.timeIntervalSince(now), -5_400, accuracy: 0.001)
        XCTAssertEqual(event.tzOffsetMin, 540)
        XCTAssertEqual(event.tripId, past.id)
        XCTAssertEqual(event.place, .at(latitude: 35.0116, longitude: 135.7681))
        XCTAssertEqual(event.metadata["altitude"], .double(50.5))
        XCTAssertNotNil(event.blobFilename)
        XCTAssertEqual(memos.files, [], "it would be offered again")
    }

    /// It would be published with the trip that is under way by now.
    func testAnEarlierMemoFromBeforeTheTripStaysOutOfIt() async throws {
        let now = Date()
        host.fixture.trips.startTrip(named: "Osaka", publishWhileLive: true, at: now - 1_800)
        try leaveMemo(from: now - 5_400)
        try await openAudio()
        let saysSo = await host.says("No trip")
        XCTAssertTrue(saysSo)
        let event = try await send()
        XCTAssertNil(event.tripId)
    }

    func testAnEarlierMemoCanGoOutWithoutItsPlace() async throws {
        host.location.latest = CLLocation(latitude: 34.7, longitude: 135.5)
        try leaveMemo(from: Date() - 5_400)
        try await openAudio()
        try await host.flip(switch: 0)
        let saysSo = await host.says("Not included")
        XCTAssertTrue(saysSo)
        let event = try await send()
        XCTAssertEqual(event.place, .nowhere)
    }

    func testAnEarlierMemoFromInsideAPrivacyZoneHasNoPlace() async throws {
        host.location.latest = CLLocation(latitude: 34.7, longitude: 135.5)
        host.zones.add(PrivacyZone(name: "Hotel", lat: kyoto.latitude, lon: kyoto.longitude, kind: .lodging))
        try leaveMemo(from: Date() - 5_400)
        try await openAudio()
        let saysSo = await host.says("Left out (privacy zones)")
        XCTAssertTrue(saysSo)
        let event = try await send()
        XCTAssertEqual(event.place, .nowhere)
    }

    /// The phone's own place is never used instead.
    func testAnEarlierMemoWithoutAPlace() async throws {
        host.location.latest = CLLocation(latitude: 34.7, longitude: 135.5)
        try await leaveMemo()
        try await openAudio()
        let saysSo = await host.says("Unknown")
        XCTAssertTrue(saysSo)
        XCTAssertFalse(host.spoken.contains { $0.label.contains("Include Location") })
        let event = try await send()
        XCTAssertEqual(event.place, .nowhere)
    }

    private func fix(age: TimeInterval) -> CLLocation {
        CLLocation(coordinate: .init(latitude: 35.0116, longitude: 135.7681), altitude: 50.5, horizontalAccuracy: 8,
                   verticalAccuracy: 5, timestamp: Date() - age)
    }

    /// Opens the Audio screen and presses Record.
    private func openAndRecord() async throws -> AudioRecorder {
        let recorder = newRecorder()
        try await openAudio(recorder)
        try await record(with: recorder)
        return recorder
    }

    private func record(with recorder: AudioRecorder) async throws {
        try await host.press(row: recordButton)
        await host.settle(3) { recorder.isRecording }
        XCTAssertTrue(recorder.isRecording)
    }

    /// The screen takes the place that the phone has in hand as the recording
    /// starts, under the rules for every capture.
    func testTheRecordingKeepsWhereItWasMade() async throws {
        func recordedPlace() async throws -> MediaOrigin.Place? {
            let recorder = try await openAndRecord()
            try writeSilence(1, to: try XCTUnwrap(silence.recorders.last).url)
            recorder.stop()
            let place = visit().origin?.place
            recorder.discard()
            return place
        }

        host.location.latest = fix(age: 10)
        let fresh = try await recordedPlace()
        XCTAssertEqual(fresh, kyoto)

        host.location.latest = fix(age: 300)
        let old = try await recordedPlace()
        XCTAssertNil(old, "the phone can be elsewhere by now")

        host.location.latest = fix(age: 10)
        host.zones.add(PrivacyZone(name: "Hotel", lat: kyoto.latitude, lon: kyoto.longitude, kind: .lodging))
        let hidden = try await recordedPlace()
        XCTAssertNil(hidden)
        XCTAssertFalse(host.location.hasPendingOneShot, "a recording does not wake the radio")
    }

    /// The next visit offers the memo with its place, or without, as "Include
    /// Location" was left on the last one.
    func testTheSwitchCountsAsItWasLeft() async throws {
        func flip(_ when: String, to place: MediaOrigin.Place?) async throws {
            try await host.flip(switch: 0)
            await host.settle(3) { memos.all.first?.origin.place == place }
            XCTAssertEqual(memos.all.first?.origin.place, place, when)
        }
        host.location.latest = fix(age: 10)
        let recorder = newRecorder()
        try await openAudio(recorder)
        try await host.flip(switch: 0)
        try await record(with: recorder)
        XCTAssertEqual(memos.all.count, 1)
        XCTAssertNil(memos.all.first?.origin.place, "off before the recording")
        try await flip("on during the recording", to: kyoto)
        try await flip("off during the recording", to: nil)
        try writeSilence(1, to: try XCTUnwrap(silence.recorders.last).url)
        recorder.stop()
        try await flip("on after the recording", to: kyoto)

        // The next visit, whose switch is on.
        try await openAudio()
        try await flip("off", to: nil)
        try await flip("on again", to: kyoto)
        try await flip("off again", to: nil)
        XCTAssertNil(visit().origin?.place)
    }

    /// The memo is still one of this visit, and is saved with the place of Send.
    func testAnotherTabInBetweenIsNoNewVisit() async throws {
        let recorder = newRecorder()
        try await host.show(TabView {
            NavigationStack { AudioCaptureView(recorder: recorder) }
                .tabItem { Label("Capture", systemImage: "plus.circle") }
            Color.clear.tabItem { Label("Outbox", systemImage: "tray.full") }
        })
        try await host.press(row: recordButton)
        await host.settle(10) { recorder.isRecording }
        try writeSilence(2.5, to: try XCTUnwrap(silence.recorders.last).url)
        recorder.stop()
        XCTAssertNotNil(recorder.recordedURL)
        try await host.openTab(1)
        try await host.openTab(0)
        XCTAssertNotNil(recorder.recordedURL)
        XCTAssertNil(recorder.origin)
    }

    func testDiscardAsksFirst() async throws {
        try await leaveMemo()
        let recorder = newRecorder()
        try await openAudio(recorder)
        try await host.press(row: discardButton)
        try await host.dialog("Discard the memo of 00:02?")
        XCTAssertNotNil(recorder.recordedURL)

        try await host.answer("Discard the memo of 00:02?", with: "Discard")
        await host.settle(10) { recorder.recordedURL == nil }
        XCTAssertNil(recorder.recordedURL)
        XCTAssertEqual(memos.files, [])
        await host.settle(10) { !host.hasEnabledBarButton }
        XCTAssertFalse(host.hasEnabledBarButton, "there is nothing to send")
    }

    // MARK: The Capture tab

    private let audio = IndexPath(item: 0, section: 4)

    /// The Audio screen says that it is lost.
    func testTheCaptureTabIsSilentAboutAFileThatCannotBePlayed() async throws {
        try leaveCutOffRecording(from: Date())
        try await host.show(CaptureHomeView(memos: memos))
        try await host.scroll(to: audio)
        let isSilent = await host.says("Voice memo + optional transcript")
        XCTAssertTrue(isSilent)
    }

    func testTheCaptureTabSaysThatAMemoWaits() async throws {
        try await leaveMemo()
        try await host.show(CaptureHomeView(memos: memos))
        try await host.scroll(to: audio)
        let saysSo = await host.says("A memo has not been sent")
        XCTAssertTrue(saysSo)

        try await host.follow(row: audio)
        let isOffered = await host.says("Recorded 00:02")
        XCTAssertTrue(isOffered)
        _ = try await send()   // which closes the screen
        try await host.scroll(to: audio)
        let isBack = await host.says("Voice memo + optional transcript")
        XCTAssertTrue(isBack)
        XCTAssertFalse(host.spoken.contains { $0.label.contains("has not been sent") })
    }

    /// The Capture tab says the same before and after, so SwiftUI keeps the
    /// recorder that made the second memo.
    func testAMemoThatReplacedAnotherIsSentAsItWasRecorded() async throws {
        try await leaveMemo()
        try await host.show(CaptureHomeView(microphone: silence.microphone, memos: memos))
        try await host.scroll(to: audio)
        try await host.follow(row: audio)
        let offersTheFirst = await host.says("Recorded 00:02")
        XCTAssertTrue(offersTheFirst)

        try await host.press(row: recordButton)
        try await host.answer("Replace the memo of 00:02?", with: "Record a new one")
        await host.settle(10) { silence.recorders.count == 2 && silence.recorders[1].isRunning }
        try writeSilence(4.5, to: try XCTUnwrap(silence.recorders.last).url)
        try await host.press(row: recordButton)
        await host.settle(10) { host.hasWayBack }
        let stopped = Date()
        try await host.goBack()

        try await host.follow(row: audio)
        let offersTheSecond = await host.says("Recorded 00:04")
        XCTAssertTrue(offersTheSecond)
        let event = try await send()
        XCTAssertLessThan(event.createdAt, stopped)
        XCTAssertEqual(memos.files, [])
    }
}

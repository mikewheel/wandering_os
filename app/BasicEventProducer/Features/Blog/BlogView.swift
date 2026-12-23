import SwiftUI
import WebKit

/// In-app mirror of the published trip page (PRD §4.7) — byte-identical to what
/// friends see, by construction. Pull-to-refresh; LIVE, PAUSED or HELD badge while
/// a trip is active; owner token injected as `?token=` on first load so owner mode works.
/// Opening the tab and pulling to refresh also ask the server whether the
/// owner released, renamed or deleted the active trip (`TripStateService`).
struct BlogView: View {
    @Environment(AppSettings.self) private var settings
    @Environment(TripManager.self) private var trips
    @Environment(TripStateService.self) private var tripState

    var body: some View {
        NavigationStack {
            Group {
                if let url = targetURL {
                    BlogWebView(url: url, onRefresh: { Task { await tripState.checkActiveTrip() } })
                        .ignoresSafeArea(edges: .bottom)
                        .overlay(alignment: .topTrailing) {
                            if let trip = trips.activeTrip {
                                LiveBadge(trip: trip).padding(12)
                            }
                        }
                } else {
                    ContentUnavailableView(
                        "No blog URL",
                        systemImage: "globe",
                        description: Text("Set the blog base URL in Settings to mirror the published trip page here.")
                    )
                }
            }
            .navigationTitle(trips.activeTrip?.name ?? "Blog")
            .navigationBarTitleDisplayMode(.inline)
            // Runs each time the tab is selected.
            .task { await tripState.checkActiveTrip() }
        }
    }

    /// `<base>/?trip=trips/<tripId>` for the active trip, the site index
    /// otherwise and during a held trip; the owner token rides along as a
    /// query parameter on first load. See BlogURL for why the trip is a query
    /// param, not a path.
    private var targetURL: URL? {
        BlogURL.target(
            base: settings.blogBaseURL,
            activeTrip: trips.activeTrip,
            token: settings.authToken
        )
    }
}

/// The active trip's pill: "● LIVE" while its page is published, "PAUSED"
/// while it is paused, and "HELD" while the server holds its page until the
/// trip ends or the owner releases it. A paused held trip shows "HELD" too:
/// the hold is what keeps the tab on the home page.
struct LiveBadge: View {
    let trip: TripRecord

    private var isPaused: Bool { trip.pausedAt != nil }
    private var isHeld: Bool { trip.isHeld }

    var text: String { isHeld ? "HELD" : isPaused ? "PAUSED" : "● LIVE" }

    var body: some View {
        Text(text)
            .font(.caption2.bold())
            .foregroundStyle(.white)
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
            .background(isHeld ? .indigo : isPaused ? .orange : .red, in: Capsule())
            .accessibilityLabel(isHeld ? "Trip page is held until the trip ends"
                                : isPaused ? "Trip is paused" : "Trip is live")
    }
}

/// WKWebView wrapper with pull-to-refresh; reloads when the target URL changes
/// (trip started/ended, settings edited).
struct BlogWebView: UIViewRepresentable {
    let url: URL
    /// Runs on each pull to refresh, beside the reload.
    var onRefresh: () -> Void = {}

    /// Videos on the page play inside their card; an iPhone's default is full screen.
    static func makeWebView() -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.allowsInlineMediaPlayback = true
        return WKWebView(frame: .zero, configuration: configuration)
    }

    func makeUIView(context: Context) -> WKWebView {
        let webView = Self.makeWebView()
        webView.allowsBackForwardNavigationGestures = true
        webView.navigationDelegate = context.coordinator

        let refresh = UIRefreshControl()
        refresh.addTarget(context.coordinator, action: #selector(Coordinator.refresh(_:)), for: .valueChanged)
        webView.scrollView.refreshControl = refresh
        context.coordinator.webView = webView

        webView.load(URLRequest(url: url))
        return webView
    }

    func updateUIView(_ webView: WKWebView, context: Context) {
        context.coordinator.onRefresh = onRefresh
        if context.coordinator.currentURL != url {
            context.coordinator.currentURL = url
            webView.load(URLRequest(url: url))
        }
    }

    func makeCoordinator() -> Coordinator { Coordinator(url: url, onRefresh: onRefresh) }

    final class Coordinator: NSObject, WKNavigationDelegate {
        var currentURL: URL
        var onRefresh: () -> Void
        weak var webView: WKWebView?

        init(url: URL, onRefresh: @escaping () -> Void = {}) {
            currentURL = url
            self.onRefresh = onRefresh
        }

        @objc func refresh(_ sender: UIRefreshControl) {
            onRefresh()
            webView?.reload()
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            webView.scrollView.refreshControl?.endRefreshing()
        }

        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
            webView.scrollView.refreshControl?.endRefreshing()
        }

        func webView(_ webView: WKWebView,
                     didFailProvisionalNavigation navigation: WKNavigation!,
                     withError error: Error) {
            webView.scrollView.refreshControl?.endRefreshing()
        }
    }
}

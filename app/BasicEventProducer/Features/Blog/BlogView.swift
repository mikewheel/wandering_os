import SwiftUI
import WebKit

/// In-app mirror of the published trip page (PRD §4.7) — byte-identical to what
/// friends see, by construction. Pull-to-refresh; LIVE badge while a trip is
/// active; owner token injected as `?token=` on first load so owner mode works.
struct BlogView: View {
    @Environment(AppSettings.self) private var settings
    @Environment(TripManager.self) private var trips

    var body: some View {
        NavigationStack {
            Group {
                if let url = targetURL {
                    BlogWebView(url: url)
                        .ignoresSafeArea(edges: .bottom)
                        .overlay(alignment: .topTrailing) {
                            if trips.hasActiveTrip {
                                LiveBadge().padding(12)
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
        }
    }

    /// `<base>/trips/<tripId>/` for the active trip, the site index otherwise;
    /// the owner token rides along as a query parameter on first load.
    private var targetURL: URL? {
        guard let base = settings.blogBaseURL else { return nil }
        var absolute = base.absoluteString
        while absolute.hasSuffix("/") { absolute.removeLast() }
        if let trip = trips.activeTrip {
            absolute += "/trips/\(trip.id.uuidString.lowercased())/"
        }
        guard var components = URLComponents(string: absolute) else { return nil }
        if !settings.authToken.isEmpty {
            var query = components.queryItems ?? []
            query.append(URLQueryItem(name: "token", value: settings.authToken))
            components.queryItems = query
        }
        return components.url
    }
}

/// "● LIVE" pill shown while the active trip is publishing.
struct LiveBadge: View {
    var body: some View {
        Text("● LIVE")
            .font(.caption2.bold())
            .foregroundStyle(.white)
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
            .background(.red, in: Capsule())
            .accessibilityLabel("Trip is live")
    }
}

/// WKWebView wrapper with pull-to-refresh; reloads when the target URL changes
/// (trip started/ended, settings edited).
struct BlogWebView: UIViewRepresentable {
    let url: URL

    func makeUIView(context: Context) -> WKWebView {
        let webView = WKWebView()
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
        if context.coordinator.currentURL != url {
            context.coordinator.currentURL = url
            webView.load(URLRequest(url: url))
        }
    }

    func makeCoordinator() -> Coordinator { Coordinator(url: url) }

    final class Coordinator: NSObject, WKNavigationDelegate {
        var currentURL: URL
        weak var webView: WKWebView?

        init(url: URL) { currentURL = url }

        @objc func refresh(_ sender: UIRefreshControl) {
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

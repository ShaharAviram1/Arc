import ArcAPI
import ArcAuth
import ArcHome
import ArcShared
import SwiftUI

/// The app's tabs, in the plan's order (architecture §3 "iOS client (M23)",
/// Navigation; spec FR-N2).
enum AppTab: Hashable, CaseIterable {
    case home, schedule, myList, downloads, search

    var title: String {
        switch self {
        case .home: "Home"
        case .schedule: "Schedule"
        case .myList: "My list"
        case .downloads: "Downloads"
        case .search: "Search"
        }
    }

    var systemImage: String {
        switch self {
        case .home: "house"
        case .schedule: "calendar"
        case .myList: "list.bullet.rectangle"
        case .downloads: "arrow.down.circle"
        case .search: "magnifyingglass"
        }
    }

    /// The placeholder line until the tab's page is built (T5b, T11, T12).
    var emptyLine: String {
        switch self {
        case .home: "Your next episodes, what is ready and what airs this week will show here."
        case .schedule: "This week's episodes of the shows you follow will show here."
        case .myList: "The shows on your list will show here."
        case .downloads: "Episodes kept on this device will show here."
        case .search: "Find a show by its name."
        }
    }
}

/// The signed-in shell: a tab bar on the iPhone, a sidebar on the iPad
/// (`.sidebarAdaptable`), and the account button on every tab.
struct ShellView: View {
    let session: Session
    let account: Account
    let address: ServerAddress
    let services: AppServices

    @State private var selection: AppTab = .home
    @State private var showsAccount = false
    @State private var home: HomeModel
    @State private var homePath: [AppRoute] = []

    init(session: Session, account: Account, address: ServerAddress, services: AppServices) {
        self.session = session
        self.account = account
        self.address = address
        self.services = services
        _home = State(initialValue: services.makeHomeModel(userID: account.userID))
        #if DEBUG
        _homePath = State(initialValue: [
            PreviewLaunch.showRoute ?? DevLaunch.showRoute, PreviewLaunch.playerRoute ?? DevLaunch.playerRoute,
        ].compactMap { $0 })
        #endif
    }

    var body: some View {
        TabView(selection: $selection) {
            Tab(AppTab.home.title, systemImage: AppTab.home.systemImage, value: AppTab.home) {
                NavigationStack(path: $homePath) {
                    HomeView(model: home, address: address) { selection = $0 }
                        .appRoutes()
                        .toolbar {
                            ToolbarItem(placement: .topBarTrailing) {
                                AccountButton { showsAccount = true }
                            }
                        }
                }
            }
            ForEach([AppTab.schedule, .myList, .downloads], id: \.self) { tab in
                Tab(tab.title, systemImage: tab.systemImage, value: tab) {
                    TabPage(tab: tab, showsAccount: $showsAccount)
                }
            }
            Tab(value: AppTab.search, role: .search) {
                TabPage(tab: .search, showsAccount: $showsAccount)
            }
        }
        .tabViewStyle(.sidebarAdaptable)
        .environment(\.services, services)
        .environment(\.accountID, account.userID)
        .sheet(isPresented: $showsAccount) {
            AccountSheet(session: session, account: account, address: address)
        }
        #if DEBUG
        .onAppear {
            if PreviewLaunch.opensAccountSheet { showsAccount = true }
        }
        #endif
    }
}

/// One tab's page: a navigation stack with the tab's title, the account
/// button, and (for now) an empty state.
private struct TabPage: View {
    let tab: AppTab
    @Binding var showsAccount: Bool

    var body: some View {
        NavigationStack {
            ScrollView {
                EmptyStateView(systemImage: tab.systemImage, title: "Nothing here yet", message: tab.emptyLine)
                    .frame(maxWidth: .infinity)
                    .padding(.top, ArcSpacing.xxl)
            }
            .background(ArcColor.ground.ignoresSafeArea())
            .navigationTitle(tab.title)
            .appRoutes()
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    AccountButton { showsAccount = true }
                }
            }
        }
    }
}

/// The round account button: icon only, so it carries its own label.
struct AccountButton: View {
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Image(systemName: "person.crop.circle")
                .font(.title3)
                .frame(minWidth: ArcMetrics.minTouch, minHeight: ArcMetrics.minTouch)
                .contentShape(Rectangle())
        }
        .accessibilityLabel("Account")
        .accessibilityIdentifier("account")
    }
}

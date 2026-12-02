import ComposableArchitecture
import SwiftUI

// MARK: - SettingsPane

/// The panes of the Settings window, in tab order.
public enum SettingsPane: String, Equatable, Sendable, CaseIterable {
    case accounts
    case connectors
}

// MARK: - SettingsView

/// The Settings scene's content. It runs on the app's single store, so it shares
/// the main window's daemon connection.
public struct SettingsView: View {
    @Bindable var store: StoreOf<AppFeature>

    public init(store: StoreOf<AppFeature>) {
        self.store = store
    }

    public var body: some View {
        TabView(selection: $store.settingsPane.sending(\.settingsPaneSelected)) {
            Tab("Accounts", systemImage: "person.crop.circle", value: SettingsPane.accounts) {
                AccountsFeatureView(store: store.scope(state: \.accounts, action: \.accounts))
            }
            Tab("Connectors", systemImage: "link", value: SettingsPane.connectors) {
                ConnectorsFeatureView(store: store.scope(state: \.connectors, action: \.connectors))
            }
        }
        // A sign-in started from Accounts presents here only; everything else presents in the main window.
        .sheet(item: store.loginHost == .settings ? $store.scope(state: \.login, action: \.login) : .constant(nil)) { loginStore in
            LoginFeatureView(store: loginStore)
        }
        .onDisappear { store.send(.settingsClosed) }
        .scenePadding()
        .frame(minWidth: 480, minHeight: 320)
    }
}

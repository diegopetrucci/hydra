import ComposableArchitecture
import DaemonClient
import Foundation
import SwiftUI

// MARK: - AuthProvider

/// The model providers a person can sign in to. The raw value is the daemon's
/// `providerId`.
public enum AuthProvider: String, CaseIterable, Identifiable, Equatable, Sendable {
    case anthropic
    case openai

    public var id: String { rawValue }

    /// The name shown in Settings.
    public var displayName: String {
        switch self {
        case .anthropic: "Claude"
        case .openai: "ChatGPT"
        }
    }

    /// The label of this provider's button in the sign-in sheet.
    public var signInTitle: String {
        switch self {
        case .anthropic: "Sign in with Claude"
        case .openai: "Continue with ChatGPT"
        }
    }
}

// MARK: - AccountsFeature

/// The Accounts pane: one row per provider with Sign In / Sign Out, and the radio group
/// that picks the provider the bots run on. Signing in runs through the app's login
/// sheet, so this feature only asks for it.
@Reducer
public struct AccountsFeature {

    // MARK: - State

    @ObservableState
    public struct State: Equatable {
        /// Each provider's last reported credential. A provider the daemon has not
        /// reported is treated as signed out.
        public var statuses: [AuthProvider: ProviderStatus] = [:]
        /// The provider the bots run on, or `nil` when nobody is signed in.
        public var activeProvider: AuthProvider?
        /// Providers with a sign-out request in flight.
        public var signingOut: Set<AuthProvider> = []
        /// Set when a sign-out or a pick fails.
        public var errorMessage: String?

        public init(
            statuses: [AuthProvider: ProviderStatus] = [:],
            activeProvider: AuthProvider? = nil
        ) {
            self.statuses = statuses
            self.activeProvider = activeProvider
        }

        public func isSignedIn(_ provider: AuthProvider) -> Bool {
            statuses[provider]?.type != nil
        }

        /// True when the credential comes from an environment variable: nothing is stored,
        /// so signing out cannot remove it.
        public func isFromEnvironment(_ provider: AuthProvider) -> Bool {
            isSignedIn(provider) && statuses[provider]?.source == "env"
        }

        /// Replaces what is known with the daemon's report (`auth.status` / `auth.changed`).
        public mutating func apply(_ status: AuthStatusResult) {
            statuses = [:]
            for entry in status.providers {
                if let provider = AuthProvider(rawValue: entry.providerID) {
                    statuses[provider] = entry
                }
            }
            activeProvider = status.activeProvider.flatMap(AuthProvider.init(rawValue:))
        }
    }

    // MARK: - Action

    public enum Action: Equatable {
        // User intent
        case signInButtonTapped(AuthProvider)
        case signOutButtonTapped(AuthProvider)
        /// The radio group's selection changed. `nil` (nothing chosen) is ignored.
        case activeProviderPicked(AuthProvider?)

        // Effects
        case _signOutFinished(AuthProvider)
        case _signOutFailed(AuthProvider, message: String)
        case _activeProviderFailed(message: String)

        case delegate(Delegate)

        @CasePathable
        public enum Delegate: Equatable {
            /// Ask the app to run its sign-in flow for this provider.
            case signInRequested(AuthProvider)
            /// Ask the app to re-read `auth.status` (an older daemon sends no `auth.changed`).
            case statusRefreshRequested
        }
    }

    // MARK: - Dependencies

    @Dependency(\.daemonClient) var daemonClient

    public init() {}

    // MARK: - Body

    public var body: some Reducer<State, Action> {
        Reduce { state, action in
            switch action {

            case .signInButtonTapped(let provider):
                state.errorMessage = nil
                return .send(.delegate(.signInRequested(provider)))

            case .signOutButtonTapped(let provider):
                // A credential from the environment cannot be removed; the view disables
                // the button, and this guards any other path.
                guard state.isSignedIn(provider), !state.isFromEnvironment(provider),
                      !state.signingOut.contains(provider) else { return .none }
                state.errorMessage = nil
                state.signingOut.insert(provider)
                let client = daemonClient
                return .run { send in
                    do {
                        _ = try await client.authLogout(provider.rawValue)
                        await send(._signOutFinished(provider))
                    } catch {
                        await send(._signOutFailed(provider, message: error.localizedDescription))
                    }
                }

            case ._signOutFinished(let provider):
                // `auth.changed` owns the account state; a reply clears the pending UI and
                // asks for an epoch-guarded re-read, for a daemon that sends no `auth.changed`.
                state.signingOut.remove(provider)
                return .send(.delegate(.statusRefreshRequested))

            case ._signOutFailed(let provider, let message):
                state.signingOut.remove(provider)
                state.errorMessage = message
                return .none

            case .activeProviderPicked(let provider):
                guard let provider, provider != state.activeProvider,
                      state.isSignedIn(provider) else { return .none }
                state.errorMessage = nil
                let client = daemonClient
                return .run { send in
                    do {
                        _ = try await client.authSetActiveProvider(provider.rawValue)
                    } catch {
                        await send(._activeProviderFailed(message: error.localizedDescription))
                    }
                }

            case ._activeProviderFailed(let message):
                state.errorMessage = message
                return .none

            case .delegate:
                return .none
            }
        }
    }
}

// MARK: - AccountsFeatureView

public struct AccountsFeatureView: View {
    @Bindable var store: StoreOf<AccountsFeature>

    public init(store: StoreOf<AccountsFeature>) {
        self.store = store
    }

    public var body: some View {
        Form {
            Section("Accounts") {
                ForEach(AuthProvider.allCases) { provider in
                    accountRow(provider)
                }
            }

            Section {
                Picker("Use for bots", selection: $store.activeProvider.sending(\.activeProviderPicked)) {
                    ForEach(AuthProvider.allCases) { provider in
                        Text(provider.displayName)
                            .tag(Optional(provider))
                            .disabled(!store.state.isSignedIn(provider))
                    }
                }
                .pickerStyle(.radioGroup)
            } header: {
                Text("Active provider")
            } footer: {
                VStack(alignment: .leading, spacing: 2) {
                    ForEach(AuthProvider.allCases.filter { !store.state.isSignedIn($0) }) { provider in
                        Text("Sign in to \(provider.displayName) to use it.")
                    }
                }
            }

            if let error = store.errorMessage {
                Section {
                    Text(error)
                        .foregroundStyle(.red)
                        .font(.subheadline)
                }
            }
        }
        .formStyle(.grouped)
    }

    private func accountRow(_ provider: AuthProvider) -> some View {
        LabeledContent {
            if store.state.isSignedIn(provider) {
                Button("Sign Out") { store.send(.signOutButtonTapped(provider)) }
                    .disabled(store.state.isFromEnvironment(provider) || store.signingOut.contains(provider))
            } else {
                Button(provider.signInTitle) { store.send(.signInButtonTapped(provider)) }
            }
        } label: {
            VStack(alignment: .leading, spacing: 2) {
                Text(provider.displayName)
                Text(statusText(provider))
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        }
    }

    private func statusText(_ provider: AuthProvider) -> String {
        guard store.state.isSignedIn(provider) else { return "Not signed in" }
        return store.state.isFromEnvironment(provider)
            ? "Signed in with a key from the environment"
            : "Signed in"
    }
}

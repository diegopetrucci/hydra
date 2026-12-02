import AppFeature
import ComposableArchitecture
import DaemonClient
import Foundation
import Testing

// MARK: - AccountsFeatureTests

@Suite("AccountsFeature")
@MainActor
struct AccountsFeatureTests {

    private static func status(
        claude: String? = "oauth",
        claudeSource: String? = "stored",
        chatGPT: String? = "oauth",
        active: String?
    ) -> AuthStatusResult {
        AuthStatusResult(
            providers: [
                ProviderStatus(providerID: "anthropic", type: claude, source: claude == nil ? nil : claudeSource),
                ProviderStatus(providerID: "openai", type: chatGPT, source: chatGPT == nil ? nil : "stored"),
            ],
            activeProvider: active
        )
    }

    private static func state(_ status: AuthStatusResult) -> AccountsFeature.State {
        var state = AccountsFeature.State()
        state.apply(status)
        return state
    }

    @Test("a status report sets each provider's sign-in and the active provider")
    func statusIsApplied() {
        let state = Self.state(Self.status(chatGPT: nil, active: "anthropic"))
        #expect(state.isSignedIn(.anthropic))
        #expect(!state.isSignedIn(.openai))
        #expect(state.activeProvider == .anthropic)

        let signedOut = Self.state(Self.status(claude: nil, chatGPT: nil, active: nil))
        #expect(!signedOut.isSignedIn(.anthropic))
        #expect(signedOut.activeProvider == nil)
    }

    @Test("a credential from the environment is signed in but cannot be signed out")
    func environmentCredential() async {
        let state = Self.state(Self.status(claudeSource: "env", chatGPT: nil, active: "anthropic"))
        #expect(state.isSignedIn(.anthropic))
        #expect(state.isFromEnvironment(.anthropic))

        let store = TestStore(initialState: state) { AccountsFeature() }
        // Nothing is sent: no daemon call is stubbed, so one would fail the test.
        await store.send(.signOutButtonTapped(.anthropic))
    }

    @Test("picking a signed-in provider sends the set-active request")
    func pickSendsSetActive() async {
        let requested = LockIsolated<[String]>([])
        let store = TestStore(initialState: Self.state(Self.status(active: "anthropic"))) {
            AccountsFeature()
        } withDependencies: {
            $0.daemonClient.authSetActiveProvider = { providerID in
                requested.withValue { $0.append(providerID) }
                return SetActiveProviderResult(activeProvider: providerID, moved: 3)
            }
        }

        await store.send(.activeProviderPicked(.openai))
        await store.finish()
        #expect(requested.value == ["openai"])
        // The pick does not write the active provider: `auth.changed` owns it.
        #expect(store.state.activeProvider == .anthropic)
    }

    @Test("a signed-out provider cannot be picked, and re-picking the active one does nothing")
    func pickIgnoredWhenNotAllowed() async {
        let store = TestStore(initialState: Self.state(Self.status(chatGPT: nil, active: "anthropic"))) {
            AccountsFeature()
        }
        await store.send(.activeProviderPicked(.openai))
        await store.send(.activeProviderPicked(.anthropic))
        await store.send(.activeProviderPicked(nil))
    }

    @Test("a failed pick shows the error and keeps the active provider")
    func pickFailure() async {
        let store = TestStore(initialState: Self.state(Self.status(active: "anthropic"))) {
            AccountsFeature()
        } withDependencies: {
            $0.daemonClient.authSetActiveProvider = { _ in
                throw DaemonError(code: "not_signed_in", message: "Not signed in to ChatGPT.")
            }
        }

        await store.send(.activeProviderPicked(.openai))
        await store.receive(\._activeProviderFailed) { $0.errorMessage = "Not signed in to ChatGPT." }
        #expect(store.state.activeProvider == .anthropic)
    }

    @Test("signing out of each provider sends that provider's id")
    func signOutPerProvider() async {
        for provider in AuthProvider.allCases {
            let requested = LockIsolated<[String]>([])
            let store = TestStore(initialState: Self.state(Self.status(active: "anthropic"))) {
                AccountsFeature()
            } withDependencies: {
                $0.daemonClient.authLogout = { providerID in
                    requested.withValue { $0.append(providerID) }
                    // A reply that names a provider must not write it into state.
                    return AuthLogoutResult(loggedOut: true, activeProvider: "openai")
                }
            }

            await store.send(.signOutButtonTapped(provider)) { $0.signingOut = [provider] }
            await store.receive(\._signOutFinished) { $0.signingOut = [] }
            await store.receive(\.delegate.statusRefreshRequested)
            #expect(store.state.activeProvider == .anthropic)
            #expect(requested.value == [provider.rawValue])
        }
    }

    @Test("a failed sign-out shows the error")
    func signOutFailure() async {
        let store = TestStore(initialState: Self.state(Self.status(active: "anthropic"))) {
            AccountsFeature()
        } withDependencies: {
            $0.daemonClient.authLogout = { _ in throw DaemonError(code: "internal_error", message: "Couldn't sign out.") }
        }

        await store.send(.signOutButtonTapped(.openai)) { $0.signingOut = [.openai] }
        await store.receive(\._signOutFailed) {
            $0.signingOut = []
            $0.errorMessage = "Couldn't sign out."
        }
    }

    @Test("Sign In asks the app to sign in to that provider")
    func signInDelegates() async {
        let store = TestStore(initialState: Self.state(Self.status(chatGPT: nil, active: "anthropic"))) {
            AccountsFeature()
        }
        await store.send(.signInButtonTapped(.openai))
        await store.receive(\.delegate.signInRequested, .openai)
    }
}

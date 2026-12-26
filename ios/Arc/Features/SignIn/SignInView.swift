import ArcAPI
import ArcAuth
import SwiftUI

/// Sign in (spec FR-N1): email and password, once per device. Laid out like
/// the web's Login page (the logo over a raised card on the ground). There is
/// no sign-up and no password reset here: both are on the website (FR-N2).
struct SignInView: View {
    let session: Session
    let address: ServerAddress
    let notice: SessionNotice?

    @State private var email = ""
    @State private var password = ""
    @FocusState private var focus: Field?

    private enum Field: Hashable { case email, password }

    private var canSubmit: Bool {
        !email.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !password.isEmpty && !session.isSigningIn
    }

    var body: some View {
        ScrollView {
            VStack(spacing: ArcSpacing.xl) {
                Image(.arcLogo)
                    .resizable()
                    .scaledToFit()
                    .frame(height: 48)
                    .accessibilityLabel("Arc")
                    .accessibilityAddTraits(.isHeader)

                card

                Text(address.origin)
                    .font(ArcFont.ui(.footnote).monospaced())
                    .foregroundStyle(ArcColor.muted)
                    .accessibilityLabel("Server: \(address.host)")
                    .accessibilityIdentifier("serverAddress")
            }
            .frame(maxWidth: ArcMetrics.formWidth)
            .padding(.horizontal, ArcSpacing.l)
            .padding(.vertical, ArcSpacing.xxl)
            .frame(maxWidth: .infinity)
        }
        .scrollBounceBehavior(.basedOnSize)
        .scrollDismissesKeyboard(.interactively)
        .background(alignment: .top) { glow }
        .background(ArcColor.ground.ignoresSafeArea())
        .onChange(of: session.signInError) { _, error in
            guard let error else { return }
            // Back to the field to retype, as the web does; and say it.
            focus = .password
            AccessibilityNotification.Announcement(error).post()
        }
    }

    private var card: some View {
        VStack(alignment: .leading, spacing: ArcSpacing.m) {
            VStack(alignment: .leading, spacing: ArcSpacing.xs) {
                Text("Sign in")
                    .font(ArcFont.display(.title))
                    .foregroundStyle(ArcColor.text)
                    .accessibilityAddTraits(.isHeader)
                Text("Arc is invite-only — there is no sign-up. Ask an admin for an invite link.")
                    .font(ArcFont.ui(.subheadline))
                    .foregroundStyle(ArcColor.soft)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if let notice {
                NoticeBanner(message: notice.message)
                    .accessibilityIdentifier("sessionNotice")
            }

            ArcLabeledField(label: "Email") {
                TextField("", text: $email, prompt: Text("you@example.com").foregroundStyle(ArcColor.muted))
                    .textContentType(.username)
                    .keyboardType(.emailAddress)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .submitLabel(.next)
                    .focused($focus, equals: .email)
                    .onSubmit { focus = .password }
                    .arcField(isFocused: focus == .email, isInvalid: session.signInError != nil)
                    .accessibilityIdentifier("email")
            }
            .padding(.top, ArcSpacing.xs)

            ArcLabeledField(label: "Password") {
                SecureField("", text: $password)
                    .textContentType(.password)
                    .submitLabel(.go)
                    .focused($focus, equals: .password)
                    .onSubmit(submit)
                    .arcField(isFocused: focus == .password, isInvalid: session.signInError != nil)
                    .accessibilityIdentifier("password")
            }

            Text("Forgot your password? Reset it on the Arc website.")
                .font(ArcFont.ui(.footnote))
                .foregroundStyle(ArcColor.muted)
                .fixedSize(horizontal: false, vertical: true)

            if let error = session.signInError {
                ErrorBanner(message: error)
                    .accessibilityIdentifier("signInError")
            }

            Button(action: submit) {
                HStack(spacing: ArcSpacing.xs) {
                    if session.isSigningIn {
                        ProgressView().tint(ArcColor.onAccent)
                    }
                    Text(session.isSigningIn ? "Signing in…" : "Sign in")
                }
            }
            .buttonStyle(.arcPrimary)
            .disabled(!canSubmit)
            .padding(.top, ArcSpacing.xs)
            .accessibilityIdentifier("signIn")
        }
        .arcCard(radius: ArcRadius.sheet, padding: ArcSpacing.xl)
        .onChange(of: email) { session.clearSignInError() }
        .onChange(of: password) { session.clearSignInError() }
    }

    /// The faint teal glow behind the card, as on the web's auth pages.
    private var glow: some View {
        RadialGradient(
            colors: [ArcColor.accent.opacity(0.13), ArcColor.accent.opacity(0)],
            center: .center, startRadius: 0, endRadius: 310
        )
        .frame(width: 620, height: 620)
        .offset(y: -180)
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }

    private func submit() {
        guard canSubmit else { return }
        Task { await session.signIn(email: email, password: password) }
    }
}

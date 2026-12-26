import ArcAPI
import ArcAuth
import SwiftUI

/// The account sheet, first cut (T5a): who is signed in, this device, the
/// app's version, and Sign out. Signed-in devices, notifications and the
/// Safari links arrive with T13.
struct AccountSheet: View {
    let session: Session
    let account: Account
    let address: ServerAddress

    @Environment(\.dismiss) private var dismiss
    @State private var confirmsSignOut = false

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: ArcSpacing.l) {
                    section("Signed in as") {
                        if let profile = account.profile {
                            row(profile.email, detail: roleName(profile.role))
                        } else {
                            row(
                                "Details unavailable",
                                detail: "They show when Arc can reach the server."
                            )
                        }
                    }

                    section("This device") {
                        row(session.deviceLabel ?? "Unnamed device", detail: "Shown in your list of signed-in devices on the website.")
                    }

                    section("App") {
                        row("Version \(AppConfig.version)", detail: address.host)
                    }

                    Button("Sign out", role: .destructive) { confirmsSignOut = true }
                        .buttonStyle(ArcSecondaryButtonStyle(fullWidth: true, role: .destructive))
                        .padding(.top, ArcSpacing.xs)
                        .accessibilityIdentifier("signOut")
                        .confirmationDialog(
                            "Sign out of Arc on this device?",
                            isPresented: $confirmsSignOut,
                            titleVisibility: .visible
                        ) {
                            Button("Sign out", role: .destructive) {
                                dismiss()
                                Task { await session.signOut() }
                            }
                            Button("Cancel", role: .cancel) {}
                        } message: {
                            Text("You will need your email and password to sign in again.")
                        }
                }
                .frame(maxWidth: ArcMetrics.formWidth)
                .padding(ArcSpacing.l)
                .frame(maxWidth: .infinity)
            }
            .background(ArcColor.ground.ignoresSafeArea())
            .navigationTitle("Account")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                        .frame(minHeight: ArcMetrics.minTouch)
                }
            }
        }
        .presentationDetents([.large])
    }

    private func section<Content: View>(_ title: String, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: ArcSpacing.xs) {
            Text(title)
                .font(ArcFont.ui(.footnote, weight: .semibold))
                .foregroundStyle(ArcColor.muted)
                .textCase(.uppercase)
                .accessibilityAddTraits(.isHeader)
            content()
                .frame(maxWidth: .infinity, alignment: .leading)
                .arcCard(radius: ArcRadius.row)
        }
    }

    private func row(_ title: String, detail: String?) -> some View {
        VStack(alignment: .leading, spacing: ArcSpacing.xxs) {
            Text(title)
                .font(ArcFont.ui(.body, weight: .medium))
                .foregroundStyle(ArcColor.text)
                .textSelection(.enabled)
            if let detail {
                Text(detail)
                    .font(ArcFont.ui(.subheadline))
                    .foregroundStyle(ArcColor.muted)
            }
        }
        .accessibilityElement(children: .combine)
    }

    private func roleName(_ role: Account.Role) -> String {
        switch role {
        case .admin: "Admin"
        case .user: "User"
        }
    }
}

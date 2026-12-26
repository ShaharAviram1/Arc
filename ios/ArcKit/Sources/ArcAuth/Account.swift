import ArcAPI
import Foundation

/// Who the app is signed in as.
///
/// `profile` is what `GET /api/auth/me` (or the sign-in answer) said. It is
/// `nil` when the app launched with a stored credential but could not reach
/// the server to confirm it: the app stays signed in (the downloads must keep
/// playing offline) and fills the profile in once the server answers.
public struct Account: Sendable, Equatable {
    public enum Role: String, Sendable, Equatable {
        case admin, user
    }

    public struct Profile: Sendable, Equatable {
        public let email: String
        public let role: Role

        public init(email: String, role: Role) {
            self.email = email
            self.role = role
        }
    }

    public let userID: Int
    public var profile: Profile?

    public init(userID: Int, profile: Profile?) {
        self.userID = userID
        self.profile = profile
    }

    init(_ user: Components.Schemas.UserOut) {
        let role: Role = switch user.role {
        case .admin: .admin
        case .user: .user
        }
        self.init(userID: user.id, profile: Profile(email: user.email, role: role))
    }
}

/// A one-line note shown on Sign in about how the last session ended.
public enum SessionNotice: Sendable, Equatable {
    /// The server refused the device's token (revoked elsewhere, expired, the
    /// password changed, the account deactivated).
    case sessionEnded
    /// Sign-out happened, but the Keychain refused to delete the token, so
    /// the next launch may find it again.
    case signOutNotForgotten

    public var message: String {
        switch self {
        case .sessionEnded:
            "You were signed out. Sign in again to continue."
        case .signOutNotForgotten:
            "You are signed out, but this device could not forget the sign-in. If Arc opens signed in next time, sign out again."
        }
    }
}

/// What the Sign in screen says when sign-in fails. The words follow the web
/// client's `authErrorMessage` (`client/src/lib/auth.ts`) where it has one;
/// none of them repeats what was typed.
public enum SignInMessage {
    public static func text(for error: SignInError) -> String? {
        switch error {
        case .invalidCredentials:
            return "Wrong email or password."
        case .rateLimited(let retryAfter):
            guard let retryAfter else { return "Too many attempts, try again in a little while." }
            return "Too many attempts, try again in \(waitPhrase(retryAfter))."
        case .rejected:
            return "Check the details you entered and try again."
        case .network:
            return "Could not reach the server. Check your connection and try again."
        case .server, .unexpectedResponse:
            return "Something went wrong. Please try again."
        case .storage:
            return "This device could not save the sign-in. Please try again."
        case .cancelled:
            return nil
        }
    }

    /// `waitPhrase` from `client/src/lib/auth.ts`: seconds under 90, else
    /// whole minutes, rounded up.
    public static func waitPhrase(_ seconds: TimeInterval) -> String {
        let whole = max(1, Int(seconds.rounded(.up)))
        if whole < 90 { return whole == 1 ? "1 second" : "\(whole) seconds" }
        let minutes = Int((Double(whole) / 60).rounded(.up))
        return "\(minutes) minutes"
    }
}

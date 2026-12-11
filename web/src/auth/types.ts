import type { ComponentType, ReactNode } from "react";
import type { AuthState } from "@readysetcloud/ui/auth";

/** Which signed-out screen to show. */
export type AuthScreen = "login" | "signup" | "forgot-password";

/**
 * Sign-in, as the app uses it: the shared Ready, Set, Cloud auth (@readysetcloud/ui/auth), or the
 * mock's stand-in with the same shape.
 */
export interface Auth {
  /** Mounted once around the app. */
  Provider: ComponentType<{ children: ReactNode }>;
  useAuth(): AuthState;
  /** What a signed-out visitor sees. `onDone` runs once they are signed in. */
  SignIn: ComponentType<{ screen: AuthScreen; onDone(): void }>;
}

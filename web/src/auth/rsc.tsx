// Sign-in is the shared Ready, Set, Cloud one: one Cognito user pool, the package's forms, and the
// `rsc:auth` session in localStorage, so a session from another RSC app on this origin carries over.
import { useState } from "react";
import { AuthProvider, ForgotPasswordForm, LoginForm, SignUpForm, configureAuth, useAuth } from "@readysetcloud/ui/auth";
import type { Auth, AuthScreen } from "./types";

export function createRscAuth(config: { region: string; clientId: string }): Auth {
  configureAuth(config);
  return { Provider: AuthProvider, useAuth, SignIn };
}

/** Hands the email (and password) from one flow to the next, so the user doesn't retype them. */
interface Handoff { email: string; password?: string; reset?: boolean }

function SignIn({ screen, onDone }: { screen: AuthScreen; onDone(): void }) {
  const [handoff, setHandoff] = useState<Handoff>();
  const signInLink = <a className="auth-link" href="#/login">Back to sign in</a>;

  if (screen === "signup") {
    const confirming = handoff && !handoff.reset ? handoff : undefined;
    return (
      <SignUpForm key={confirming?.email} onSuccess={onDone}
        initialConfirmEmail={confirming?.email} initialConfirmPassword={confirming?.password}
        signInPrompt={<>Already have an account? <a className="auth-link" href="#/login">Sign in</a></>} />
    );
  }
  if (screen === "forgot-password") {
    const resetting = handoff?.reset ? handoff : undefined;
    return (
      <ForgotPasswordForm key={resetting?.email} onSuccess={onDone} autoSignIn signInLink={signInLink}
        initialEmail={resetting?.email} startAtReset={!!resetting} />
    );
  }
  return (
    <LoginForm onSuccess={onDone}
      onNeedsConfirmation={(email, password) => { setHandoff({ email, password }); location.hash = "#/signup"; }}
      onPasswordResetRequired={(email) => { setHandoff({ email, reset: true }); location.hash = "#/forgot-password"; }}
      forgotPasswordLink={<a className="auth-link" href="#/forgot-password">Forgot password?</a>}
      signUpPrompt={<>New here? <a className="auth-link" href="#/signup">Create an account</a></>} />
  );
}

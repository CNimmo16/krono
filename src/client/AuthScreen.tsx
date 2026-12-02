import { useState } from "react";
import { authClient } from "./auth";

type Mode = "sign-in" | "sign-up";

export function AuthScreen() {
  const [mode, setMode] = useState<Mode>("sign-in");
  const [email, setEmail] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const run = async (action: () => Promise<{ error: { message?: string } | null }>) => {
    setBusy(true);
    setError(null);
    try {
      const { error } = await action();
      if (error) setError(error.message ?? "Something went wrong");
    } catch (e) {
      // WebAuthn cancellations surface as DOMExceptions.
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const signIn = () => run(() => authClient.signIn.passkey());

  const signUp = (e: React.FormEvent) => {
    e.preventDefault();
    run(async () => {
      const res = await authClient.passkey.addPasskey({
        context: email,
        name: "Krono",
        createSession: true,
      });
      // The session cookie is set by the response; refresh the session atom.
      if (!res.error) await authClient.getSession({ query: { disableCookieCache: true } });
      return res;
    });
  };

  return (
    <div className="auth">
      <div className="auth-card">
        <h1>
          <img src="/logo.svg" alt="Krono" />
        </h1>
        <p className="muted">Simple time tracking. No passwords — just a passkey.</p>

        <div className="tabs" role="tablist">
          {(["sign-in", "sign-up"] as const).map((m) => (
            <button
              key={m}
              role="tab"
              aria-selected={mode === m}
              className={mode === m ? "active" : ""}
              onClick={() => {
                setMode(m);
                setError(null);
              }}
            >
              {m === "sign-in" ? "Sign in" : "Create account"}
            </button>
          ))}
        </div>

        {mode === "sign-in" ? (
          <button className="btn start wide" disabled={busy} onClick={signIn}>
            {busy ? "Waiting for passkey…" : "Sign in with passkey"}
          </button>
        ) : (
          <form onSubmit={signUp}>
            <label className="field">
              Email
              <input
                type="email"
                required
                autoComplete="username webauthn"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="you@example.com"
              />
            </label>
            <button className="btn start wide" disabled={busy}>
              {busy ? "Waiting for passkey…" : "Create passkey"}
            </button>
          </form>
        )}

        {error && <p className="error">{error}</p>}
      </div>
    </div>
  );
}

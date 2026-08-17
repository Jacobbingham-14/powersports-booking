'use client';

// ============================================================
// Staff sign-in.
//
// Two ways in, because a counter and a back office want different
// things:
//
//   password  — what a counter hand uses at the start of a shift.
//               Fast, works when the yard's wifi is the only network
//               and nobody can reach their inbox on a shared tablet.
//   emailed code — no password to share or write on a sticky note.
//
// Whether the email that signs in is a member of THIS tenant is
// decided by the database, not here. A stranger who authenticates
// successfully simply has no staff membership and sees nothing —
// requireStaff() sends them straight back to this page.
// ============================================================

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { createBrowserClient } from '@supabase/ssr';

type Mode = 'password' | 'code';

export default function LoginPage() {
  const router = useRouter();
  const [mode, setMode] = useState<Mode>('password');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [codeSent, setCodeSent] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const supabase = createBrowserClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
  );

  function done() {
    router.push('/');
    router.refresh();
  }

  async function signInWithPassword() {
    setBusy(true);
    setError('');
    const { error } = await supabase.auth.signInWithPassword({
      email: email.trim(),
      password,
    });
    setBusy(false);
    if (error) {
      setError(error.message);
      return;
    }
    done();
  }

  async function sendCode() {
    setBusy(true);
    setError('');
    const { error } = await supabase.auth.signInWithOtp({
      email: email.trim(),
      // Staff accounts are created by an owner, never by signing in.
      options: { shouldCreateUser: false },
    });
    setBusy(false);
    if (error) {
      setError(error.message);
      return;
    }
    setCodeSent(true);
  }

  async function verifyCode() {
    setBusy(true);
    setError('');
    const { error } = await supabase.auth.verifyOtp({
      email: email.trim(),
      token: code.trim(),
      type: 'email',
    });
    setBusy(false);
    if (error) {
      setError(error.message);
      return;
    }
    done();
  }

  const canSubmit = mode === 'password'
    ? Boolean(email && password)
    : codeSent
      ? code.trim().length >= 6
      : Boolean(email);

  function submit() {
    if (mode === 'password') return signInWithPassword();
    return codeSent ? verifyCode() : sendCode();
  }

  return (
    <main className="wrap" style={{ maxWidth: 380, paddingTop: 60 }}>
      <h1 className="d1">Counter</h1>
      <p className="small mt-s">Sign in with your work email.</p>

      <div className="card card--pad mt-l">
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (canSubmit && !busy) submit();
          }}
        >
          <label className="field">
            <span>Email</span>
            <input
              className="input"
              type="email"
              autoComplete="username"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              disabled={codeSent}
            />
          </label>

          {mode === 'password' && (
            <label className="field">
              <span>Password</span>
              <input
                className="input"
                type="password"
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </label>
          )}

          {mode === 'code' && codeSent && (
            <label className="field">
              <span>Six-digit code</span>
              <input
                className="input"
                inputMode="numeric"
                maxLength={6}
                value={code}
                onChange={(e) => setCode(e.target.value)}
                autoFocus
              />
            </label>
          )}

          <button className="btn btn--amber btn--block" type="submit" disabled={busy || !canSubmit}>
            {busy
              ? 'Working…'
              : mode === 'password'
                ? 'Sign in'
                : codeSent ? 'Sign in' : 'Email me a code'}
          </button>
        </form>

        <button
          className="btn btn--ghost btn--block mt-s"
          onClick={() => {
            setMode(mode === 'password' ? 'code' : 'password');
            setCodeSent(false);
            setCode('');
            setPassword('');
            setError('');
          }}
        >
          {mode === 'password' ? 'Email me a code instead' : 'Use a password instead'}
        </button>

        {error && <p className="result result--bad">{error}</p>}
      </div>

      <p className="small mt-m">
        No account? An owner or manager adds staff — accounts are not self-serve.
      </p>
    </main>
  );
}

'use client';

// ============================================================
// Staff sign-in: email plus a six-digit code, no password.
//
// The code goes to the staff member's own inbox, so access follows
// the mailbox rather than a shared counter password on a sticky
// note. Whether that email is a member of THIS tenant is decided by
// the database, not here — a stranger who signs in successfully
// simply has no staff membership and sees nothing.
// ============================================================

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { createBrowserClient } from '@supabase/ssr';

export default function LoginPage() {
  const router = useRouter();
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [stage, setStage] = useState<'email' | 'code'>('email');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const supabase = createBrowserClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
  );

  async function sendCode() {
    setBusy(true);
    setError('');
    const { error } = await supabase.auth.signInWithOtp({
      email: email.trim(),
      // Staff accounts are created by an owner, not by signing in.
      options: { shouldCreateUser: false },
    });
    setBusy(false);
    if (error) {
      setError(error.message);
      return;
    }
    setStage('code');
  }

  async function verify() {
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
    router.push('/');
    router.refresh();
  }

  return (
    <main className="wrap" style={{ maxWidth: 380, paddingTop: 60 }}>
      <h1 className="d1">Counter</h1>
      <p className="small mt-s">Sign in with your work email. We send a code.</p>

      <div className="card card--pad mt-l">
        <label className="field">
          <span>Email</span>
          <input
            className="input"
            type="email"
            autoComplete="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            disabled={stage === 'code'}
          />
        </label>

        {stage === 'code' && (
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

        <button
          className="btn btn--amber btn--block"
          disabled={busy || (stage === 'email' ? !email : code.length < 6)}
          onClick={stage === 'email' ? sendCode : verify}
        >
          {busy ? 'Working…' : stage === 'email' ? 'Send the code' : 'Sign in'}
        </button>

        {stage === 'code' && (
          <button
            className="btn btn--ghost btn--block mt-s"
            onClick={() => { setStage('email'); setCode(''); setError(''); }}
          >
            Use a different email
          </button>
        )}

        {error && <p className="result result--bad">{error}</p>}
      </div>

      <p className="small mt-m">
        No account? An owner or manager adds staff — accounts are not self-serve.
      </p>
    </main>
  );
}

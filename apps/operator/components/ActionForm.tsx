'use client';

// ============================================================
// A form bound to a server action, with the result shown in place.
//
// The result message comes from the action, which gets it from the
// database's machine-readable error code. Nothing here invents an
// outcome: if a hold could not be placed, this says so rather than
// showing a success tick and hoping.
// ============================================================

import { useActionState } from 'react';
import type { ActionResult } from '@/app/actions';

type Action = (formData: FormData) => Promise<ActionResult>;

export function ActionForm({
  action,
  children,
  confirm,
  className,
}: {
  action: Action;
  children: React.ReactNode;
  confirm?: string;
  className?: string;
}) {
  const [state, formAction, pending] = useActionState(
    async (_previous: ActionResult | null, formData: FormData) => action(formData),
    null,
  );

  return (
    <form
      action={formAction}
      className={className}
      onSubmit={(event) => {
        // Irreversible things ask first. Capturing a deposit or
        // cancelling a paid booking should never be one stray tap.
        if (confirm && !window.confirm(confirm)) event.preventDefault();
      }}
    >
      <fieldset disabled={pending} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
        {children}
      </fieldset>
      {pending && <p className="small mt-s">Working…</p>}
      {state && (
        <p className={`result ${state.ok ? 'result--ok' : 'result--bad'}`}>{state.message}</p>
      )}
    </form>
  );
}

export function SubmitButton({
  children,
  variant = '',
  block = false,
}: {
  children: React.ReactNode;
  variant?: string;
  block?: boolean;
}) {
  return (
    <button type="submit" className={`btn ${variant} ${block ? 'btn--block' : ''}`}>
      {children}
    </button>
  );
}

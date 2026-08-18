'use client';

// Acknowledging says "a human has seen this", which is the whole
// value of an alert list. It records who and when on the booking's
// timeline, so it is answerable later.
import { useActionState } from 'react';
import { acknowledgeBreach, type ActionResult } from '@/app/actions';

export function AcknowledgeBreach({ breachId }: { breachId: string }) {
  const [state, formAction, pending] = useActionState(
    async (_previous: ActionResult | null, formData: FormData) => acknowledgeBreach(formData),
    null,
  );

  return (
    <form action={formAction}>
      <input type="hidden" name="breach_id" value={breachId} />
      <button type="submit" className="btn btn--ghost btn--sm" disabled={pending}>
        {pending ? '…' : 'Acknowledge'}
      </button>
      {state && !state.ok && <p className="result result--bad">{state.message}</p>}
    </form>
  );
}

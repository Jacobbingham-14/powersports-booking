// ============================================================
// Environment.
//
// Every secret this platform needs, named in one place, with a
// failure mode that says which one is missing rather than throwing
// "undefined is not a function" three calls deeper.
// ============================================================

export function required(name: string): string {
  const value = Deno.env.get(name);
  if (!value) {
    throw new Error(
      `missing environment variable ${name} — set it with \`supabase secrets set ${name}=…\``,
    );
  }
  return value;
}

export function optional(name: string, fallback = ''): string {
  return Deno.env.get(name) ?? fallback;
}

export const env = {
  get supabaseUrl() {
    return required('SUPABASE_URL');
  },
  /** Bypasses RLS. Lives here and in the operator app's server env, nowhere else. */
  get serviceKey() {
    return required('SUPABASE_SERVICE_ROLE_KEY');
  },
  get stripeSecret() {
    return required('STRIPE_SECRET_KEY');
  },
  get stripePublishable() {
    return required('STRIPE_PUBLISHABLE_KEY');
  },
  get stripeWebhookSecret() {
    return required('STRIPE_WEBHOOK_SECRET');
  },
  /** Shared secret the scheduler presents to run-jobs. */
  get cronSecret() {
    return required('CRON_SECRET');
  },
  get resendKey() {
    return optional('RESEND_API_KEY');
  },
  get mailFrom() {
    return optional('NOTIFY_FROM_EMAIL');
  },
};

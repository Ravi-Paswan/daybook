// Cloud sync connection (Supabase). Both values are public by design: the publishable key only lets a
// browser talk to the project, and Row Level Security (supabase/schema.sql) limits every signed-in user
// to their own rows. Never put a service_role / secret key here.
// Leave SYNC_URL empty to build Daybook without accounts (on-device only).

export const SYNC_URL = 'https://rvqjurcnzvdqfqtqphrf.supabase.co';
export const SYNC_KEY = 'sb_publishable_kQoGWiYpgQtpijaKn7OYKg_gId2bPT2';

// Web Push (phone notifications for budget reminders). The PUBLIC half of the VAPID key pair — the private half
// is the VAPID_PRIVATE_KEY secret of the budget-push Edge Function and never leaves Supabase.
export const VAPID_PUBLIC_KEY = 'BLrbmTquKnvmALqt7yJaPyJ8mzIOhCUlolCDtWtJwk9cwVZcCeqMukX-224euRqFlse2VWUFxpl0IJ24CiYnY8M';

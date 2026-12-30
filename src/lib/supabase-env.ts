/**
 * Supabase settings for server handlers.
 *
 * HG_* variables win when set. Otherwise the URL and publishable key fall back
 * to the public values the browser client already ships (see supabase.ts), and
 * the service key to the one Vercel's Supabase integration provides, but only
 * if that integration points at this app's own project.
 *
 * Call inside a handler, never at module scope.
 */
const PROJECT_URL = "https://ujksluqzycmbflqdhczo.supabase.co";
const PUBLISHABLE_KEY = "sb_publishable_Sf6MyvFRTIcSYOtGhh21mw_IAjx2cPl";

const trimSlash = (value: string | undefined) => value?.trim().replace(/\/+$/, "");

export function getSupabaseEnv(): {
  url: string;
  anonKey: string;
  serviceKey: string | undefined;
} {
  const url = trimSlash(process.env.HG_SUPABASE_URL) || PROJECT_URL;
  const integrationMatches = trimSlash(process.env.SUPABASE_URL) === url;
  return {
    url,
    anonKey: process.env.HG_SUPABASE_ANON_KEY || PUBLISHABLE_KEY,
    serviceKey:
      process.env.HG_SUPABASE_SERVICE_ROLE_KEY ||
      (integrationMatches ? process.env.SUPABASE_SERVICE_ROLE_KEY : undefined),
  };
}

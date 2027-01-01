"use client";

import { createBrowserClient } from "@supabase/ssr";
import type { SupabaseClient } from "@supabase/supabase-js";

import { getSupabaseAnonKey, getSupabaseUrl } from "@/lib/supabase-public-env";
import { supabaseCookieOptions } from "@/lib/supabase-cookie-options";

let supabaseBrowserClient: SupabaseClient | null = null;

export const getSupabaseBrowserClient = () => {
  if (!supabaseBrowserClient) {
    supabaseBrowserClient = createBrowserClient(
      getSupabaseUrl(),
      getSupabaseAnonKey(),
      { cookieOptions: supabaseCookieOptions }
    );
  }

  return supabaseBrowserClient;
};

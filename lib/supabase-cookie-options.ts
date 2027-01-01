// The browser and server share the Supabase session for Auth and Realtime.
export const supabaseCookieOptions = {
  path: "/",
  sameSite: "lax",
  secure: process.env.NODE_ENV === "production",
} as const;

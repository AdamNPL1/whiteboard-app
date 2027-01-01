import { NextRequest, NextResponse } from "next/server";
import { readBoundedJson, requestBodyTooLarge } from "@/lib/request-body";

import { createSupabaseServerAuthClient } from "@/lib/supabase-server";

export const runtime = "nodejs";

export async function POST(request: NextRequest) {
  const parsedBody = await readBoundedJson(request, 1024);
  if (parsedBody.tooLarge) return requestBodyTooLarge();
  const body = parsedBody.value as { allDevices?: boolean } | null;
  const responseCookies: Array<{
    name: string;
    value: string;
    options: Parameters<NextResponse["cookies"]["set"]>[2];
  }> = [];
  const supabase = createSupabaseServerAuthClient({
    getAll: () => request.cookies.getAll(),
    setAll: (cookiesToSet) => {
      cookiesToSet.forEach(({ name, value, options }) => {
        responseCookies.push({ name, value, options });
      });
    },
  });

  await supabase.auth.signOut({ scope: body?.allDevices === true ? "global" : "local" });

  const response = NextResponse.json({ ok: true });

  responseCookies.forEach(({ name, value, options }) => {
    response.cookies.set(name, value, options);
  });

  return response;
}

import { NextResponse } from "next/server";

type JsonBodyResult =
  | { tooLarge: true }
  | { tooLarge: false; value: unknown };

export async function readBoundedJson(
  request: Request,
  maxBytes: number,
): Promise<JsonBodyResult> {
  if (Number(request.headers.get("content-length")) > maxBytes) {
    return { tooLarge: true };
  }

  const reader = request.body?.getReader();
  if (!reader) return { tooLarge: false, value: null };

  const decoder = new TextDecoder();
  let bytesRead = 0;
  let text = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytesRead += value.byteLength;
      if (bytesRead > maxBytes) {
        void reader.cancel().catch(() => {});
        return { tooLarge: true };
      }
      text += decoder.decode(value, { stream: true });
    }

    return { tooLarge: false, value: JSON.parse(text + decoder.decode()) };
  } catch {
    return { tooLarge: false, value: null };
  } finally {
    reader.releaseLock();
  }
}

export function requestBodyTooLarge(error = "Request is too large.") {
  return NextResponse.json({ error }, {
    status: 413,
    headers: { "Cache-Control": "no-store" },
  });
}

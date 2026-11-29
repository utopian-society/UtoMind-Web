import opaque from "../build/worker/shim.mjs";

const encoder = new TextEncoder();

function authorized(request, secret) {
  if (typeof secret !== "string" || !/^[0-9a-f]{64}$/.test(secret)) return false;
  const authorization = request.headers.get("Authorization");
  if (!authorization) return false;
  const expected = encoder.encode(`Basic ${btoa(`opaque-lab:${secret}`)}`);
  const supplied = encoder.encode(authorization);
  return supplied.length === expected.length && crypto.subtle.timingSafeEqual(supplied, expected);
}

export default {
  fetch(request, env, ctx) {
    if (!authorized(request, env.OPAQUE_LAB_GATE)) {
      return new Response(null, {
        status: 401,
        headers: {
          "Cache-Control": "no-store",
          "WWW-Authenticate": 'Basic realm="OPAQUE lab"',
        },
      });
    }
    return new URL(request.url).pathname.startsWith("/api/")
      ? new opaque(ctx, env).fetch(request)
      : env.ASSETS.fetch(request);
  },
};

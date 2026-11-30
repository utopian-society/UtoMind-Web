import { authenticateOwner, sameOrigin, secureRequest } from './owner-session.js';
import { BROWSER_REVIEW_UPDATE, DUE_REVIEW_METADATA, OPEN_REVIEW_CARD } from './review-sql.js';

const DUE_PATH = '/api/review/due';
const CARD_PREFIX = '/api/review/cards/';
const CARD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const BATCH_SIZE = 3;
const MAX_REVIEW_BYTES = 512;
const MIN_INTERVAL_MILLIS = 60_000;
// FSRS-7 bounds stability in days and emits f32 values, including at the lower bound.
const MIN_STABILITY = Math.fround(0.0001);
const MAX_STABILITY = 36_500;
const RATINGS = ['again', 'hard', 'good', 'easy'];
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const HEADERS = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };

function problem(status, error, allow) {
  const headers = allow ? { ...HEADERS, Allow: allow } : HEADERS;
  return Response.json({ error }, { status, headers });
}

const invalidReview = () => problem(400, 'invalid_review');
const unavailable = () => problem(409, 'review_unavailable');

function isCardId(id) {
  return id.length === 36 && CARD_ID.test(id);
}

function validVersions({ contentVersion, scheduleVersion, courseVersion }) {
  return Number.isSafeInteger(contentVersion) && contentVersion >= 1 &&
    Number.isSafeInteger(scheduleVersion) && scheduleVersion >= 0 &&
    Number.isSafeInteger(courseVersion) && courseVersion >= 1;
}

function openSelection(url) {
  const values = url.searchParams.getAll('current');
  if (values.length === 0) return null;
  const [id, ...versions] = values[0].split('.');
  if (values.length !== 1 || !isCardId(id) || versions.length !== 3 ||
    !versions.every((value) => value === value.trim() && /^\+?[0-9]+$/.test(value))) {
    return undefined;
  }
  const [contentVersion, scheduleVersion, courseVersion] = versions.map(Number);
  const selection = { id, contentVersion, scheduleVersion, courseVersion };
  return validVersions(selection) ? selection : undefined;
}

function guard(id, versions, at) {
  return [id, versions?.contentVersion ?? 0, versions?.scheduleVersion ?? 0, at, versions?.courseVersion ?? 0];
}

async function authorizeOwner(request, env, now, url) {
  if (!secureRequest(request, url)) return problem(403, 'forbidden');
  if (!await authenticateOwner(request, env, now)) return problem(401, 'unauthorized');
  if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method) && !sameOrigin(request, url)) {
    return problem(403, 'forbidden');
  }
}

async function dueReview(db, url, now) {
  const selection = openSelection(url);
  if (selection === undefined) return invalidReview();
  const [[body]] = await db.prepare(DUE_REVIEW_METADATA).bind(...guard(selection?.id ?? '', selection, now), BATCH_SIZE).raw();
  return new Response(body, { headers: HEADERS });
}

async function openReviewCard(db, url, now, id) {
  const selection = openSelection(url);
  if (selection?.id !== id) return invalidReview();
  const body = await db.prepare(OPEN_REVIEW_CARD).bind(...guard(id, selection, now)).first('card_json');
  return body === null ? unavailable() : new Response(body, { headers: HEADERS });
}

async function readSubmission(request) {
  const contentType = request.headers.get('Content-Type')?.split(';', 1)[0].trim().toLowerCase();
  if (contentType !== 'application/json') return problem(415, 'unsupported_media_type');
  const reader = request.body?.getReader();
  if (!reader) return invalidReview();
  const bytes = new Uint8Array(MAX_REVIEW_BYTES);
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return JSON.parse(UTF8.decode(bytes.subarray(0, length)));
      if (value.length > bytes.length - length) {
        void reader.cancel().catch(() => {});
        return problem(413, 'request_too_large');
      }
      bytes.set(value, length);
      length += value.length;
    }
  } catch {
    return invalidReview();
  } finally {
    reader.releaseLock();
  }
}

function validMemory(memory) {
  if (!memory || typeof memory !== 'object' || Object.keys(memory).length !== 3) return false;
  const { stability, difficulty, stabilityFast } = memory;
  const validStability = (value) => Number.isFinite(value) && value >= MIN_STABILITY && value <= MAX_STABILITY;
  return validStability(stability) && validStability(stabilityFast) &&
    Number.isFinite(difficulty) && difficulty >= 1 && difficulty <= 10;
}

function validSubmission(submission, now) {
  if (!submission || typeof submission !== 'object' || Object.keys(submission).length !== 7) return false;
  const { scheduleVersion, reviewedAt, dueAt, rating, memory } = submission;
  return validVersions(submission) && scheduleVersion < Number.MAX_SAFE_INTEGER && RATINGS.includes(rating) &&
    Number.isSafeInteger(reviewedAt) && reviewedAt >= 0 && reviewedAt <= now &&
    Number.isSafeInteger(dueAt) && dueAt - reviewedAt >= MIN_INTERVAL_MILLIS && validMemory(memory);
}

async function notifyReview(env, { id, scheduleVersion }) {
  await env.WORKSPACE_SYNC.getByName('owner').fetch('https://sync.internal/change', {
    method: 'POST', body: JSON.stringify({ kind: 'cards', reviewed: { id, scheduleVersion } }),
  });
}

async function submitReview(request, env, ctx, now, id) {
  const submission = await readSubmission(request);
  if (submission instanceof Response) return submission;
  if (!validSubmission(submission, now)) return invalidReview();
  const { reviewedAt, dueAt, memory } = submission;
  // The submitted timestamp is no later than the Worker clock. Recheck due time,
  // all versions and active membership in the write itself, without reading ciphertext.
  const saved = await env.DB.prepare(BROWSER_REVIEW_UPDATE).bind(
    ...guard(id, submission, reviewedAt), dueAt, memory.stability, memory.difficulty, memory.stabilityFast,
  ).first();
  if (!saved) return unavailable();
  const schedule = { id: saved.id, dueAt: saved.due_at, lastReviewedAt: saved.last_reviewed_at, scheduleVersion: saved.schedule_version };
  ctx.waitUntil(notifyReview(env, schedule).catch(() => {}));
  return Response.json(schedule, { headers: HEADERS });
}

async function serveReview(request, env, ctx, url, now, authorize) {
  try {
    const denied = await authorize(request, env, now, url);
    if (denied) return denied;
    if (url.pathname === DUE_PATH) {
      if (request.method !== 'GET') return problem(405, 'method_not_allowed', 'GET');
      return await dueReview(env.DB, url, now);
    }
    const id = url.pathname.slice(CARD_PREFIX.length);
    if (!isCardId(id)) return problem(404, 'not_found');
    if (request.method === 'GET') return await openReviewCard(env.DB, url, now, id);
    if (request.method === 'POST') return await submitReview(request, env, ctx, now, id);
    return problem(405, 'method_not_allowed', 'GET, POST');
  } catch {
    return problem(500, 'internal_error');
  }
}

export function withReviewRoutes(RustWorker, { authorize = authorizeOwner, now = Date.now } = {}) {
  return {
    fetch(request, env, ctx) {
      const url = new URL(request.url);
      if (url.pathname === DUE_PATH || url.pathname.startsWith(CARD_PREFIX)) {
        return serveReview(request, env, ctx, url, now(request), authorize);
      }
      // worker-build's fetch adapter uses env and ctx from its receiver.
      // Cloudflare owns WorkerEntrypoint construction.
      return RustWorker.prototype.fetch.call({ env, ctx }, request);
    },
  };
}

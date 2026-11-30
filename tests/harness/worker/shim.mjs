import RustWorker from '../index.js';
import { isLoopbackHttp } from './native/owner-session.js';
import { withReviewRoutes } from './native/review-routes.js';

export default withReviewRoutes(RustWorker, {
  authorize(request, env, _now, url) {
    const token = env.UTOMIND_FIXTURE_TOKEN;
    if (isLoopbackHttp(url) && token && request.headers.get('Authorization') === `Bearer ${token}`) return;
    return Response.json({ error: 'unauthorized' }, { status: 401, headers: { 'Cache-Control': 'no-store' } });
  },
  now(request) {
    const header = request.headers.get('X-UtoMind-Fixture-Now');
    const time = /^\+?[0-9]+$/.test(header ?? '') ? Number(header) : NaN;
    return Number.isSafeInteger(time) ? time : Date.now();
  },
});

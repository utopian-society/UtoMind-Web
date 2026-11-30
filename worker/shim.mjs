import RustWorker from '../index.js';
import { withReviewRoutes } from './native/review-routes.js';

export { WorkspaceSync } from '../index.js';
export default withReviewRoutes(RustWorker);

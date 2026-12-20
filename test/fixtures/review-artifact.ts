import type { TaskResult } from '../../src/contracts/index.js';
import { artifact } from './state.js';

/** Valid positive descriptor shared by producer-backed histories; not an acceptance certificate. */
export const REVIEW_ARTIFACT_A = artifact();
export const SOURCE_REPORT_A: TaskResult = { outcome: 'succeeded', summary: 'Initial implementation', evidence: [], checks: [], artifact: REVIEW_ARTIFACT_A };

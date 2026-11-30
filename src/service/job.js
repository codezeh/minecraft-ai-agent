/** panel job 域 service 门面。 */

import { defineService } from './registry.js';

export const JOB_METHODS = Object.freeze(['listJobs', 'stopJob', 'retryJob', 'publishState']);

export const job = defineService('job', JOB_METHODS);

export default job;

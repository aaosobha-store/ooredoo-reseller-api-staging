'use strict';
const { createHash } = require('node:crypto');
if (process.env.RENDER_SERVICE_NAME !== 'ooredoo-staging-api') throw new Error('Unexpected Render service');
for (const name of ['MFA_SECRET','MFA_ENCRYPTION_KEY']) {
  if (!process.env[name]) throw new Error('Required staging secret is missing');
  process.env[name] = createHash('sha256').update(process.env[name]).digest('hex');
}
// This environment has synthetic fixtures. Never dispatch telecom calls from it.
require('../src/services/ooredooService').callOoredooApi = async () => ({ status: 503, data: { code: 'STAGING_PROVIDER_DISABLED' } });
require('../src/server');

'use strict';
const { createHash } = require('node:crypto');
if (process.env.RENDER_SERVICE_NAME !== 'ooredoo-staging-api') throw new Error('Unexpected Render service');
for (const name of ['MFA_SECRET','MFA_ENCRYPTION_KEY']) {
  if (!process.env[name]) throw new Error('Required staging secret is missing');
  process.env[name] = createHash('sha256').update(process.env[name]).digest('hex');
}
const ahla = require('../src/services/storeAhla');
const { createSyntheticAhla } = require('../src/services/syntheticAhla');
ahla.prepare = ahla.createDispatcher(createSyntheticAhla());
require('../src/server');

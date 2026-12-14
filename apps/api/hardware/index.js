'use strict';

/**
 * Hardware providers — boot-time registration.
 *
 * Add a provider by requiring its adapter and registering it here (see
 * docs/integrations/adding-a-hardware-provider.md). Everything else — the
 * workers, the controllers, the per-account credential screens — discovers
 * providers through hardware/provider.js.
 */

const provider = require('./provider');

if (!provider.has('simkura')) provider.register(require('./simkura/adapter'));

if (process.env.LOUDIN_EXAMPLE_PROVIDER === 'true' && !provider.has('example')) {
  provider.register(require('./example/adapter'));
}

module.exports = provider;

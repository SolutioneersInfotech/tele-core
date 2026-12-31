const { phoneVault } = require('../services/phoneVault');

function mountPhoneSetup(router, authService, vault = phoneVault) {
  const auth = authService.authenticate({
    allowedFlows: ['access'],
    requiredPermissions: ['telecore:calls.write'],
    requiredScopes: ['telecore:calls.write'],
  });
  function endpoint(handler) {
    return async (req, res) => {
      res.set('Cache-Control', 'no-store');
      try {
        const result = await handler(req.authContext, req.body || {});
        res.json(result);
      } catch (err) {
        if (['user_required','invalid_provider','verification_failed','provider_expired','vault_unavailable'].includes(err.code)) {
          return res.status(err.status).json({ code: err.code, message: err.message });
        }
        res.status(503).json({ code: 'provider_unavailable', message: 'Secure provider storage is unavailable.' });
      }
    };
  }
  router.post('/telephony/accounts', auth, endpoint(async ctx => ({ accounts: await vault.accounts(ctx) })));
  router.post('/telephony/check', auth, endpoint(async (ctx,{ref}) => {
    const c = await vault.resolve(ctx,ref);
    const { phoneProviders, callbackReady } = require('../services/phoneProviders');
    if (c) await phoneProviders.resolve(c.provider).verify(c);
    return { ...vault.describe(c), callbackReady:callbackReady() };
  }));
  router.post('/telephony/status', auth, endpoint(async (ctx, { ref }) => vault.describe(await vault.resolve(ctx, ref))));
  router.post('/telephony/connect', auth, endpoint((ctx, body) => vault.save(ctx, body)));
  router.post('/telephony/disconnect', auth, endpoint(async (ctx, { ref }) => {
    await vault.remove(ctx, ref);
    return { removed: true };
  }));
}
module.exports = { mountPhoneSetup };

const test = require('node:test');
const assert = require('node:assert/strict');
const { createVault, verifyNumber } = require('../server/services/phoneVault');
const ctx = { flow: 'user', appId: 'app', orgId: 'org', userId: 'owner' };
const input = { provider: 'twilio', accountSid: 'AC'+'a'.repeat(32), authToken: 'b'.repeat(32),
  apiKey: 'SK'+'e'.repeat(32), apiSecret: 'f'.repeat(32), from: '+15005550006' };

test('credential verification, encryption, isolation, expiry, disconnect and callback rotation', async () => {
  process.env.TELECORE_PROVIDER_KEY = require('node:crypto').randomBytes(32).toString('hex');
  const rows = new Map();
  const db = {
    findOne: q => rows.get(q._id),
    replaceOne: (q, row) => rows.set(q._id, row),
    deleteOne: q => rows.delete(q._id),
  };
  let checks = 0;
  const vault = createVault(async () => db, c => verifyNumber(c, async url => {
    checks++;
    assert.equal(url.host, 'api.twilio.com');
    return { ok: true, json: async () => ({ incoming_phone_numbers: [{ phone_number: input.from, capabilities: { voice: true } }] }) };
  }));
  await assert.rejects(vault.save(ctx, { ...input, mode: 'tab', from: 'invalid' }));
  for (const mode of ['database', 'tab', 'memory']) {
    const status = await vault.save(ctx, { ...input, mode });
    const c = await vault.resolve(ctx, status.ref);
    assert.equal(c.apiSecret, input.apiSecret);
    for (const secret of Object.values(input).slice(1)) {
      assert.equal(JSON.stringify([status, ...rows.values()]).includes(secret), false);
    }
    for (const name of ['orgId', 'userId', 'appId']) {
      const other = { ...ctx, [name]: 'other' };
      if (status.ref) await assert.rejects(vault.resolve(other, status.ref));
      else assert.equal(await vault.resolve(other), null);
    }
    await vault.bind('one', c, 60);
    await vault.remove(ctx, status.ref);
    assert.equal((await vault.callback('one')).authToken, input.authToken);
    if (status.ref) await assert.rejects(vault.resolve(ctx, status.ref));
    else assert.equal(await vault.resolve(ctx), null);
  }
  assert.equal(checks, 6);
  const { ref } = await vault.save(ctx, { ...input, mode: 'tab' });
  const now = Date.now;
  try {
    Date.now = () => now() + 31 * 60000;
    await assert.rejects(vault.resolve(ctx, ref));
  } finally { Date.now = now; }
  await assert.rejects(verifyNumber(input, async () => ({ ok: false })));
});

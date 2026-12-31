const crypto = require('node:crypto');
const {
  SubscriptionModel,
  UsageLedgerEntryModel,
  InvoiceModel,
  BillingWebhookEventModel,
} = require('../db/models');
const { AuthPolicyError } = require('../auth/authService');

// Configurable DRAFT test plans (minor units: paise for INR). Never hardcoded as final commercial pricing.
const DRAFT_PLANS = [
  {
    planId: 'free_sandbox',
    name: 'Free / Sandbox',
    isDraftTestPricing: true,
    currency: 'INR',
    monthlyMinor: 0,
    annualMinor: 0,
    entitlements: {
      maxAgents: 10,
      maxConcurrentCalls: 3,
      includedOutboundMinutes: 60,
      includedInboundMinutes: 60,
      includedTtsChars: 250000,
      includedRecordingMb: 250,
      campaignsEnabled: true,
      webhooksEnabled: true,
      apiKeysEnabled: true,
      inboundEnabled: true,
      recordingsEnabled: true,
    },
  },
  {
    planId: 'starter',
    name: 'Starter (Draft Test)',
    isDraftTestPricing: true,
    currency: 'INR',
    monthlyMinor: 249900,
    annualMinor: 2499000,
    entitlements: {
      maxAgents: 10,
      maxConcurrentCalls: 5,
      includedOutboundMinutes: 500,
      includedInboundMinutes: 500,
      includedTtsChars: 1000000,
      includedRecordingMb: 2048,
      campaignsEnabled: true,
      webhooksEnabled: true,
      apiKeysEnabled: true,
      inboundEnabled: true,
      recordingsEnabled: true,
    },
  },
  {
    planId: 'professional',
    name: 'Professional (Draft Test)',
    isDraftTestPricing: true,
    currency: 'INR',
    monthlyMinor: 799900,
    annualMinor: 7999000,
    entitlements: {
      maxAgents: 25,
      maxConcurrentCalls: 15,
      includedOutboundMinutes: 2000,
      includedInboundMinutes: 2000,
      includedTtsChars: 5000000,
      includedRecordingMb: 10240,
      campaignsEnabled: true,
      webhooksEnabled: true,
      apiKeysEnabled: true,
      inboundEnabled: true,
      recordingsEnabled: true,
    },
  },
  {
    planId: 'business',
    name: 'Business (Draft Test)',
    isDraftTestPricing: true,
    currency: 'INR',
    monthlyMinor: 1999900,
    annualMinor: 19999000,
    entitlements: {
      maxAgents: 100,
      maxConcurrentCalls: 50,
      includedOutboundMinutes: 10000,
      includedInboundMinutes: 10000,
      includedTtsChars: 25000000,
      includedRecordingMb: 51200,
      campaignsEnabled: true,
      webhooksEnabled: true,
      apiKeysEnabled: true,
      inboundEnabled: true,
      recordingsEnabled: true,
    },
  },
  {
    planId: 'enterprise',
    name: 'Enterprise (Custom Draft)',
    isDraftTestPricing: true,
    currency: 'INR',
    monthlyMinor: 4999900,
    annualMinor: 49999000,
    entitlements: {
      maxAgents: 500,
      maxConcurrentCalls: 200,
      includedOutboundMinutes: 50000,
      includedInboundMinutes: 50000,
      includedTtsChars: 100000000,
      includedRecordingMb: 256000,
      campaignsEnabled: true,
      webhooksEnabled: true,
      apiKeysEnabled: true,
      inboundEnabled: true,
      recordingsEnabled: true,
    },
  },
];

function getPlans() {
  return DRAFT_PLANS;
}

function getPlanById(planId) {
  return DRAFT_PLANS.find((p) => p.planId === planId) || null;
}

function scopeKey(appId, orgId) {
  return `${appId}:${orgId || 'null'}`;
}

function currentPeriodKey() {
  return new Date().toISOString().slice(0, 7);
}

function toIso(v) {
  return v instanceof Date ? v.toISOString() : v ?? null;
}

function verifyRazorpaySignature(payloadString, signature, secret) {
  if (!signature || !secret) return false;
  const expected = crypto.createHmac('sha256', secret).update(payloadString).digest('hex');
  const a = Buffer.from(String(signature), 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function calculateInvoiceTotals({ subtotalMinor = 0, taxRatePct = 0, creditMinor = 0 }) {
  const sub = Math.max(0, Math.round(Number(subtotalMinor)));
  const credit = Math.max(0, Math.min(sub, Math.round(Number(creditMinor))));
  const taxable = sub - credit;
  const rate = Math.max(0, Math.min(100, Number(taxRatePct || 0)));
  const taxMinor = Math.round((taxable * rate) / 100);
  const totalMinor = taxable + taxMinor;
  return { subtotalMinor: sub, creditMinor: credit, taxRatePct: rate, taxMinor, totalMinor };
}

function createMemoryBillingStore() {
  const subs = new Map();
  const ledgerByIdem = new Map();
  const invoices = new Map();
  const checkouts = new Map();
  const webhookEvents = new Set();
  let invoiceSeq = 1;

  return {
    async saveCheckoutOrder(order) {
      checkouts.set(order.orderId, { ...order, consumed: false });
      return checkouts.get(order.orderId);
    },
    async getCheckoutOrder(orderId) {
      return checkouts.get(orderId) || null;
    },
    async consumeCheckoutOrder(orderId, appId, orgId, paymentId) {
      const o = checkouts.get(orderId);
      if (!o || o.appId !== appId || (o.orgId || null) !== (orgId || null) || o.consumed) return null;
      o.consumed = true;
      o.paymentId = paymentId;
      o.consumedAt = new Date().toISOString();
      return { ...o };
    },
    async getSubscription(appId, orgId) {
      return subs.get(scopeKey(appId, orgId)) || null;
    },
    async upsertSubscription(appId, orgId, data, historyEntry = null) {
      const k = scopeKey(appId, orgId);
      const existing = subs.get(k);
      const now = new Date().toISOString();
      const rec = {
        subscriptionId: existing?.subscriptionId || `sub_${crypto.randomUUID()}`,
        scopeKey: k,
        appId,
        orgId: orgId || null,
        ...existing,
        ...data,
        history: [...(existing?.history || []), ...(historyEntry ? [{ ...historyEntry, at: now }] : [])],
        createdAt: existing?.createdAt || now,
        updatedAt: now,
      };
      subs.set(k, rec);
      return { ...rec };
    },
    async appendLedgerEntry(entry) {
      if (ledgerByIdem.has(entry.idempotencyKey)) {
        return { entry: ledgerByIdem.get(entry.idempotencyKey), duplicate: true };
      }
      const now = new Date().toISOString();
      const rec = { entryId: `ldg_${crypto.randomUUID()}`, ...entry, createdAt: now };
      ledgerByIdem.set(entry.idempotencyKey, rec);
      return { entry: rec, duplicate: false };
    },
    async listLedgerEntries(appId, orgId, periodKey = currentPeriodKey()) {
      return Array.from(ledgerByIdem.values()).filter(
        (e) => e.appId === appId && (e.orgId || null) === (orgId || null) && e.periodKey === periodKey,
      );
    },
    async createInvoice(data) {
      const now = new Date().toISOString();
      const num = `TA-${now.slice(0, 4)}-${String(invoiceSeq++).padStart(4, '0')}`;
      const inv = { invoiceId: `inv_${crypto.randomUUID()}`, invoiceNumber: num, issuedAt: now, ...data, createdAt: now, updatedAt: now };
      invoices.set(inv.invoiceId, inv);
      return { ...inv };
    },
    async listInvoices(appId, orgId) {
      return Array.from(invoices.values())
        .filter((i) => i.appId === appId && (i.orgId || null) === (orgId || null))
        .sort((a, b) => new Date(b.issuedAt) - new Date(a.issuedAt));
    },
    async getInvoice(invoiceId) {
      return invoices.get(invoiceId) || null;
    },
    async updateInvoice(invoiceId, patch) {
      const inv = invoices.get(invoiceId);
      if (!inv) return null;
      Object.assign(inv, patch, { updatedAt: new Date().toISOString() });
      return { ...inv };
    },
    async markWebhookEventProcessed(eventId) {
      if (webhookEvents.has(eventId)) return false;
      webhookEvents.add(eventId);
      return true;
    },
    clear() {
      subs.clear();
      ledgerByIdem.clear();
      invoices.clear();
      checkouts.clear();
      webhookEvents.clear();
      invoiceSeq = 1;
    },
  };
}

function createMongoBillingStore(models = {}) {
  const Subs = models.SubscriptionModel || SubscriptionModel;
  const Ledger = models.UsageLedgerEntryModel || UsageLedgerEntryModel;
  const Invoices = models.InvoiceModel || InvoiceModel;
  const Events = models.BillingWebhookEventModel || BillingWebhookEventModel;

  function checkoutCollection() {
    const conn = require('mongoose').connection;
    if (conn.readyState !== 1) return null;
    return conn.db.collection('billing_checkouts');
  }

  return {
    async saveCheckoutOrder(order) {
      const col = checkoutCollection();
      if (col) await col.replaceOne({ _id: order.orderId }, { _id: order.orderId, ...order, consumed: false }, { upsert: true });
      return { ...order, consumed: false };
    },
    async getCheckoutOrder(orderId) {
      const col = checkoutCollection();
      if (!col) return null;
      return col.findOne({ _id: orderId });
    },
    async consumeCheckoutOrder(orderId, appId, orgId, paymentId) {
      const col = checkoutCollection();
      if (!col) return null;
      const doc = await col.findOneAndUpdate(
        { _id: orderId, appId, orgId: orgId || null, consumed: false },
        { $set: { consumed: true, paymentId, consumedAt: new Date() } },
        { returnDocument: 'after' },
      );
      return doc || null;
    },
    async getSubscription(appId, orgId) {
      return Subs.findOne({ scopeKey: scopeKey(appId, orgId) }).lean();
    },
    async upsertSubscription(appId, orgId, data, historyEntry = null) {
      const k = scopeKey(appId, orgId);
      const { _id, subscriptionId: _sid, scopeKey: _sk, history: _h, createdAt: _c, updatedAt: _u, ...safe } = data || {};
      const update = {
        $setOnInsert: { subscriptionId: `sub_${crypto.randomUUID()}`, scopeKey: k, appId, orgId: orgId || null },
        $set: safe,
      };
      if (historyEntry) update.$push = { history: { ...historyEntry, at: new Date() } };
      return Subs.findOneAndUpdate({ scopeKey: k }, update, { upsert: true, new: true }).lean();
    },
    async appendLedgerEntry(entry) {
      try {
        const created = await Ledger.create({ entryId: `ldg_${crypto.randomUUID()}`, ...entry });
        return { entry: created.toObject(), duplicate: false };
      } catch (err) {
        if (err && err.code === 11000) {
          const existing = await Ledger.findOne({ idempotencyKey: entry.idempotencyKey }).lean();
          return { entry: existing, duplicate: true };
        }
        throw err;
      }
    },
    async listLedgerEntries(appId, orgId, periodKey = currentPeriodKey()) {
      return Ledger.find({ appId, orgId: orgId || null, periodKey }).lean();
    },
    async createInvoice(data) {
      const year = new Date().toISOString().slice(0, 4);
      const num = `TA-${year}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
      const created = await Invoices.create({ invoiceId: `inv_${crypto.randomUUID()}`, invoiceNumber: num, ...data });
      return created.toObject();
    },
    async listInvoices(appId, orgId) {
      return Invoices.find({ appId, orgId: orgId || null }).sort({ issuedAt: -1 }).limit(100).lean();
    },
    async getInvoice(invoiceId) {
      return Invoices.findOne({ invoiceId }).lean();
    },
    async updateInvoice(invoiceId, patch) {
      return Invoices.findOneAndUpdate({ invoiceId }, { $set: patch }, { new: true }).lean();
    },
    async markWebhookEventProcessed(eventId, eventType = 'unknown') {
      try {
        await Events.create({ eventId, eventType });
        return true;
      } catch (err) {
        if (err && err.code === 11000) return false;
        throw err;
      }
    },
    clear() {},
  };
}

function getDefaultBillingStore() {
  if (process.env.MONGODB_URI) return createMongoBillingStore();
  if (process.env.NODE_ENV === 'production') {
    throw new Error('MONGODB_URI is required in production; in-memory billing store is prohibited.');
  }
  return createMemoryBillingStore();
}

const defaultBillingStore = getDefaultBillingStore();

function createBillingService(deps = {}) {
  const store = deps.store || defaultBillingStore;

  async function getOrInitSubscription(authContext) {
    let sub = await store.getSubscription(authContext.appId, authContext.orgId);
    if (!sub) {
      sub = await store.upsertSubscription(
        authContext.appId,
        authContext.orgId,
        {
          ownerUserId: authContext.userId || null,
          planId: 'free_sandbox',
          billingCycle: 'monthly',
          commercialModel: 'byok',
          status: 'active',
          currency: 'INR',
          unitAmountMinor: 0,
          provider: 'mock',
          billingDetails: { companyName: '', email: '', gstin: '', address: '', taxRatePct: 18 },
        },
        { action: 'initialized', fromPlanId: null, toPlanId: 'free_sandbox', actorUserId: authContext.userId || 'system', note: 'Default sandbox plan' },
      );
    }
    const plan = getPlanById(sub.planId) || DRAFT_PLANS[0];
    return { subscription: sub, plan };
  }

  async function recordUsage({ appId, orgId = null, idempotencyKey, metric, quantity, commercialModel = 'byok', estimatedProviderMinor = 0, actualProviderMinor = null, unitBillableMinor = 0, referenceId = null }) {
    // Customer-managed (BYOK) never double-charges carrier/AI provider costs
    const billableMinor = commercialModel === 'byok' ? 0 : Math.max(0, Math.round(Number(unitBillableMinor) * Number(quantity)));
    return store.appendLedgerEntry({
      idempotencyKey,
      appId,
      orgId,
      periodKey: currentPeriodKey(),
      metric,
      quantity: Number(quantity),
      commercialModel,
      billableMinor,
      currency: 'INR',
      estimatedProviderMinor: Math.max(0, Math.round(Number(estimatedProviderMinor || 0))),
      actualProviderMinor: actualProviderMinor != null ? Math.round(Number(actualProviderMinor)) : null,
      referenceId,
    });
  }

  async function getBillingSummary(authContext, periodKey = currentPeriodKey()) {
    const [{ subscription, plan }, entries, invoices] = await Promise.all([
      getOrInitSubscription(authContext),
      store.listLedgerEntries(authContext.appId, authContext.orgId, periodKey),
      store.listInvoices(authContext.appId, authContext.orgId),
    ]);

    const consumption = {
      inbound_minutes: 0,
      outbound_minutes: 0,
      ai_minutes: 0,
      llm_tokens: 0,
      tts_characters: 0,
      stt_seconds: 0,
      recording_storage_mb: 0,
      campaign_recipients: 0,
      api_requests: 0,
    };
    let platformUsageMinor = 0;
    let estimatedProviderMinor = 0;
    let actualProviderMinor = 0;

    for (const e of entries) {
      if (e.metric in consumption) consumption[e.metric] += Number(e.quantity || 0);
      platformUsageMinor += Number(e.billableMinor || 0);
      estimatedProviderMinor += Number(e.estimatedProviderMinor || 0);
      if (e.actualProviderMinor != null) actualProviderMinor += Number(e.actualProviderMinor);
    }

    const actualBilledMinor = invoices
      .filter((i) => i.status === 'paid')
      .reduce((sum, i) => sum + Number(i.totalMinor || 0), 0);

    return {
      periodKey,
      subscription,
      plan,
      plans: DRAFT_PLANS,
      consumption,
      costs: {
        currency: subscription.currency || 'INR',
        planMinor: Number(subscription.unitAmountMinor || 0),
        platformUsageMinor,
        estimatedProviderMinor,
        actualProviderMinor,
        actualBilledMinor,
        commercialModel: subscription.commercialModel || 'byok',
      },
      razorpayTestModeReady: Boolean(process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_ID.startsWith('rzp_test_')),
      invoices,
    };
  }

  async function changePlan(authContext, { planId, billingCycle = 'monthly', commercialModel }) {
    const targetPlan = getPlanById(planId);
    if (!targetPlan) throw new AuthPolicyError(400, 'invalid_plan', `Unknown planId: ${planId}`);
    if (!['monthly', 'annual'].includes(billingCycle)) throw new AuthPolicyError(400, 'invalid_cycle', 'billingCycle must be monthly or annual');
    const { subscription: current } = await getOrInitSubscription(authContext);
    const nextModel = ['byok', 'managed'].includes(commercialModel) ? commercialModel : current.commercialModel;
    const unitAmountMinor = billingCycle === 'annual' ? targetPlan.annualMinor : targetPlan.monthlyMinor;
    const periodDays = billingCycle === 'annual' ? 365 : 30;
    const now = new Date();
    const updated = await store.upsertSubscription(
      authContext.appId,
      authContext.orgId,
      {
        planId: targetPlan.planId,
        billingCycle,
        commercialModel: nextModel,
        status: 'active',
        unitAmountMinor,
        currency: targetPlan.currency,
        currentPeriodStart: now.toISOString(),
        currentPeriodEnd: new Date(now.getTime() + periodDays * 86400000).toISOString(),
        cancelledAt: null,
      },
      {
        action: 'plan_changed',
        fromPlanId: current.planId,
        toPlanId: targetPlan.planId,
        actorUserId: authContext.userId || authContext.clientId || 'system',
        note: `Switched to ${targetPlan.name} (${billingCycle}, ${nextModel})`,
      },
    );

    let invoice = null;
    if (unitAmountMinor > 0) {
      const totals = calculateInvoiceTotals({
        subtotalMinor: unitAmountMinor,
        taxRatePct: current.billingDetails?.taxRatePct ?? 18,
      });
      invoice = await store.createInvoice({
        appId: authContext.appId,
        orgId: authContext.orgId || null,
        subscriptionId: updated.subscriptionId,
        status: 'issued',
        currency: targetPlan.currency,
        ...totals,
        lineItems: [{ description: `${targetPlan.name} (${billingCycle})`, quantity: 1, unitAmountMinor, amountMinor: unitAmountMinor }],
        billingDetails: current.billingDetails || {},
      });
    }

    return { subscription: updated, plan: targetPlan, invoice };
  }

  async function createTestCheckout(authContext, { planId, billingCycle = 'monthly' }, fetchImpl = fetch) {
    const plan = getPlanById(planId);
    if (!plan) throw new AuthPolicyError(400, 'invalid_plan', `Unknown planId: ${planId}`);
    if (!['monthly', 'annual'].includes(billingCycle)) throw new AuthPolicyError(400, 'invalid_cycle', 'billingCycle must be monthly or annual');
    const keyId = process.env.RAZORPAY_KEY_ID || '';
    const keySecret = process.env.RAZORPAY_KEY_SECRET || '';
    if (keyId && !keyId.startsWith('rzp_test_')) {
      throw new AuthPolicyError(403, 'live_billing_disabled', 'Live Razorpay keys are blocked; only test mode (rzp_test_*) is permitted.');
    }
    const { subscription } = await getOrInitSubscription(authContext);
    const subtotalMinor = billingCycle === 'annual' ? plan.annualMinor : plan.monthlyMinor;
    const totals = calculateInvoiceTotals({
      subtotalMinor,
      taxRatePct: subscription.billingDetails?.taxRatePct ?? 18,
    });

    let mode = 'mock';
    let orderId = `order_mock_${crypto.randomBytes(8).toString('hex')}`;
    if (keyId && keySecret && process.env.NODE_ENV !== 'test') {
      const res = await fetchImpl('https://api.razorpay.com/v1/orders', {
        method: 'POST',
        signal: AbortSignal.timeout(10000),
        headers: {
          Authorization: 'Basic ' + Buffer.from(`${keyId}:${keySecret}`).toString('base64'),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          amount: totals.totalMinor,
          currency: plan.currency,
          receipt: `rcpt_${crypto.randomBytes(6).toString('hex')}`,
          notes: { appId: authContext.appId, orgId: authContext.orgId || 'personal', planId: plan.planId, billingCycle },
        }),
      });
      if (!res.ok) {
        throw new AuthPolicyError(502, 'razorpay_order_failed', `Razorpay test order creation failed (${res.status})`);
      }
      const created = await res.json();
      orderId = created.id;
      mode = 'razorpay_test';
    }

    await store.saveCheckoutOrder({
      orderId,
      appId: authContext.appId,
      orgId: authContext.orgId || null,
      planId: plan.planId,
      billingCycle,
      currency: plan.currency,
      ...totals,
      mode,
      createdAt: new Date().toISOString(),
    });

    return {
      mode,
      keyId: mode === 'razorpay_test' ? keyId : 'rzp_test_mock_key',
      orderId,
      subtotalMinor: totals.subtotalMinor,
      taxMinor: totals.taxMinor,
      amountMinor: totals.totalMinor,
      currency: plan.currency,
      planId: plan.planId,
      billingCycle,
      isDraftTestPricing: true,
    };
  }

  async function verifyTestPayment(authContext, { orderId, paymentId, signature }) {
    if (!orderId || !paymentId || !signature) {
      throw new AuthPolicyError(400, 'invalid_payment_payload', 'orderId, paymentId, and signature are required');
    }
    const secret = process.env.RAZORPAY_KEY_SECRET || 'mock_test_secret';
    const valid = verifyRazorpaySignature(`${orderId}|${paymentId}`, signature, secret);
    if (!valid) {
      throw new AuthPolicyError(400, 'invalid_payment_signature', 'Razorpay payment signature verification failed');
    }
    // Bind verification strictly to the persisted checkout for this tenant and consume it idempotently
    const checkout = await store.consumeCheckoutOrder(orderId, authContext.appId, authContext.orgId, paymentId);
    if (!checkout) {
      throw new AuthPolicyError(409, 'checkout_not_found_or_consumed', 'Checkout order was not found for this tenant or has already been consumed.');
    }
    const changed = await changePlan(authContext, {
      planId: checkout.planId,
      billingCycle: checkout.billingCycle,
    });
    if (changed.invoice) {
      changed.invoice = await store.updateInvoice(changed.invoice.invoiceId, {
        status: 'paid',
        providerOrderId: orderId,
        providerPaymentId: paymentId,
        paidAt: new Date().toISOString(),
      });
    }
    return { verified: true, ...changed };
  }

  async function handleRazorpayWebhook({ rawBody, signature, eventId }) {
    const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
    if (!secret) {
      throw new AuthPolicyError(503, 'webhook_secret_unconfigured', 'RAZORPAY_WEBHOOK_SECRET is not configured');
    }
    if (!verifyRazorpaySignature(rawBody, signature, secret)) {
      throw new AuthPolicyError(403, 'invalid_razorpay_signature', 'Invalid X-Razorpay-Signature');
    }
    const payload = JSON.parse(rawBody);
    const id = eventId || payload?.id || crypto.createHash('sha256').update(rawBody).digest('hex');
    const eventType = payload?.event || 'unknown';
    const fresh = await store.markWebhookEventProcessed(id, eventType);
    if (!fresh) {
      return { received: true, duplicate: true, eventId: id, eventType };
    }
    return { received: true, duplicate: false, eventId: id, eventType };
  }

  return {
    store,
    getPlans,
    getOrInitSubscription,
    recordUsage,
    getBillingSummary,
    changePlan,
    createTestCheckout,
    verifyTestPayment,
    handleRazorpayWebhook,
    calculateInvoiceTotals,
    verifyRazorpaySignature,
  };
}

const defaultBillingService = createBillingService();

module.exports = {
  DRAFT_PLANS,
  getPlans,
  getPlanById,
  verifyRazorpaySignature,
  calculateInvoiceTotals,
  createMemoryBillingStore,
  createMongoBillingStore,
  defaultBillingStore,
  createBillingService,
  defaultBillingService,
};

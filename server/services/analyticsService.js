const { getQuotaConfig } = require('./saasStore');

function computeAnalytics({ sessions = [], intelligenceList = [], agents = [], campaigns = [], filters = {} }) {
  const fromMs = filters.dateFrom ? new Date(filters.dateFrom).getTime() : null;
  const toMs = filters.dateTo ? new Date(filters.dateTo).getTime() : null;

  const filteredSessions = sessions.filter((s) => {
    const t = new Date(s.createdAt).getTime();
    if (fromMs && Number.isFinite(fromMs) && t < fromMs) return false;
    if (toMs && Number.isFinite(toMs) && t > toMs) return false;
    if (filters.agentId && s.agentId !== filters.agentId) return false;
    if (filters.campaignId && s.campaignId !== filters.campaignId) return false;
    if (filters.provider && (s.carrier || 'browser') !== filters.provider) return false;
    return true;
  });

  const intelMap = new Map(intelligenceList.map((i) => [i.voiceSessionId, i]));
  const agentNameMap = new Map(agents.map((a) => [a.agentId, a.name]));
  const campaignNameMap = new Map(campaigns.map((c) => [c.campaignId, c.name]));
  const quotaCfg = getQuotaConfig();

  let attempted = 0;
  let connected = 0;
  let completed = 0;
  let failed = 0;
  let connectedDurationTotal = 0;
  let qualifiedCount = 0;
  let convertedCount = 0;
  let estimatedCostUsd = 0;
  const actualCostsByCurrency = {}; // { USD: 1.23, INR: 45.0 } — never merge or fabricate

  const sentimentDist = { positive: 0, negative: 0, neutral: 0, mixed: 0, unknown: 0 };
  const dispositionDist = {};
  const failureReasons = {};
  const dailyMap = new Map();
  const monthlyMap = new Map();
  const agentStats = new Map();
  const campaignStats = new Map();
  const providerStats = new Map();

  for (const s of filteredSessions) {
    attempted++;
    const isCompleted = s.callStatus === 'completed' || s.callStatus === 'ended';
    const isConnected = isCompleted || s.callStatus === 'in-progress' || Number(s.durationSeconds || 0) > 0;
    const isFailed = ['failed', 'busy', 'no-answer', 'canceled'].includes(s.callStatus);

    if (isConnected) {
      connected++;
      connectedDurationTotal += Number(s.durationSeconds || 0);
    }
    if (isCompleted) completed++;
    if (isFailed) {
      failed++;
      const reason = s.failureReason || s.callStatus || 'unknown';
      failureReasons[reason] = (failureReasons[reason] || 0) + 1;
    }

    const estUsd = Number(((Math.max(0, Number(s.durationSeconds || 0)) / 60) * quotaCfg.estimatedCostPerMinuteUsd).toFixed(6));
    estimatedCostUsd += estUsd;

    if (s.carrierCost && s.carrierCost.amount != null && Number.isFinite(Number(s.carrierCost.amount))) {
      const curr = String(s.carrierCost.currency || 'USD').toUpperCase();
      actualCostsByCurrency[curr] = Number(((actualCostsByCurrency[curr] || 0) + Number(s.carrierCost.amount)).toFixed(6));
    }

    const intel = intelMap.get(s.voiceSessionId);
    const sentiment = intel?.sentiment || 'unknown';
    sentimentDist[sentiment] = (sentimentDist[sentiment] || 0) + 1;

    const disp = intel?.disposition || 'inconclusive';
    dispositionDist[disp] = (dispositionDist[disp] || 0) + 1;
    if (disp === 'qualified') qualifiedCount++;
    if (disp === 'qualified' || disp === 'interested') convertedCount++;

    const day = String(s.createdAt || '').slice(0, 10);
    if (day) {
      const d = dailyMap.get(day) || { date: day, attempted: 0, connected: 0, completed: 0, durationSeconds: 0, estimatedCostUsd: 0 };
      d.attempted++;
      if (isConnected) d.connected++;
      if (isCompleted) d.completed++;
      d.durationSeconds += Number(s.durationSeconds || 0);
      d.estimatedCostUsd = Number((d.estimatedCostUsd + estUsd).toFixed(6));
      dailyMap.set(day, d);
    }

    const month = String(s.createdAt || '').slice(0, 7);
    if (month) {
      const m = monthlyMap.get(month) || { month, attempted: 0, connected: 0, completed: 0, durationSeconds: 0, estimatedCostUsd: 0 };
      m.attempted++;
      if (isConnected) m.connected++;
      if (isCompleted) m.completed++;
      m.durationSeconds += Number(s.durationSeconds || 0);
      m.estimatedCostUsd = Number((m.estimatedCostUsd + estUsd).toFixed(6));
      monthlyMap.set(month, m);
    }

    if (s.agentId) {
      const a = agentStats.get(s.agentId) || {
        agentId: s.agentId,
        name: agentNameMap.get(s.agentId) || s.agentId,
        attempted: 0,
        connected: 0,
        completed: 0,
        qualified: 0,
        durationSeconds: 0,
      };
      a.attempted++;
      if (isConnected) a.connected++;
      if (isCompleted) a.completed++;
      if (disp === 'qualified') a.qualified++;
      a.durationSeconds += Number(s.durationSeconds || 0);
      agentStats.set(s.agentId, a);
    }

    if (s.campaignId) {
      const c = campaignStats.get(s.campaignId) || {
        campaignId: s.campaignId,
        name: campaignNameMap.get(s.campaignId) || s.campaignId,
        attempted: 0,
        connected: 0,
        completed: 0,
        qualified: 0,
        estimatedCostUsd: 0,
      };
      c.attempted++;
      if (isConnected) c.connected++;
      if (isCompleted) c.completed++;
      if (disp === 'qualified') c.qualified++;
      c.estimatedCostUsd = Number((c.estimatedCostUsd + estUsd).toFixed(6));
      campaignStats.set(s.campaignId, c);
    }

    const prov = s.carrier || (s.direction === 'browser' ? 'browser' : 'unassigned');
    const p = providerStats.get(prov) || { provider: prov, attempted: 0, connected: 0, completed: 0, failed: 0 };
    p.attempted++;
    if (isConnected) p.connected++;
    if (isCompleted) p.completed++;
    if (isFailed) p.failed++;
    providerStats.set(prov, p);
  }

  estimatedCostUsd = Number(estimatedCostUsd.toFixed(6));
  const answerRate = attempted > 0 ? Number(((connected / attempted) * 100).toFixed(2)) : null;
  const completionRate = attempted > 0 ? Number(((completed / attempted) * 100).toFixed(2)) : null;
  const avgConnectedDurationSeconds = connected > 0 ? Math.round(connectedDurationTotal / connected) : null;
  const qualificationRate = connected > 0 ? Number(((qualifiedCount / connected) * 100).toFixed(2)) : null;
  const conversionRate = connected > 0 ? Number(((convertedCount / connected) * 100).toFixed(2)) : null;

  const actualCostPerConnectedCall = {};
  const actualCostPerQualifiedLead = {};
  for (const [curr, total] of Object.entries(actualCostsByCurrency)) {
    actualCostPerConnectedCall[curr] = connected > 0 ? Number((total / connected).toFixed(4)) : null;
    actualCostPerQualifiedLead[curr] = qualifiedCount > 0 ? Number((total / qualifiedCount).toFixed(4)) : null;
  }

  return {
    summary: {
      callsAttempted: attempted,
      callsConnected: connected,
      callsCompleted: completed,
      callsFailed: failed,
      answerRatePct: answerRate,
      completionRatePct: completionRate,
      avgConnectedDurationSeconds,
      qualifiedLeads: qualifiedCount,
      qualificationRatePct: qualificationRate,
      conversionRatePct: conversionRate,
    },
    costs: {
      estimated: {
        currency: 'USD',
        total: estimatedCostUsd,
        costPerConnectedCall: connected > 0 ? Number((estimatedCostUsd / connected).toFixed(4)) : null,
        costPerQualifiedLead: qualifiedCount > 0 ? Number((estimatedCostUsd / qualifiedCount).toFixed(4)) : null,
      },
      actualByCurrency: actualCostsByCurrency,
      actualCostPerConnectedCallByCurrency: actualCostPerConnectedCall,
      actualCostPerQualifiedLeadByCurrency: actualCostPerQualifiedLead,
      hasActualCarrierCosts: Object.keys(actualCostsByCurrency).length > 0,
    },
    sentimentDistribution: sentimentDist,
    dispositionDistribution: dispositionDist,
    failureReasons: Object.entries(failureReasons)
      .map(([reason, count]) => ({ reason, count }))
      .sort((a, b) => b.count - a.count),
    agentPerformance: Array.from(agentStats.values()),
    campaignPerformance: Array.from(campaignStats.values()),
    providerPerformance: Array.from(providerStats.values()),
    dailyUsage: Array.from(dailyMap.values()).sort((a, b) => a.date.localeCompare(b.date)),
    monthlyUsage: Array.from(monthlyMap.values()).sort((a, b) => a.month.localeCompare(b.month)),
  };
}

module.exports = {
  computeAnalytics,
};

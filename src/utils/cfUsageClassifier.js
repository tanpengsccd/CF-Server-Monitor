export const DURABLE_OBJECTS_WEBSOCKET_MESSAGE_BILLING_RATIO = 20;

function toUsageNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : 0;
}

function isDurableObjectsHibernationInvocationType(value) {
  const type = String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
  if (!type) return false;
  return type.includes('hibernation') || (type.includes('websocket') && type.includes('message'));
}

function estimateDurableObjectsWebSocketBillableRequests(messages) {
  const count = toUsageNumber(messages);
  if (count <= 0) return 0;
  return Math.ceil(count / DURABLE_OBJECTS_WEBSOCKET_MESSAGE_BILLING_RATIO);
}

export function estimateDurableObjectsBillableRequests(breakdown = {}) {
  if (breakdown === null || typeof breakdown !== 'object') {
    return estimateDurableObjectsWebSocketBillableRequests(breakdown);
  }

  if (breakdown.estimated?.high !== undefined) return breakdown.estimated.high;
  const httpRequests = toUsageNumber(breakdown.httpRequests);
  const hibernationWakeups = toUsageNumber(breakdown.hibernationWakeups);
  const inboundWebSocketMessages = toUsageNumber(breakdown.inboundWebSocketMessages);

  return Math.ceil(httpRequests) +
    Math.ceil(hibernationWakeups) +
    estimateDurableObjectsWebSocketBillableRequests(inboundWebSocketMessages);
}

// Keep the legacy raw counters. Only explicit message types move into the
// inbound pool. Generic hibernation events cannot prove a business message.
function classifyInvocation(type) {
  const key = type.toLowerCase().replace(/[^a-z0-9]+/g, '');
  if (/^(?:fetch|http|httprequest|rpc|rpccall|alarm|websocketupgrade|websockethandshake)$/.test(key)) return 'requests';
  if (/^(?:websocket|ws|hibernation).*(?:ping|pong|outbound|sent)/.test(key)) return 'free';
  if (/^(?:websocket|ws|hibernation).*message(?:s|received)?$/.test(key)) return 'messages';
  return 'unknown';
}

export function summarizeDurableObjectsUsage(invocationGroups = [], periodicGroups = []) {
  const summary = {
    httpRequests: 0,
    hibernationWakeups: 0,
    inboundWebSocketMessages: 0,
    outboundWebSocketMessages: 0,
    rawRequests: 0,
    billableRequests: 0
  };

  const raw = { byType: [], requests: 0, messages: 0, free: 0, unknown: 0 };
  for (const group of invocationGroups || []) {
    const requests = toUsageNumber(group?.sum?.requests);
    const type = String(group?.dimensions?.type ?? '');
    const category = classifyInvocation(type);
    raw.byType.push({ type, requests, category });
    raw[category] += requests;
    summary.rawRequests += requests;
    if (isDurableObjectsHibernationInvocationType(group?.dimensions?.type)) {
      summary.hibernationWakeups += requests;
    } else {
      summary.httpRequests += requests;
    }
  }

  for (const group of periodicGroups || []) {
    summary.inboundWebSocketMessages += toUsageNumber(group?.sum?.inboundWebsocketMsgCount);
    summary.outboundWebSocketMessages += toUsageNumber(group?.sum?.outboundWebsocketMsgCount);
  }

  // Periodic covers non-hibernating inbound frames. Hibernating frames
  // appear in invocation groups. Round once after combining both sources.
  raw.invocations = summary.rawRequests;
  raw.inboundWebSocketMessages = summary.inboundWebSocketMessages;
  raw.outboundWebSocketMessages = summary.outboundWebSocketMessages;
  const messageRequests = estimateDurableObjectsWebSocketBillableRequests(raw.messages + raw.inboundWebSocketMessages);
  const low = Math.ceil(raw.requests) + messageRequests;
  const high = low + Math.ceil(raw.unknown);
  summary.raw = raw;
  summary.estimated = { low, high, messageRequests };
  summary.billableRequests = high;
  return summary;
}

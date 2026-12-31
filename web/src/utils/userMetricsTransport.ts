// A page of user IDs can exceed the proxy's request line limit after URL encoding.
// Only these two queries accept POST. Keep GET working for older clients.
export const isUserMetricsQuery = (path: unknown) =>
  path === "users.metrics" || path === "users.metricsFromEvents";

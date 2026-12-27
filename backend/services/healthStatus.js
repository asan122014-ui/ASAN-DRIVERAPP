export function getHealthStatus(databaseReadyState, { captainMaintenance = false } = {}) {
  const databaseReady = databaseReadyState === 1;

  return {
    httpStatus: databaseReady ? 200 : 503,
    body: {
      success: databaseReady,
      status: databaseReady ? "OK" : "DEGRADED",
      database: databaseReady ? "connected" : "disconnected",
      ...(captainMaintenance === true ? { captainMaintenance: true } : {}),
      time: new Date(),
    },
  };
}

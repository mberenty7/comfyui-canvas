// Live sync: every store change (graph edits, asset/tracker updates, runs,
// outputs) is broadcast to connected browsers over a WebSocket at /ws, so the
// canvas shows agent edits and run progress as they happen.
//
// Messages: { type: 'change', kind: 'graph'|'asset'|'project'|'run'|'outputs',
//             projectId, assetId?, graphId?, version?, runId?, status?, op, by? }
// `by` is the X-Client-Id of the browser tab that made a save, so a tab can
// ignore the echo of its own changes.

const { WebSocketServer } = require('ws');

function attachLiveSync(httpServer, events, { allowed } = {}) {
  // Same rule as HTTP: only pages served from this machine may connect.
  const wss = new WebSocketServer({ server: httpServer, path: '/ws', verifyClient: allowed ? (info) => allowed(info.req.headers).ok : undefined });
  // Listen errors (e.g. port in use) are reported by the HTTP server's own handler.
  wss.on('error', () => {});

  const broadcast = (msg) => {
    const data = JSON.stringify(msg);
    for (const client of wss.clients) if (client.readyState === 1) client.send(data);
  };
  events.on('change', (e) => broadcast({ type: 'change', ...e }));

  // Drop dead connections (laptops sleeping, tabs killed).
  const timer = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.isAlive === false) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
  }, 30000);
  wss.on('connection', (ws) => {
    ws.isAlive = true;
    ws.on('pong', () => {
      ws.isAlive = true;
    });
    ws.send(JSON.stringify({ type: 'hello' }));
  });
  wss.on('close', () => clearInterval(timer));
  return wss;
}

module.exports = { attachLiveSync };

import { createApp } from './app.js';
import { getAuthMode } from './services/actorContext.js';
import { getEncryptionStatus } from './services/cryptoService.js';
import { startScheduler, stopScheduler } from './services/triggerEngine.js';

const PORT = Number(process.env.PORT ?? 4100);
const HOST = process.env.HOST ?? '0.0.0.0';

const { app, db } = createApp();

const server = app.listen(PORT, HOST, () => {
  startScheduler(db, 60_000);
  const settings = db.getPublicSettings();
  const counts = db.getCounts();
  const enc = getEncryptionStatus();
  console.log('');
  console.log('┌──────────────────────────────────────────────────────────────┐');
  console.log('│  Echoform Universal AI Agent Control Plane v3.0              │');
  console.log('│  Capture • Workforce • MCP • RAG • Governance • Sandbox      │');
  console.log('└──────────────────────────────────────────────────────────────┘');
  console.log(`  Listening  : http://${HOST}:${PORT}`);
  console.log(`  Database   : ${db.dbPath}`);
  console.log(`  Uploads    : ${db.uploadsDir}`);
  console.log(`  Security   : ${enc.algorithm} (${enc.keySource}) | Auth: ${getAuthMode()}`);
  console.log(`  Provider   : ${settings.activeProvider} (${settings.privacyMode})`);
  console.log(`  Scheduler  : Active (60s cron tick + HMAC-SHA256 webhooks)`);
  console.log(
    `  Inventory  : ${counts.sessionCount} session(s), ${counts.agentCount} agent(s), ${counts.connectorCount} connector(s), ${counts.pendingApprovalCount} pending approval(s)`
  );
  console.log('');
});

function shutdown(signal: string): void {
  console.log(`\n[Echoform] Received ${signal}, shutting down cleanly...`);
  stopScheduler();
  server.close(() => {
    try {
      db.close();
    } catch {
      // ignore close errors
    }
    process.exit(0);
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

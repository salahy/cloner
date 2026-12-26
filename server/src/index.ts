import { createApp } from './app.js';
import { getAuthMode } from './services/actorContext.js';
import { getEncryptionStatus } from './services/cryptoService.js';
import { disconnectSharedRedisStore } from './services/redisStore.js';
import { startScheduler, stopScheduler } from './services/triggerEngine.js';

const PORT = Number(process.env.PORT ?? 4100);
const HOST = process.env.HOST?.trim() || '127.0.0.1';
const SHUTDOWN_FORCE_EXIT_MS = 10_000;

const { app, db } = await createApp();
const settings = await db.getPublicSettings();
const counts = await db.getCounts();

const server = app.listen(PORT, HOST, () => {
  startScheduler(db, 60_000);
  const enc = getEncryptionStatus();
  const authMode = getAuthMode();

  console.log('');
  console.log('┌──────────────────────────────────────────────────────────────┐');
  console.log('│  Echoform Universal AI Agent Control Plane v3.0              │');
  console.log('│  Capture • Workforce • MCP • RAG • Governance • Sandbox      │');
  console.log('└──────────────────────────────────────────────────────────────┘');
  console.log(`  Listening  : http://${HOST}:${PORT}`);
  console.log(`  Database   : [${db.dialect}] ${db.dbPath}`);
  console.log(`  Uploads    : ${db.uploadsDir}`);
  console.log(`  Security   : ${enc.algorithm} (${enc.keySource}) | Auth: ${authMode}`);
  console.log(`  Provider   : ${settings.activeProvider} (${settings.privacyMode})`);
  console.log(`  Scheduler  : Active (60s cron tick + HMAC-SHA256 webhooks)`);
  console.log(
    `  Inventory  : ${counts.sessionCount} session(s), ${counts.agentCount} agent(s), ${counts.connectorCount} connector(s), ${counts.pendingApprovalCount} pending approval(s)`
  );
  console.log('');
  console.log(
    JSON.stringify({
      level: 'info',
      type: 'server_started',
      ts: new Date().toISOString(),
      host: HOST,
      port: PORT,
      authMode,
      databaseDialect: db.dialect,
      encryptionAlgorithm: enc.algorithm,
      keySource: enc.keySource,
    })
  );
});

let shuttingDown = false;

function shutdown(signal: string, exitCode = 0): void {
  if (shuttingDown) return;
  shuttingDown = true;

  console.log(
    JSON.stringify({
      level: exitCode === 0 ? 'info' : 'error',
      type: 'server_shutdown_started',
      ts: new Date().toISOString(),
      signal,
    })
  );

  const forceTimer = setTimeout(() => {
    console.error(
      JSON.stringify({
        level: 'error',
        type: 'server_shutdown_forced',
        ts: new Date().toISOString(),
        signal,
        timeoutMs: SHUTDOWN_FORCE_EXIT_MS,
      })
    );
    void db.close().catch(() => undefined).finally(() => {
      process.exit(1);
    });
  }, SHUTDOWN_FORCE_EXIT_MS);
  forceTimer.unref();

  stopScheduler();
  server.close(() => {
    clearTimeout(forceTimer);
    void (async () => {
      try {
        await disconnectSharedRedisStore();
      } catch {
        // ignore redis disconnect errors
      }
      try {
        await db.close();
      } catch {
        // ignore close errors
      }
      process.exit(exitCode);
    })();
  });
}

process.on('SIGINT', () => shutdown('SIGINT', 0));
process.on('SIGTERM', () => shutdown('SIGTERM', 0));

process.on('unhandledRejection', (reason) => {
  console.error(
    JSON.stringify({
      level: 'error',
      type: 'unhandled_rejection',
      ts: new Date().toISOString(),
      message: reason instanceof Error ? reason.message : String(reason),
    })
  );
});

process.on('uncaughtException', (err) => {
  console.error(
    JSON.stringify({
      level: 'error',
      type: 'uncaught_exception',
      ts: new Date().toISOString(),
      message: err instanceof Error ? err.message : String(err),
    })
  );
  shutdown('uncaughtException', 1);
});

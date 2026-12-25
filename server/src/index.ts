import { createApp } from './app.js';

const PORT = Number(process.env.PORT ?? 4100);
const HOST = process.env.HOST ?? '0.0.0.0';

const { app, db } = createApp();

const server = app.listen(PORT, HOST, () => {
  const settings = db.getPublicSettings();
  const counts = db.getCounts();
  console.log('');
  console.log('┌──────────────────────────────────────────────────────────┐');
  console.log('│  Cloner — Multimodal Workflow-to-Agent Studio Server     │');
  console.log('└──────────────────────────────────────────────────────────┘');
  console.log(`  Listening : http://${HOST}:${PORT}`);
  console.log(`  Database  : ${db.dbPath}`);
  console.log(`  Uploads   : ${db.uploadsDir}`);
  console.log(`  Provider  : ${settings.activeProvider} (${settings.privacyMode})`);
  console.log(`  Records   : ${counts.sessionCount} session(s), ${counts.agentCount} agent(s)`);
  console.log('');
});

function shutdown(signal: string): void {
  console.log(`\n[Cloner] Received ${signal}, shutting down cleanly...`);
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

import { loadConfig } from './config.js';
import { startSignalingServer } from './server.js';

/**
 * Main entrypoint for the Remote D2D signaling & TURN credential server.
 */
async function main(): Promise<void> {
  const config = loadConfig();
  const running = await startSignalingServer(config);
  const scheme = config.tlsEnabled ? 'https/wss' : 'http/ws';

  console.log(
    `[signaling] Listening on ${scheme}://${config.host}:${running.port} (TURN host: ${config.turnPublicHost}:${config.turnPort})`
  );

  const shutdown = async (signal: string): Promise<void> => {
    console.log(`[signaling] Received ${signal}, shutting down gracefully...`);
    await running.close();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((error) => {
  console.error('[signaling] Fatal startup error:', error);
  process.exit(1);
});

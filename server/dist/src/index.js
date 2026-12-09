"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const config_js_1 = require("./config.js");
const server_js_1 = require("./server.js");
/**
 * Main entrypoint for the Remote D2D signaling & TURN credential server.
 */
async function main() {
    const config = (0, config_js_1.loadConfig)();
    const running = await (0, server_js_1.startSignalingServer)(config);
    const scheme = config.tlsEnabled ? 'https/wss' : 'http/ws';
    console.log(`[signaling] Listening on ${scheme}://${config.host}:${running.port} (TURN host: ${config.turnPublicHost}:${config.turnPort})`);
    const shutdown = async (signal) => {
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
//# sourceMappingURL=index.js.map
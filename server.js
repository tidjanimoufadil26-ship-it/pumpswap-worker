import { createServer } from "http";
import { WebSocketServer, WebSocket } from "ws";
import { Connection } from "@solana/web3.js";
import { decodeToken } from "./decoder.js";

// ─── CONFIG ────────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3000;

// Public Solana RPC with WebSocket support
const RPC_WS  = process.env.RPC_WS  || "wss://api.mainnet-beta.solana.com";
const RPC_HTTP = process.env.RPC_HTTP || "https://api.mainnet-beta.solana.com";

// PumpSwap AMM program ID (PumpFun's AMM)
const PUMPSWAP_PROGRAM_ID = "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA";

// Debounce set — avoid processing same mint twice in short window
const seenMints = new Set();

// ─── HTTP SERVER (keeps Render alive + health check) ────────────────────────
const httpServer = createServer((req, res) => {
  if (req.url === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: "ok", clients: wss.clients.size }));
    return;
  }
  res.writeHead(200, { "Content-Type": "text/plain" });
  res.end("PumpSwap Worker — OK");
});

// ─── WEBSOCKET SERVER ────────────────────────────────────────────────────────
const wss = new WebSocketServer({ server: httpServer });

wss.on("connection", (ws, req) => {
  const ip = req.socket.remoteAddress;
  console.log(`[ws] Client connecté : ${ip} | total: ${wss.clients.size}`);

  ws.on("close", () => {
    console.log(`[ws] Client déconnecté | total: ${wss.clients.size}`);
  });

  ws.on("error", (err) => {
    console.error("[ws] Erreur client:", err.message);
  });

  // Ping/pong keepalive pour le client
  ws.isAlive = true;
  ws.on("pong", () => { ws.isAlive = true; });
});

// Ping tous les clients toutes les 30s
const pingInterval = setInterval(() => {
  wss.clients.forEach((ws) => {
    if (!ws.isAlive) return ws.terminate();
    ws.isAlive = false;
    ws.ping();
  });
}, 30_000);

wss.on("close", () => clearInterval(pingInterval));

/**
 * Broadcast un objet JSON à tous les clients connectés
 */
function broadcast(data) {
  const payload = JSON.stringify(data);
  wss.clients.forEach((ws) => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(payload);
    }
  });
}

// ─── SOLANA LOGS SUBSCRIBE ───────────────────────────────────────────────────
const solana = new Connection(RPC_HTTP, {
  wsEndpoint: RPC_WS,
  commitment: "confirmed",
});

let subscriptionId = null;

async function startListener() {
  console.log("[solana] Connexion à logsSubscribe...");

  try {
    subscriptionId = solana.onLogs(
      { mentions: [PUMPSWAP_PROGRAM_ID] },
      async ({ logs, err, signature }) => {
        if (err) return;

        // On cherche la création d'un nouveau pool/token
        const isNewPool = logs.some(
          (log) =>
            log.includes("InitializePool") ||
            log.includes("initialize_pool") ||
            log.includes("Create") && log.includes("Pool")
        );

        if (!isNewPool) return;

        console.log(`[solana] Nouveau pool détecté — sig: ${signature}`);

        // Extraire le mint depuis les logs
        const mintAddress = extractMintFromLogs(logs, signature);
        if (!mintAddress) {
          console.warn("[solana] Mint introuvable dans les logs");
          return;
        }

        // Déduplication
        if (seenMints.has(mintAddress)) return;
        seenMints.add(mintAddress);
        setTimeout(() => seenMints.delete(mintAddress), 60_000);

        // Décoder les infos du token
        const tokenInfo = await decodeToken(mintAddress);
        if (!tokenInfo) {
          console.warn("[solana] Décodage échoué pour", mintAddress);
          return;
        }

        console.log(`[token] ${tokenInfo.symbol} | MCAP: $${tokenInfo.mcapUSD}`);
        broadcast({ type: "new_token", data: tokenInfo });
      },
      "confirmed"
    );

    console.log(`[solana] Abonné — subscriptionId: ${subscriptionId}`);
  } catch (err) {
    console.error("[solana] Erreur logsSubscribe:", err.message);
    console.log("[solana] Reconnexion dans 10s...");
    setTimeout(startListener, 10_000);
  }
}

/**
 * Extrait le mint address depuis les logs de la transaction
 * Les logs PumpSwap contiennent souvent "mint: <address>"
 */
function extractMintFromLogs(logs, signature) {
  for (const log of logs) {
    // Pattern 1 : "mint: <base58>"
    const m1 = log.match(/mint[:\s]+([1-9A-HJ-NP-Za-km-z]{32,44})/i);
    if (m1) return m1[1];

    // Pattern 2 : "token_mint: <base58>"
    const m2 = log.match(/token_mint[:\s]+([1-9A-HJ-NP-Za-km-z]{32,44})/i);
    if (m2) return m2[1];
  }

  // Fallback : récupérer la transaction pour extraire le mint
  // (traitement async géré en dehors pour ne pas bloquer)
  fetchMintFromTransaction(signature).then((mint) => {
    if (mint && !seenMints.has(mint)) {
      seenMints.add(mint);
      decodeToken(mint).then((info) => {
        if (info) {
          console.log(`[token/fallback] ${info.symbol} | MCAP: $${info.mcapUSD}`);
          broadcast({ type: "new_token", data: info });
        }
      });
    }
  });

  return null;
}

/**
 * Fallback : parse la transaction pour trouver le mint créé
 */
async function fetchMintFromTransaction(signature) {
  try {
    const tx = await solana.getParsedTransaction(signature, {
      maxSupportedTransactionVersion: 0,
    });
    if (!tx) return null;

    // Cherche les nouveaux comptes token créés
    const postTokenBalances = tx.meta?.postTokenBalances || [];
    for (const tb of postTokenBalances) {
      if (tb.uiTokenAmount?.decimals !== undefined) {
        return tb.mint;
      }
    }
    return null;
  } catch {
    return null;
  }
}

// ─── DÉMARRAGE ───────────────────────────────────────────────────────────────
httpServer.listen(PORT, () => {
  console.log(`[server] HTTP + WS démarré sur le port ${PORT}`);
  startListener();
});

// Gestion propre de l'arrêt
process.on("SIGTERM", async () => {
  console.log("[server] SIGTERM reçu — arrêt propre...");
  if (subscriptionId !== null) {
    await solana.removeOnLogsListener(subscriptionId);
  }
  httpServer.close();
  process.exit(0);
});

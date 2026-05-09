/**
 * Minimal MCP server demonstrating @powforge/mcp-l402-gate.
 *
 * Exposes one tool, bitcoin_data, that fetches the current BTC/USD spot
 * price and recommended mempool fees from mempool.space. Each call is
 * gated by an L402 invoice plus a Depth-of-Identity score check.
 *
 *   1. First call without auth -> 402 with macaroon + bolt11 invoice
 *   2. Caller pays the invoice and retries with
 *        Authorization: L402 <macaroon>:<preimage>
 *        X-Caller-Pubkey:  <hex pubkey>
 *   3. Gate verifies payment + looks up score on the DoI oracle
 *   4. If score >= MIN_SCORE the tool body runs and returns price + fees
 */

'use strict';

const express = require('express');
const { mcpL402Middleware, mcpL402Tool, VERSION } = require('@powforge/mcp-l402-gate');

const PORT = Number(process.env.PORT || 3100);
const MIN_SCORE = Number(process.env.MIN_SCORE || 0);
const SATS_AMOUNT = Number(process.env.SATS_AMOUNT || 1);
const ORACLE_URL = process.env.ORACLE_URL || 'https://identity.powforge.dev';

function requireEnv(name) {
  const v = process.env[name];
  if (!v) {
    console.error(`Missing required env: ${name}. See .env.example.`);
    process.exit(1);
  }
  return v;
}

const gateConfig = {
  secret: requireEnv('GATE_HMAC_SECRET'),
  lnbitsUrl: requireEnv('LNBITS_URL'),
  lnbitsApiKey: requireEnv('LNBITS_INVOICE_KEY'),
  satsAmount: SATS_AMOUNT,
  minScore: MIN_SCORE,
  oracleUrl: ORACLE_URL,
  failClosed: true,
};

const app = express();
app.use(express.json());

async function fetchBitcoinData() {
  const [priceRes, feeRes] = await Promise.all([
    fetch('https://mempool.space/api/v1/prices'),
    fetch('https://mempool.space/api/v1/fees/recommended'),
  ]);
  if (!priceRes.ok || !feeRes.ok) {
    throw new Error(`mempool.space unreachable (price=${priceRes.status} fees=${feeRes.status})`);
  }
  const price = await priceRes.json();
  const fees = await feeRes.json();
  return {
    price_usd: price.USD,
    fees_sat_per_vb: fees,
    fetched_at: new Date().toISOString(),
    source: 'mempool.space',
  };
}

// Gated tool endpoint
app.post('/tools/bitcoin_data', mcpL402Middleware(gateConfig), async (req, res) => {
  try {
    const data = await fetchBitcoinData();
    res.json({
      result: data,
      gate: { doi_score: req.doiScore, l402: req.l402Token },
    });
  } catch (err) {
    res.status(502).json({ error: 'upstream_unavailable', detail: String(err.message || err) });
  }
});

// MCP-style manifest so clients know what is on offer
const toolSpec = mcpL402Tool(gateConfig, {
  name: 'bitcoin_data',
  description: `Get current BTC/USD price and mempool fee estimates from mempool.space. Costs ${SATS_AMOUNT} sat per call. Requires DoI score >= ${MIN_SCORE}.`,
  inputSchema: {
    type: 'object',
    properties: {
      pubkey: { type: 'string', description: 'caller nostr pubkey' },
      auth: {
        type: 'object',
        properties: {
          macaroon: { type: 'string' },
          preimage: { type: 'string' },
        },
      },
    },
    required: ['pubkey'],
  },
}, async () => fetchBitcoinData());

app.get('/manifest.json', (_req, res) => {
  res.json({
    name: 'bitcoin-data-mcp',
    version: '0.1.0',
    description: 'Lightning-gated MCP demo: BTC price + mempool fees, scored by DoI.',
    gate_package: '@powforge/mcp-l402-gate',
    gate_version: VERSION,
    tools: [{
      name: toolSpec.name,
      description: toolSpec.description,
      inputSchema: toolSpec.inputSchema,
    }],
    docs: 'https://powforge.dev/mcp',
  });
});

app.get('/healthz', (_req, res) => res.json({ ok: true, version: VERSION }));

app.listen(PORT, () => {
  console.log(`mcp-l402-gate-example listening on :${PORT}`);
  console.log(`  manifest: http://localhost:${PORT}/manifest.json`);
  console.log(`  tool:     POST http://localhost:${PORT}/tools/bitcoin_data`);
  console.log(`  oracle:   ${ORACLE_URL}`);
  console.log(`  price:    ${SATS_AMOUNT} sat/call, min DoI score ${MIN_SCORE}`);
});

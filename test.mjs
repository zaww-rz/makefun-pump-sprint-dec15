// Offline protocol tests: drive main.ts with synthetic hello/batch lines and
// assert one well-formed reply per batch, caps respected, deterministic.
import { spawn } from 'node:child_process';
import assert from 'node:assert';

const MINT = 'So11111111111111111111111111111111111111112';
const hello = {
  type: 'hello',
  protocol: 'agent-fun/replay/v2',
  seed: '42',
  universe: {
    program: '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P',
    quote: 'SOL',
    mayhem: 'excluded',
    exclude_cashback: true,
    sample: { hash: 'sha256', modulus: 16, residue: 15 },
  },
  capital: { lamports: '10000000000' },
  caps: {
    max_open_positions: 5,
    max_order_bps_of_real_reserve: 100,
    max_orders_per_batch: 16,
    shorts: false,
    leverage: false,
  },
  latency_slots: 2,
  fees: {
    protocol_bps_fallback: 95,
    creator_bps_fallback: 30,
    base_fee_lamports: '5000',
    priority_fee_lamports: '100000',
    failed_tx_bps: 200,
  },
};

function trade(slot, user, solLamports, realReserve) {
  return {
    event: 'TradeEvent',
    slot,
    signature: 'sig' + slot + user,
    block_time: 1793588943 + slot,
    chain_seq: slot,
    mint: MINT,
    sol_amount: String(solLamports),
    token_amount: '1000000',
    is_buy: true,
    user,
    timestamp: String(1793588943 + slot),
    virtual_sol_reserves: String(30_000_000_000 + realReserve),
    virtual_token_reserves: '900000000000000',
    real_sol_reserves: String(realReserve),
    real_token_reserves: '700000000000000',
    virtual_quote_reserves: String(30_000_000_000 + realReserve),
    real_quote_reserves: String(realReserve),
    quote_amount: String(solLamports),
  };
}

async function runOnce() {
  const proc = spawn('node', ['main.ts'], { stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  proc.stdout.on('data', (d) => (out += d));
  proc.stderr.on('data', (d) => (err += d));
  const account = { cash_lamports: '10000000000', positions: [] };
  const lines = [JSON.stringify(hello)];
  // Empty batch: expect an empty reply.
  lines.push(JSON.stringify({ type: 'batch', seq: 0, slot: 100, events: [], marks: [], fills: [], account }));
  // Broad inflow into a 5 SOL-reserve curve: 14 buyers x 0.3 SOL.
  const events = [];
  for (let i = 0; i < 14; i += 1) {
    events.push(trade(101, 'buyer' + i + 'xxxxxxxxxxxxxxxxxxxxxxxxxxxx', 300_000_000, 5_000_000_000));
  }
  lines.push(JSON.stringify({ type: 'batch', seq: 1, slot: 101, events, marks: [], fills: [], account }));
  lines.push(JSON.stringify({ type: 'done', seq: 2, reason: 'end_of_data', account }));
  proc.stdin.end(lines.join('\n') + '\n');
  const code = await new Promise((resolve) => proc.on('close', resolve));
  assert.strictEqual(code, 0, 'bot exited ' + code + ': ' + err);
  return out.trim().split('\n').map((l) => JSON.parse(l));
}

const replies = await runOnce();
assert.strictEqual(replies.length, 2, 'one reply per batch');
assert.strictEqual(replies[0].seq, 0);
assert.deepStrictEqual(replies[0].orders, [], 'empty batch -> no orders');
assert.strictEqual(replies[1].seq, 1);
assert.ok(replies[1].orders.length >= 1, 'strong inflow -> at least one buy');
for (const o of replies[1].orders) {
  assert.strictEqual(o.side, 'buy');
  // Size cap: 1% of the 5 SOL real reserve = 0.05 SOL.
  assert.ok(BigInt(o.quote_lamports) <= 50_000_000n, 'buy within size cap');
  assert.ok(BigInt(o.quote_lamports) >= 10_000_000n, 'buy at least guardrail size');
}
const again = await runOnce();
assert.deepStrictEqual(again, replies, 'deterministic: identical replies');
console.log('test.mjs: all protocol tests passed');

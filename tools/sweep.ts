// Dev-only sweep tool: runs the strategy in-process against the REAL house
// replay engine (harness-src/sim/engine.ts) for a list of parameter sets,
// on the full 24h dev window and on each 6h slice. The bot never imports
// this file. Usage: node tools/sweep.ts <kitDir> [preset...]
// Presets are JSON overrides, e.g. '{"stakeSol":0.1}'. With no presets, runs
// the built-in coordinate grid around DEFAULT_PARAMS.
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { ReplayEngine, filterUniverse, type ReplayDataset } from '/tmp/harness-src/sim/engine.ts';
import { BotState } from '../vendor/makefun-bot.ts';
import { DEFAULT_PARAMS, makeBot, type Params } from '../strategy.ts';

const SOL = 1_000_000_000n;
const T0 = 1793588943;
const SLICES: [number, number][] = [0, 1, 2, 3].map((i) => [T0 + i * 21600, T0 + (i + 1) * 21600]);

function phaseSeed(competitionKey: string, phaseKey: string, datasetSha256: string | null): string {
  const h = createHash('sha256').update(`agent-fun/seed/v1\0${competitionKey}\0${phaseKey}\0${datasetSha256 ?? ''}`).digest('hex');
  return BigInt(`0x${h.slice(0, 16)}`).toString();
}

function loadKit(kit: string) {
  const manifest = JSON.parse(readFileSync(`${kit}/dataset/manifest.json`, 'utf8'));
  const kitJson = JSON.parse(readFileSync(`${kit}/kit.json`, 'utf8'));
  const events: any[] = [];
  for (const f of manifest.files) {
    const raw = gunzipSync(readFileSync(`${kit}/dataset/${f.path}`)).toString('utf8');
    for (const line of raw.split('\n')) if (line.length > 0) events.push(JSON.parse(line));
  }
  return { manifest, kitJson, events };
}

function helloFor(seed: string): any {
  return {
    type: 'hello',
    protocol: 'agent-fun/replay/v2',
    seed,
    universe: {
      program: '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P',
      quote: 'SOL',
      mayhem: 'excluded',
      exclude_cashback: true,
      sample: { hash: 'sha256', modulus: 16, residue: 15 },
    },
    capital: { lamports: '10000000000' },
    caps: { max_open_positions: 5, max_order_bps_of_real_reserve: 100, max_orders_per_batch: 16, shorts: false, leverage: false },
    latency_slots: 2,
    fees: { protocol_bps_fallback: 95, creator_bps_fallback: 30, base_fee_lamports: '5000', priority_fee_lamports: '100000', failed_tx_bps: 200 },
  };
}

interface Light {
  net: number; // SOL
  fills: number;
  mints: number;
  counted: number;
  wins: number;
  trips: number;
  dd: number;
  rejected: number;
  failed: number;
}

function runBotInProcess(dataset: ReplayDataset, hello: any, params: Params): Light {
  const bot = makeBot(params);
  const state = new BotState(hello);
  const engine = new ReplayEngine(dataset, hello);
  for (let b = engine.nextBatch(); b !== null; b = engine.nextBatch()) {
    state.applyBatch(b);
    const orders = state.toOrders(bot.onBatch(state, b));
    state.recordOrders(orders);
    engine.submit({ type: 'reply', seq: b.seq, orders });
  }
  const { run } = engine.finish();
  if (run.aborted !== null) throw new Error(`aborted: ${run.aborted}`);
  const net = Number(BigInt(run.final_account.cash_lamports) - BigInt(run.start_lamports)) / 1e9;
  let fills = 0;
  let rejected = 0;
  let failed = 0;
  const mints = new Set<string>();
  for (const f of run.resolutions) {
    if (f.kind !== 'order') continue;
    if (f.status === 'rejected') rejected++;
    if (f.status === 'failed') failed++;
    if (f.status === 'filled') {
      fills++;
      mints.add(f.mint);
    }
  }
  const counted = new Set(run.round_trips.filter((t) => BigInt(t.bought_lamports) >= 10_000_000n).map((t) => t.mint)).size;
  const wins = run.round_trips.filter((t) => BigInt(t.pnl_lamports) > 0n).length;
  let peak = BigInt(run.start_lamports);
  let dd = 0;
  for (const p of run.equity) {
    const e = BigInt(p.equity_lamports);
    if (e > peak) peak = e;
    const d = Number(peak - e) / Number(peak);
    if (d > dd) dd = d;
  }
  return { net, fills, mints: mints.size, counted, wins, trips: run.round_trips.length, dd, rejected, failed };
}

function sliceDataset(all: any[], manifest: any, kitJson: any, from: number | null, to: number | null): ReplayDataset {
  let events = all;
  if (from !== null) events = events.filter((e) => e.block_time >= from);
  if (to !== null) events = events.filter((e) => e.block_time < to);
  const universe = filterUniverse(
    events,
    { hash: 'sha256', modulus: manifest.universe.sample.modulus, residue: manifest.universe.sample.residue },
    manifest.excluded_mints ?? [],
  );
  const sha = from === null && to === null
    ? kitJson.dataset_sha256
    : createHash('sha256').update(`slice:${from ?? ''}:${to ?? ''}:${kitJson.dataset_sha256}`).digest('hex');
  return {
    sha256: sha,
    events: universe,
    excluded_mints: manifest.excluded_mints ?? [],
    end_slot: universe.length > 0 ? universe[universe.length - 1].slot : manifest.window.end_slot,
  };
}

async function main() {
  const kit = process.argv[2];
  const presetArgs = process.argv.slice(3);
  const { manifest, kitJson, events } = loadKit(kit);
  const seed = phaseSeed(kitJson.bundle_sha256, 'dev', kitJson.dataset_sha256);
  const hello = helloFor(seed);

  const presets: { name: string; params: Params }[] = [];
  if (presetArgs.length > 0) {
    for (const a of presetArgs) presets.push({ name: a, params: { ...DEFAULT_PARAMS, ...JSON.parse(a) } });
  } else {
    const grid: [string, Partial<Params>][] = [
      ['defaults', {}],
      ['stake0.10', { stakeSol: 0.1 }],
      ['stake0.15', { stakeSol: 0.15 }],
      ['tp1_0.15_frac0.5', { tp1: 0.15, tp1Frac: 0.5 }],
      ['tp1_0.08_frac0.5', { tp1: 0.08, tp1Frac: 0.5 }],
      ['tpFull0.60', { tpFull: 0.6 }],
      ['stop-0.10', { stopLoss: -0.1 }],
      ['stop-0.20', { stopLoss: -0.2 }],
      ['runUpHi1.30', { runUpHi: 1.3 }],
      ['runUpHi1.60', { runUpHi: 1.6 }],
      ['maxHold400', { maxHold: 400 }],
      ['maxHold150', { maxHold: 150 }],
      ['trail-0.08_arm0.10', { trailPct: -0.08, trailArm: 0.1 }],
      ['ride60', { rideRqSol: 60 }],
      ['strictEntry', { minNetSol: 1.5, minBuyers: 6 }],
      ['fadeFast', { fadeNetSol: 1, fadeWindow: 20 }],
      ['tp1frac0.5', { tp1Frac: 0.5 }],
    ];
    for (const [name, over] of grid) presets.push({ name, params: { ...DEFAULT_PARAMS, ...over } });
  }

  const full = sliceDataset(events, manifest, kitJson, null, null);
  const slices = SLICES.map(([f, t]) => sliceDataset(events, manifest, kitJson, f, t));
  console.log('preset | fullNet | slices (net/coins) | medianSlice | minSlice | fullCoins | dd');
  for (const { name, params } of presets) {
    const t0 = Date.now();
    const f = runBotInProcess(full, hello, params);
    const ss = slices.map((s) => runBotInProcess(s, hello, params));
    const nets = ss.map((s) => s.net).sort((a, b) => a - b);
    const median = (nets[1] + nets[2]) / 2;
    console.log(
      `${name} | ${f.net.toFixed(4)} | ${ss.map((s) => `${s.net.toFixed(3)}/${s.counted}`).join(' ')} | ${median.toFixed(4)} | ${nets[0].toFixed(4)} | ${f.counted} | dd=${(f.dd * 100).toFixed(2)}% | ${((Date.now() - t0) / 1000).toFixed(0)}s`,
    );
  }
}

main().catch((e) => { console.error(e); process.exit(1); });

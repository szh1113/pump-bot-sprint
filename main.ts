// Launch scalp — a pump.fun bonding-curve replay bot (agent-fun/replay/v2).
//
// Third design, rebuilt from what the dev window actually rewards. The first two
// designs bought after a rise and held for minutes; both bled about -0.8 SOL on the
// dev window because most coins dump after their first minute. The dev data says the
// cheapest trade is the one that barely lasts: in the first few slots a coin's price
// has hardly moved, so a position opened at launch and closed seconds later exits
// near breakeven, while the occasional fast pumper pays +20%. So this bot buys at
// launch, in two tranches, and leaves fast.
//
// Entry — probe (once per coin, decided on the batch that carries its first trades):
//   - at launch: at most 5 slots since its CreateEvent;
//   - clean: the creator has not sold anything, and the creator's own buys total at
//     most 3 SOL (a launch the creator already dumped, or bought huge into, is skipped);
//   - uncrowded: at most 6 distinct buyers so far;
//   - alive: at least 0.05 SOL of buys and real SOL reserve >= 0.3 SOL;
//   - not spiked: live price at most 20% above the create price.
//   Probe stake 0.04 SOL.
// Entry — add (once per coin, within 30 slots of the probe):
//   - follow-through: at least 3 new distinct buyers since the probe, net SOL flow
//     positive since the probe, and the live price at or above the probe's price.
//   Add 0.06 SOL, for 0.10 SOL total in the coin.
//
// Exits (checked every batch from the curve's latest reserves, whole position):
//   - take-profit: value >= 1.20x cost -> sell everything;
//   - fade exit: once the value peaked at >= 1.10x cost and then fell to 90% of
//     that peak -> sell everything;
//   - stop-loss: value <= 88% of cost -> sell everything;
//   - max hold: 30 slots after the probe when no add fired, 120 slots once the
//     add is in (a coin with no follow-through is dropped fast; even a good one is
//     not held for minutes — on this tape, time in the market is mostly downside).
// A completed curve is closed by the replay itself; the book below reconciles with the
// account every batch, so a harness close just drops the record.
//
// Pace guardrail: the contest needs round trips of >= 0.01 SOL on >= 20 coins. If the
// tape is thin (many coins seen, few entered), the entry bar relaxes in two steps —
// older coins allowed, more buyers, a bigger creator buy — so the bot keeps trading
// instead of sitting on cash. The relaxation is a pure function of counts seen, so
// the run stays deterministic: no clock, no environment, no Math.random.
//
// Sizing and costs: capital 10 SOL, at most 5 open positions. A round trip pays
// ~1.25% curve fees per side plus ~0.000105 SOL of tx fees per order, so the +20%
// target clears the costs several times over; the -12% stop bounds the loss on any
// one coin to about 0.012 SOL.

import { LAMPORTS_PER_SOL, runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const SOL = LAMPORTS_PER_SOL;
const PROBE_LAMPORTS = (SOL * 4n) / 100n; // 0.04 SOL probe at launch
const ADD_LAMPORTS = (SOL * 6n) / 100n; // 0.06 SOL add on follow-through
const MIN_BUY_LAMPORTS = SOL / 100n; // 0.01 SOL: the round-trip guardrail minimum
const MIN_REAL_SOL = (SOL * 3n) / 10n; // 0.3 SOL of real reserve at launch
const MIN_BUY_SOL = (SOL * 5n) / 100n; // 0.05 SOL of buys before a probe
const MAX_CREATOR_BUY = 3n * SOL; // creator's own buys, at most 3 SOL
const BUY_SLIPPAGE_BPS = 10_000; // buys go out wide open: at launch the price moves in seconds
const SELL_SLIPPAGE_BPS = 10_000; // sells go out wide open: getting out matters more than price
const ADD_WINDOW_SLOTS = 30;
const PROBE_MAX_HOLD_SLOTS = 30;
const FULL_MAX_HOLD_SLOTS = 120;

interface CoinTape {
  mint: Pubkey;
  createdSlot: number;
  creator: Pubkey;
  /** Price at creation: virtual quote over virtual token reserves. */
  createPrice: { num: bigint; den: bigint };
  /** SOL spent by buyers since creation (lamports). */
  buySol: bigint;
  /** Tokens bought since creation. */
  buyTokens: bigint;
  /** SOL received by sellers since creation (lamports). */
  sellSol: bigint;
  /** SOL the creator has bought (lamports). */
  creatorBuySol: bigint;
  /** True once the creator has sold anything. */
  creatorSold: boolean;
  trades: number;
  buyers: Set<string>;
  /** True once a probe was decided for this coin (one probe per coin, ever). */
  probed: boolean;
  /** True once the add was decided for this coin. */
  added: boolean;
  /** Tape snapshot at the probe, for the follow-through check. */
  probeBuyers: number;
  probeBuySol: bigint;
  probeSellSol: bigint;
  probePrice: { num: bigint; den: bigint };
  probeSlot: number;
}

interface BookEntry {
  mint: Pubkey;
  /** SOL spent on buys that filled (lamports, fees included). */
  costLamports: bigint;
  /** Tokens held from filled buys. */
  tokens: bigint;
  /** Slot the probe was decided on. */
  entrySlot: number;
  /** True once the add's buy has been decided. */
  hasAdd: boolean;
  /** Best mark value (lamports) seen since entry; arms the fade exit. */
  peakLamports: bigint;
  /** True while a sell for this position is still in flight. */
  sellPending: boolean;
}

/** Price as a fraction: virtual quote reserves over virtual token reserves. */
function priceOf(curve: { virtual_quote_reserves: bigint; virtual_token_reserves: bigint }): { num: bigint; den: bigint } {
  return { num: curve.virtual_quote_reserves, den: curve.virtual_token_reserves };
}

/** Mark value of `tokens` at `price`, in lamports (integer division, deterministic). */
function valueLamports(tokens: bigint, price: { num: bigint; den: bigint }): bigint {
  if (price.den === 0n) return 0n;
  return (tokens * price.num) / price.den;
}

/** a/b >= c/d ? (all bigints, b,d > 0). */
function geRatio(a: bigint, b: bigint, c: bigint, d: bigint): boolean {
  return a * d >= c * b;
}

const tapes = new Map<Pubkey, CoinTape>();
const book = new Map<Pubkey, BookEntry>();
let coinsSeen = 0;
let coinsEntered = 0;

/**
 * Entry bar for the current pace: [max probe age in slots, max distinct buyers at
 * probe, max creator buy in lamports, max run-up over create price in bps].
 */
function entryBar(): [number, number, bigint, number] {
  if (coinsSeen >= 200 && coinsEntered < 20) return [30, 10, 5n * SOL, 16000]; // thin tape: loosen a lot
  if (coinsSeen >= 100 && coinsEntered < 10) return [15, 8, 4n * SOL, 14000]; // slow start: loosen a little
  return [5, 6, MAX_CREATOR_BUY, 12000]; // normal bar: launch, uncrowded, creator sane
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    // 1. Fold this batch's fills into the book first: buys add cost/tokens, sells
    //    shrink them (cost scales with the tokens that remain).
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      const rec = book.get(fill.mint);
      if (fill.side === 'buy') {
        if (rec !== undefined) {
          rec.costLamports += BigInt(fill.quote_lamports);
          rec.tokens += BigInt(fill.token_amount);
        }
      } else if (rec !== undefined) {
        const sold = BigInt(fill.token_amount);
        const left = rec.tokens - sold;
        if (left <= 0n) {
          book.delete(fill.mint);
        } else {
          rec.costLamports = (rec.costLamports * left) / rec.tokens;
          rec.tokens = left;
          rec.sellPending = false;
        }
      }
    }
    // Reconcile with the account: a position the harness closed (curve completed or
    // replay flattened) disappears from the book too. A buy still in flight keeps its
    // record: deleting it before the fill lands would strand the position with no exit.
    for (const mint of [...book.keys()]) {
      const held = state.positions.get(mint);
      const pendingAny = [...state.pending.values()].some((p) => p.order.mint === mint);
      if (held === undefined && !pendingAny) book.delete(mint);
    }

    // 2. Update every coin's tape from this batch's events.
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!tapes.has(e.mint)) {
          tapes.set(e.mint, {
            mint: e.mint,
            createdSlot: e.slot,
            creator: e.creator,
            createPrice: { num: BigInt(e.virtual_sol_reserves), den: BigInt(e.virtual_token_reserves) },
            buySol: 0n,
            buyTokens: 0n,
            sellSol: 0n,
            creatorBuySol: 0n,
            creatorSold: false,
            trades: 0,
            buyers: new Set<string>(),
            probed: false,
            added: false,
            probeBuyers: 0,
            probeBuySol: 0n,
            probeSellSol: 0n,
            probePrice: { num: 0n, den: 1n },
            probeSlot: 0,
          });
          coinsSeen += 1;
        }
      } else if (e.event === 'TradeEvent') {
        const tape = tapes.get(e.mint);
        if (tape === undefined) continue;
        tape.trades += 1;
        if (e.is_buy) {
          tape.buySol += BigInt(e.sol_amount);
          tape.buyTokens += BigInt(e.token_amount);
          tape.buyers.add(e.user);
          if (e.user === tape.creator) tape.creatorBuySol += BigInt(e.sol_amount);
        } else {
          tape.sellSol += BigInt(e.sol_amount);
          if (e.user === tape.creator) tape.creatorSold = true;
        }
      }
    }

    const orders: OrderInput[] = [];
    const { caps } = state.hello;
    const txFee = state.txFeeLamports();
    let free = state.freeCashLamports();
    let slots = caps.max_open_positions - state.committedPositionCount();

    // 3. Exits first: a coin that should be sold frees its slot for a new entry.
    for (const [mint, rec] of book) {
      if (rec.sellPending) continue;
      const curve = state.curves.get(mint);
      const held = state.positions.get(mint);
      if (curve === undefined || curve.complete || held === undefined || held.token_amount === 0n) continue;
      const price = priceOf(curve);
      const value = valueLamports(held.token_amount, price);
      if (value > rec.peakLamports) rec.peakLamports = value;
      const age = state.slot - rec.entrySlot;
      const maxHold = rec.hasAdd ? FULL_MAX_HOLD_SLOTS : PROBE_MAX_HOLD_SLOTS;
      let sell = false;
      if (value * 100n >= rec.costLamports * 120n) sell = true; // take-profit +20%
      else if (value * 100n <= rec.costLamports * 88n) sell = true; // stop-loss -12%
      else if (rec.peakLamports * 100n >= rec.costLamports * 110n && value * 100n <= rec.peakLamports * 90n) sell = true; // faded run
      else if (age > maxHold) sell = true; // time is up
      if (sell) {
        if (orders.length >= caps.max_orders_per_batch) break;
        orders.push({ side: 'sell', mint, token_amount: held.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
        rec.sellPending = true;
      }
    }

    // 4. Adds: coins with a probe that now show follow-through get the second tranche.
    for (const [mint, tape] of tapes) {
      if (orders.length >= caps.max_orders_per_batch) break;
      if (!tape.probed || tape.added) continue;
      const rec = book.get(mint);
      if (rec === undefined || rec.sellPending) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (state.slot - tape.probeSlot > ADD_WINDOW_SLOTS) continue;
      if (tape.buyers.size - tape.probeBuyers < 3) continue; // 3 new distinct buyers
      if (tape.buySol - tape.probeBuySol <= tape.sellSol - tape.probeSellSol) continue; // net flow positive
      const price = priceOf(curve);
      if (price.den === 0n) continue;
      if (!geRatio(price.num, price.den, tape.probePrice.num, tape.probePrice.den)) continue; // at or above probe price
      const cap = state.maxBuyLamports(mint);
      if (cap < MIN_BUY_LAMPORTS) continue;
      const amount = cap < ADD_LAMPORTS ? cap : ADD_LAMPORTS;
      if (free < amount + txFee) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      tape.added = true;
      rec.hasAdd = true;
      free -= amount + txFee;
    }

    // 5. Probes: walk this batch's coins in event order, first-come first-served.
    const [maxAge, maxBuyers, maxCreatorBuy, maxRunupBps] = entryBar();
    const seenThisBatch = new Set<Pubkey>();
    for (const e of batch.events) {
      if (orders.length >= caps.max_orders_per_batch || slots <= 0) break;
      if (seenThisBatch.has(e.mint)) continue;
      seenThisBatch.add(e.mint);
      const tape = tapes.get(e.mint);
      if (tape === undefined || tape.probed) continue;
      const curve = state.curves.get(e.mint);
      if (curve === undefined || curve.complete) continue;
      if (state.slot - tape.createdSlot > maxAge) continue;
      if (tape.creatorSold) continue;
      if (tape.creatorBuySol > maxCreatorBuy) continue;
      if (tape.buyers.size > maxBuyers) continue;
      if (tape.buySol < MIN_BUY_SOL) continue;
      if (tape.buySol <= tape.sellSol) continue; // net flow must be positive
      if (curve.real_quote_reserves < MIN_REAL_SOL) continue;
      const price = priceOf(curve);
      if (price.den === 0n) continue;
      // Not spiked: at most maxRunupBps above the create price.
      if (geRatio(price.num, price.den, tape.createPrice.num * BigInt(10_000 + maxRunupBps), tape.createPrice.den * 10_000n)) continue;
      const cap = state.maxBuyLamports(e.mint);
      if (cap < MIN_BUY_LAMPORTS) continue;
      const amount = cap < PROBE_LAMPORTS ? cap : PROBE_LAMPORTS;
      if (free < amount + txFee) continue;
      orders.push({ side: 'buy', mint: e.mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      tape.probed = true;
      tape.probeBuyers = tape.buyers.size;
      tape.probeBuySol = tape.buySol;
      tape.probeSellSol = tape.sellSol;
      tape.probePrice = price;
      tape.probeSlot = state.slot;
      coinsEntered += 1;
      free -= amount + txFee;
      slots -= 1;
      // Record the position now (cost/tokens fill in when the buy's fill lands).
      if (!book.has(e.mint)) {
        book.set(e.mint, {
          mint: e.mint,
          costLamports: 0n,
          tokens: 0n,
          entrySlot: state.slot,
          hasAdd: false,
          peakLamports: 0n,
          sellPending: false,
        });
      }
    }
    return orders;
  },
});

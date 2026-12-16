// Strategi momentum tiga jalur untuk paper trading pump.fun.
//
// Satu buku dipakai bersama, isinya paling banyak lima posisi strategi.
// Jalur-jalurnya, dari yang paling diprioritaskan:
//
// 1. viral — ledakan permintaan yang lebar tapi langka: banyak pembeli
//    berbeda dan arus SOL masuk yang besar. Posisi dibangun pelan-pelan
//    lewat tambahan kecil menuju sekitar 6,5 SOL (tidak pernah menambah
//    saat posisi merah, tidak lebih cepat dari jeda tambah), sepertiga
//    diamankan begitu posisi cukup hijau, sisanya mengikuti trailing
//    stop / batas waktu yang panjang, dan talinya diperketat setelah
//    posisi berlipat dua.
// 2. completion — koin yang cadangan aslinya sudah dekat titik selesai
//    bonding curve dengan arus bersih kuat; dibeli menuju sekitar
//    1,8 SOL lalu dibiarkan berlari, hanya stop longgar di bawahnya.
// 3. scalp — bentuk yang sama dengan viral tapi ambang lebih rendah,
//    jadi jauh lebih sering terlihat. Taruhan kecil, ambil untung
//    cepat, stop dan trailing ketat, umur posisi pendek.
//
// Jalur non-viral tidak boleh mengambil slot terakhir, supaya sinyal
// viral selalu punya tempat. Probe kecil bolak-balik di koin likuid
// menjaga syarat minimal 20 mint berbeda tetap terpenuhi tanpa
// mengganggu buku strategi.
//
// Semuanya deterministik: keputusan hanya bergantung pada isi batch,
// urutan kandidat menurut jalur lalu arus bersih lalu mint, tanpa jam,
// tanpa acak, tanpa I/O.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

// ---- sinyal masuk jalur viral (jendela tape) ----
const VIRAL = {
  tapeSlots: 60,
  minAge: 80,
  minBuyers: 65,
  minNetSol: 13,
  minBuys: 20,
  maxTopShare: 0.15,
  minGain: 0.05,
  maxGain: 2.0,
  minReserve: 10,
  maxReserve: 60,
  minVsPeak: 0.75,
};
const RETRY_GAP = 40; // jeda slot antar percobaan masuk di mint yang sama

// Jadwal langkah tambahan jalur viral, menurut urutan tambahannya.
const VIRAL_ADD_STEPS = [0.4, 0.6, 0.8, 0.9, 0.9, 0.9, 0.9, 0.9, 0.9, 0.9, 0.9, 0.9, 0.9, 0.9, 0.9, 0.9];

// ---- sinyal scalp: ambang lebih rendah, bentuk lebih ketat ----
const SCALP = {
  tapeSlots: 50,
  minAge: 40,
  minBuyers: 20,
  minBuys: 14,
  minNetSol: 5,
  minNetRatio: 0.35,
  maxTopShare: 0.22,
  minGain: 0.03,
  maxGain: 1.2,
  minReserve: 15,
  maxReserve: 55,
  minVsPeak: 0.88,
};

// ---- sinyal completion ----
const COMPLETION = {
  minReserve: 60,
  maxReserve: 85,
  minBuyers: 18,
  minBuys: 15,
  minNetSol: 6,
  maxTopShare: 0.25,
  maxGain: 2.5,
  minVsPeak: 0.8,
};

// ---- rencana ukuran & risiko per jalur ----
type Lane = 'viral' | 'scalp' | 'completion';

interface LanePlan {
  opening: number; // pembelian pertama, SOL
  ceiling: number; // batas atas piramida, SOL biaya
  addGap: number; // jeda slot antar tambahan
  cutAt: number; // jual semua bila nilai <= ini * biaya
  goalAt: number; // jual semua bila nilai >= ini * biaya
  skimAt: number; // jual sebagian bila nilai >= ini * biaya (0 = tidak pernah)
  skimPart: number; // bagian token yang dijual saat skim
  trailArm: number; // trailing aktif setelah puncak >= ini * biaya
  trailDrop: number; // jual bila nilai jatuh ke <= ini * puncak
  maxHold: number; // batas umur posisi, slot sejak beli pertama
  slots: number; // posisi bersamaan maksimum di jalur ini
  addsCap: number; // tambahan maksimum
}

const PLANS: Record<Lane, LanePlan> = {
  viral: {
    opening: 0.45, ceiling: 6.5, addGap: 7,
    cutAt: 0.88, goalAt: Infinity, skimAt: 1.5, skimPart: 1 / 3,
    trailArm: 1.08, trailDrop: 0.8, maxHold: 800, slots: 5, addsCap: 14,
  },
  scalp: {
    opening: 0.32, ceiling: 0.55, addGap: 10,
    cutAt: 0.91, goalAt: 1.18, skimAt: 0, skimPart: 0,
    trailArm: 1.08, trailDrop: 0.95, maxHold: 180, slots: 3, addsCap: 1,
  },
  completion: {
    opening: 0.85, ceiling: 1.8, addGap: 8,
    cutAt: 0.82, goalAt: 1.8, skimAt: 0, skimPart: 0,
    trailArm: 1.15, trailDrop: 0.75, maxHold: 900, slots: 2, addsCap: 4,
  },
};

// Urutan prioritas jalur: angka kecil menang.
const LANE_PRIORITY: Record<Lane, number> = { viral: 0, completion: 1, scalp: 2 };

const BOOK_CAP = 5; // posisi strategi maksimum
const EXPOSURE_CAP = 9.0; // biaya strategi + beli tertunda, SOL
const EQUITY_FLOOR = 7.2; // di bawah ini tidak ambil risiko strategi baru
const EXIT_FEE_KEEP = 0.9875; // kira-kira 1,25% fee kurva saat keluar
const BUY_SLIP_BPS = 1000;
const SELL_SLIP_BPS = 3000;

// ---- probe penjaga syarat ----
const PROBE_SIZE = 0.015;
const PROBE_GOAL = 34; // target round-trip berbeda (syaratnya 20)
const WINDOW_SLOTS = 54_000; // kira-kira 6 jam slot
const PROBE_GAP = 35;

interface TapeRow {
  at: number;
  who: string;
  sol: number;
  buy: boolean;
  px: number;
}

interface Tape {
  rows: TapeRow[];
  inSol: number;
  outSol: number;
  buyRows: number;
  seenAt: number;
}

interface PositionNote {
  mode: 'strategy' | 'probe';
  lane: Lane | null;
  bornAt: number;
  lastAddAt: number;
  lastAddPx: number;
  addCount: number;
  highWater: number; // nilai likuidasi puncak, SOL
  spentSol: number; // SOL beli yang terisi (untuk hitung round-trip)
  skimmed: boolean;
}

function curvePrice(virtualQuote: bigint, virtualToken: bigint): number {
  const vt = Number(virtualToken);
  if (vt <= 0) return 0;
  return Number(virtualQuote) / vt;
}

function countBuys(orders: OrderInput[]): number {
  let n = 0;
  for (const o of orders) if (o.side === 'buy') n += 1;
  return n;
}

export class PumpSleeveBot {
  private tapes = new Map<string, Tape>();
  private notes = new Map<string, PositionNote>();
  private finished = new Set<string>(); // mint yang round-trip-nya tuntas
  private laneDone = new Map<string, Lane>(); // mint -> jalur yang sudah keluar
  private lastAttempt = new Map<string, number>();
  private firstSlot = -1;
  private lastProbeAt = -10_000;
  private lastSweepAt = -1;

  handle(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    if (this.firstSlot < 0) this.firstSlot = slot;
    this.absorb(batch);
    this.settle(state, batch);

    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const buying = new Set<string>();
    const selling = new Set<string>();
    let pendingBuySol = 0;
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') {
        buying.add(p.order.mint);
        pendingBuySol += Number(BigInt(p.order.quote_lamports)) / LAMPORTS;
      } else {
        selling.add(p.order.mint);
      }
    }
    let cashLeft = Number(state.freeCashLamports()) / LAMPORTS;
    const txFee = Number(state.txFeeLamports()) / LAMPORTS;

    // Perkiraan ekuitas: kas ditambah hasil bila semua posisi dijual kini.
    let equity = Number(state.cash) / LAMPORTS;
    let exposure = pendingBuySol;
    for (const [mint, pos] of state.positions) {
      equity += this.exitValue(state, mint, pos.token_amount);
      if (this.notes.get(mint)?.mode === 'strategy') {
        exposure += Number(pos.cost_lamports) / LAMPORTS;
      }
    }

    // Promosi jalur: scalp/completion yang berubah jadi viral memakai
    // aturan viral, bukan dipotong take-profit kecil lalu mint-nya
    // terkunci dari piramida besar.
    for (const [mint] of state.positions) {
      const note = this.notes.get(mint);
      if (!note || note.mode !== 'strategy' || !note.lane) continue;
      if (note.lane === 'viral' || selling.has(mint)) continue;
      const hit = this.scanLane(state, mint, slot);
      if (hit && LANE_PRIORITY[hit.lane] < LANE_PRIORITY[note.lane]) {
        note.lane = hit.lane;
        note.skimmed = false;
        continue;
      }
    }

    // Keluar duluan: probe langsung dijual, posisi strategi ikut aturan.
    for (const [mint, pos] of state.positions) {
      if (orders.length >= cap) break;
      if (selling.has(mint)) continue;
      const note = this.notes.get(mint);
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      if (note?.mode === 'probe') {
        orders.push(this.mkSell(mint, pos.token_amount));
        selling.add(mint);
        cashLeft -= txFee;
        continue;
      }
      if (!note || !note.lane) continue; // tidak dikenal: biarkan flatten/selesai
      const plan = PLANS[note.lane];
      const value = this.exitValue(state, mint, pos.token_amount);
      const cost = Number(pos.cost_lamports) / LAMPORTS;
      if (value > note.highWater) note.highWater = value;
      const cut = value <= plan.cutAt * cost;
      const goal = value >= plan.goalAt * cost;
      // Posisi yang sudah berlipat dua talinya lebih ketat: trailing
      // longgar ada untuk melewati penurunan awal, bukan untuk
      // mengembalikan keuntungan besar yang sudah matang.
      const drop =
        note.lane === 'viral' && note.highWater >= 2 * cost
          ? Math.max(plan.trailDrop, 0.88)
          : plan.trailDrop;
      const trailed =
        note.highWater >= plan.trailArm * cost && value <= drop * note.highWater;
      const aged = slot - note.bornAt >= plan.maxHold;
      if (cut || goal || trailed || aged) {
        orders.push(this.mkSell(mint, pos.token_amount));
        selling.add(mint);
        cashLeft -= txFee;
        continue;
      }
      // Skim bertahap: ambil sebagian saat cukup hijau, sisanya di-trail.
      if (plan.skimAt > 0 && !note.skimmed && value >= plan.skimAt * cost) {
        const sellTokens = (pos.token_amount * BigInt(Math.round(plan.skimPart * 1000))) / 1000n;
        if (sellTokens > 0n && sellTokens < pos.token_amount) {
          orders.push(this.mkSell(mint, sellTokens));
          selling.add(mint);
          cashLeft -= txFee;
          note.skimmed = true;
          // Puncak sekarang mengacu ke sisa yang lebih kecil.
          note.highWater = value * (1 - plan.skimPart);
        }
      }
    }

    const elapsed = Math.min(1, Math.max(0, (slot - this.firstSlot) / WINDOW_SLOTS));
    const bookCount = this.countBook(state, buying);
    const mayRisk = equity >= EQUITY_FLOOR && elapsed < 0.97;

    // Tambahan piramida di posisi strategi yang terbuka.
    if (mayRisk) {
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        const note = this.notes.get(mint);
        if (!note || note.mode !== 'strategy' || !note.lane) continue;
        if (buying.has(mint) || selling.has(mint)) continue;
        const plan = PLANS[note.lane];
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (cost >= plan.ceiling) continue;
        if (note.addCount >= plan.addsCap) continue;
        if (slot - note.lastAddAt < plan.addGap) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const px = curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        // Hanya menambah saat harga bertahan di/atas beli terakhir dan
        // arus masih positif.
        if (note.lastAddPx > 0 && px < note.lastAddPx * 0.98) continue;
        const tape = this.tapes.get(mint);
        if (!tape || tape.inSol - tape.outSol <= 0) continue;
        const value = this.exitValue(state, mint, pos.token_amount);
        if (value < cost * 1.0) continue; // tidak pernah rata-rata posisi merah
        const reserve = Number(curve.real_quote_reserves) / LAMPORTS;
        if (reserve < 5) continue;
        // Tambahan viral ikut jadwal tumbuh tetap; jalur lain langkahnya
        // membesar mengikuti posisi yang sudah dibangun.
        const step =
          note.lane === 'viral'
            ? VIRAL_ADD_STEPS[note.addCount]
            : cost < 0.5
              ? 0.4
              : cost < 1.2
                ? 0.6
                : cost < 2.2
                  ? 0.8
                  : 1.0;
        const want = Math.min(step, plan.ceiling - cost, EXPOSURE_CAP - exposure);
        const size = this.sizeWithinCaps(state, mint, want, cashLeft);
        if (size < 0.05) continue;
        orders.push(this.mkBuy(mint, size));
        buying.add(mint);
        cashLeft -= size + txFee;
        exposure += size;
        note.addCount += 1;
        note.lastAddAt = slot;
        note.lastAddPx = px;
      }
    }

    // Posisi baru: kumpulkan kandidat batch ini, jalur terbaik duluan.
    if (mayRisk && bookCount < BOOK_CAP && exposure < EXPOSURE_CAP) {
      const seen = new Set<string>();
      const candidates: { mint: string; lane: Lane; net: number }[] = [];
      for (const e of batch.events) {
        if (e.event !== 'TradeEvent' || seen.has(e.mint)) continue;
        seen.add(e.mint);
        const mint = e.mint;
        if (state.positions.has(mint) || buying.has(mint) || selling.has(mint)) continue;
        const lastTry = this.lastAttempt.get(mint);
        if (lastTry !== undefined && slot - lastTry < RETRY_GAP) continue;
        const hit = this.scanLane(state, mint, slot);
        if (!hit) continue;
        // Sekali jalan per mint per tingkat jalur: jalur lebih tinggi
        // masih boleh mengambil mint yang sudah diperdagangkan jalur
        // lebih rendah (scalp -> viral).
        const done = this.laneDone.get(mint);
        if (done && LANE_PRIORITY[done] <= LANE_PRIORITY[hit.lane]) continue;
        candidates.push({ mint, lane: hit.lane, net: hit.net });
      }
      candidates.sort(
        (a, b) =>
          LANE_PRIORITY[a.lane] - LANE_PRIORITY[b.lane] ||
          b.net - a.net ||
          (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0),
      );
      for (const cand of candidates) {
        if (orders.length >= cap) break;
        if (exposure >= EXPOSURE_CAP) break;
        const total = this.countBook(state, buying);
        if (total >= BOOK_CAP) break;
        // Jalur non-viral tidak pernah mengambil slot terakhir.
        if (cand.lane !== 'viral' && total >= BOOK_CAP - 1) continue;
        if (this.countLane(state, buying, cand.lane) >= PLANS[cand.lane].slots) continue;
        const curve = state.curves.get(cand.mint);
        if (!curve) continue;
        const want = Math.min(PLANS[cand.lane].opening, EXPOSURE_CAP - exposure);
        const size = this.sizeWithinCaps(state, cand.mint, want, cashLeft);
        if (size < 0.08) continue; // terlalu kecil untuk berarti setelah fee
        orders.push(this.mkBuy(cand.mint, size));
        buying.add(cand.mint);
        cashLeft -= size + txFee;
        exposure += size;
        this.lastAttempt.set(cand.mint, slot);
        this.notes.set(cand.mint, {
          mode: 'strategy',
          lane: cand.lane,
          bornAt: slot,
          lastAddAt: slot,
          lastAddPx: curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves),
          addCount: 0,
          highWater: 0,
          spentSol: 0,
          skimmed: false,
        });
      }
    }

    // Probe penjaga syarat, diatur mengikuti waktu jendela yang lewat.
    this.probeStep(state, slot, elapsed, orders, buying, selling, cashLeft, txFee, cap);

    if (slot - this.lastSweepAt >= 200) {
      this.lastSweepAt = slot;
      this.sweep(slot, state);
    }
    return orders;
  }

  // ------------------------------------------------------------- tape

  private absorb(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      let tape = this.tapes.get(e.mint);
      if (!tape) {
        tape = { rows: [], inSol: 0, outSol: 0, buyRows: 0, seenAt: e.slot };
        this.tapes.set(e.mint, tape);
      }
      const sol = Number(BigInt(e.sol_amount)) / LAMPORTS;
      const px = curvePrice(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      tape.rows.push({ at: e.slot, who: e.user, sol, buy: e.is_buy, px });
      if (e.is_buy) {
        tape.inSol += sol;
        tape.buyRows += 1;
      } else {
        tape.outSol += sol;
      }
      tape.seenAt = e.slot;
      const cutoff = e.slot - VIRAL.tapeSlots;
      while (tape.rows.length > 0 && tape.rows[0].at < cutoff) {
        const old = tape.rows.shift() as TapeRow;
        if (old.buy) {
          tape.inSol -= old.sol;
          tape.buyRows -= 1;
        } else {
          tape.outSol -= old.sol;
        }
      }
    }
  }

  /** Ringkasan tape selama `slots` slot terakhir untuk satu mint. */
  private tapeSummary(tape: Tape, slot: number, slots: number) {
    const perBuyer = new Map<string, number>();
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let peak = 0;
    let firstPx = 0;
    let recentNet = 0;
    for (const t of tape.rows) {
      if (t.at < slot - slots) continue;
      if (firstPx === 0) firstPx = t.px;
      if (t.px > peak) peak = t.px;
      if (t.buy) {
        buySol += t.sol;
        buys += 1;
        perBuyer.set(t.who, (perBuyer.get(t.who) ?? 0) + t.sol);
      } else {
        sellSol += t.sol;
      }
      if (t.at >= slot - 30) recentNet += t.buy ? t.sol : -t.sol;
    }
    let largest = 0;
    for (const v of perBuyer.values()) if (v > largest) largest = v;
    return {
      buyers: perBuyer.size,
      buys,
      buySol,
      net: buySol - sellSol,
      topShare: buySol > 0 ? largest / buySol : 1,
      peak,
      firstPx,
      recentNet,
    };
  }

  /** Jalur mana (kalau ada) yang mau mint ini sekarang, terbaik duluan. */
  private scanLane(
    state: BotState,
    mint: string,
    slot: number,
  ): { lane: Lane; net: number } | null {
    const curve = state.curves.get(mint);
    const tape = this.tapes.get(mint);
    if (!curve || !tape || curve.complete) return null;
    if (curve.created_slot === null) return null;
    const age = slot - curve.created_slot;
    const reserve = Number(curve.real_quote_reserves) / LAMPORTS;
    const px = curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (px <= 0) return null;

    // Viral: ledakan permintaan lebar yang langka.
    if (age >= VIRAL.minAge && reserve >= VIRAL.minReserve && reserve <= VIRAL.maxReserve) {
      const s = this.tapeSummary(tape, slot, VIRAL.tapeSlots);
      const gain = s.firstPx > 0 ? px / s.firstPx - 1 : -1;
      if (
        s.buys >= VIRAL.minBuys &&
        s.net >= VIRAL.minNetSol &&
        gain >= VIRAL.minGain &&
        gain <= VIRAL.maxGain &&
        s.peak > 0 &&
        px >= VIRAL.minVsPeak * s.peak &&
        s.recentNet >= 0 &&
        s.buyers >= VIRAL.minBuyers &&
        s.topShare <= VIRAL.maxTopShare
      ) {
        return { lane: 'viral', net: s.net };
      }
    }

    // Completion: cadangan dekat titik selesai, arus masih mendorong.
    if (
      age >= VIRAL.minAge &&
      reserve >= COMPLETION.minReserve &&
      reserve <= COMPLETION.maxReserve
    ) {
      const s = this.tapeSummary(tape, slot, VIRAL.tapeSlots);
      const gain = s.firstPx > 0 ? px / s.firstPx - 1 : -1;
      if (
        s.buys >= COMPLETION.minBuys &&
        s.net >= COMPLETION.minNetSol &&
        gain <= COMPLETION.maxGain &&
        s.peak > 0 &&
        px >= COMPLETION.minVsPeak * s.peak &&
        s.recentNet > 0 &&
        s.buyers >= COMPLETION.minBuyers &&
        s.topShare <= COMPLETION.maxTopShare
      ) {
        return { lane: 'completion', net: s.net };
      }
    }

    // Scalp keramaian: bentuk sama, ambang lebih rendah.
    if (age >= SCALP.minAge && reserve >= SCALP.minReserve && reserve <= SCALP.maxReserve) {
      const s = this.tapeSummary(tape, slot, SCALP.tapeSlots);
      const gain = s.firstPx > 0 ? px / s.firstPx - 1 : -1;
      if (
        s.buys >= SCALP.minBuys &&
        s.net >= SCALP.minNetSol &&
        s.buySol > 0 &&
        s.net / s.buySol >= SCALP.minNetRatio &&
        gain >= SCALP.minGain &&
        gain <= SCALP.maxGain &&
        s.peak > 0 &&
        px >= SCALP.minVsPeak * s.peak &&
        s.recentNet > 0 &&
        s.buyers >= SCALP.minBuyers &&
        s.topShare <= SCALP.maxTopShare
      ) {
        return { lane: 'scalp', net: s.net };
      }
    }
    return null;
  }

  // ------------------------------------------------------------ probe

  private probeStep(
    state: BotState,
    slot: number,
    elapsed: number,
    orders: OrderInput[],
    buying: Set<string>,
    selling: Set<string>,
    cashLeft: number,
    txFee: number,
    cap: number,
  ): void {
    if (orders.length >= cap) return;
    // Hitung round-trip selesai plus yang masih berjalan.
    let inFlight = 0;
    for (const mint of this.notes.keys()) {
      if (!this.finished.has(mint)) inFlight += 1;
    }
    const have = this.finished.size + inFlight;
    if (have >= PROBE_GOAL) return;
    // Tempo: probe jatuh tempo sebanding waktu jendela yang lewat,
    // dengan sedikit keunggulan awal supaya ekor jendela tidak panik.
    const due = Math.ceil(PROBE_GOAL * Math.min(1, elapsed * 1.15 + 0.02));
    if (have >= due) return;
    const urgent = elapsed > 0.85;
    if (slot - this.lastProbeAt < (urgent ? 6 : PROBE_GAP)) return;
    if (state.committedPositionCount() + countBuys(orders) >= state.hello.caps.max_open_positions) {
      return;
    }
    if (cashLeft < PROBE_SIZE + txFee + 0.05) return;

    // Pilih koin likuid paling aktif yang belum jadi milik kita/selesai.
    let best: string | null = null;
    let bestVolume = 0;
    for (const [mint, tape] of this.tapes) {
      if (slot - tape.seenAt > 5) continue;
      if (state.positions.has(mint) || buying.has(mint) || selling.has(mint)) continue;
      if (this.finished.has(mint) || this.notes.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const reserve = Number(curve.real_quote_reserves) / LAMPORTS;
      if (reserve < 4 || reserve > 85) continue;
      const volume = tape.inSol + tape.outSol;
      if (volume < 2) continue;
      if (tape.inSol - tape.outSol < -1) continue; // bukan yang sedang jatuh bebas
      if (volume > bestVolume) {
        bestVolume = volume;
        best = mint;
      }
    }
    if (best === null) return;
    const size = this.sizeWithinCaps(state, best, PROBE_SIZE, cashLeft);
    if (size < 0.011) return; // harus melewati bar round-trip 0,01 SOL
    orders.push({
      side: 'buy',
      mint: best,
      quote_lamports: BigInt(Math.round(size * LAMPORTS)),
      max_slippage_bps: 800,
    });
    buying.add(best);
    this.lastProbeAt = slot;
    this.notes.set(best, {
      mode: 'probe',
      lane: null,
      bornAt: slot,
      lastAddAt: slot,
      lastAddPx: 0,
      addCount: 0,
      highWater: 0,
      spentSol: 0,
      skimmed: false,
    });
  }

  // ------------------------------------------------------------- fills

  private settle(state: BotState, batch: Batch): void {
    for (const f of batch.fills) {
      const note = this.notes.get(f.mint);
      if (f.side === 'buy') {
        if (f.status === 'filled') {
          const sol = Number(BigInt(f.quote_lamports)) / LAMPORTS;
          if (note) {
            note.spentSol += sol;
            if (note.bornAt === 0) note.bornAt = f.decided_slot;
          } else {
            this.notes.set(f.mint, {
              mode: 'strategy',
              lane: 'scalp',
              bornAt: f.decided_slot,
              lastAddAt: f.decided_slot,
              lastAddPx: 0,
              addCount: 0,
              highWater: 0,
              spentSol: sol,
              skimmed: false,
            });
          }
        } else if (note && !state.positions.has(f.mint)) {
          // Masuk/probe tidak pernah mendarat: lupakan supaya slot bebas.
          // Jeda percobaan tetap mencegah churn langsung di mint itu.
          this.notes.delete(f.mint);
        }
      } else if (f.status === 'filled') {
        if (note && note.spentSol >= 0.01 && !state.positions.has(f.mint)) {
          this.finished.add(f.mint);
          if (note.mode === 'strategy' && note.lane) {
            this.laneDone.set(f.mint, note.lane);
          }
        }
        if (!state.positions.has(f.mint)) this.notes.delete(f.mint);
      }
    }
  }

  // ----------------------------------------------------------- helpers

  private countBook(state: BotState, buying: Set<string>): number {
    let n = 0;
    for (const [mint, note] of this.notes) {
      if (note.mode !== 'strategy') continue;
      if (state.positions.has(mint) || buying.has(mint)) n += 1;
    }
    return n;
  }

  private countLane(state: BotState, buying: Set<string>, lane: Lane): number {
    let n = 0;
    for (const [mint, note] of this.notes) {
      if (note.mode !== 'strategy' || note.lane !== lane) continue;
      if (state.positions.has(mint) || buying.has(mint)) n += 1;
    }
    return n;
  }

  /** Perkiraan SOL dari menjual `tokens` ke kurva virtual, fee keluar. */
  private exitValue(state: BotState, mint: string, tokens: bigint): number {
    const curve = state.curves.get(mint);
    if (!curve || tokens <= 0n) return 0;
    const vq = Number(curve.virtual_quote_reserves);
    const vt = Number(curve.virtual_token_reserves);
    const t = Number(tokens);
    if (vq <= 0 || vt <= 0 || t <= 0) return 0;
    const gross = (vq * t) / (vt + t) / LAMPORTS;
    return Math.max(0, gross * EXIT_FEE_KEEP - Number(state.txFeeLamports()) / LAMPORTS);
  }

  /** Ukuran dibatasi cap per balasan (1% cadangan asli) dan kas bebas. */
  private sizeWithinCaps(state: BotState, mint: string, want: number, cashLeft: number): number {
    const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
    const txFee = Number(state.txFeeLamports()) / LAMPORTS;
    return Math.max(0, Math.min(want, capSol * 0.98, cashLeft - txFee));
  }

  private mkBuy(mint: string, sizeSol: number): OrderInput {
    return {
      side: 'buy',
      mint,
      quote_lamports: BigInt(Math.round(sizeSol * LAMPORTS)),
      max_slippage_bps: BUY_SLIP_BPS,
    };
  }

  private mkSell(mint: string, tokens: bigint): OrderInput {
    return {
      side: 'sell',
      mint,
      token_amount: tokens,
      max_slippage_bps: SELL_SLIP_BPS,
    };
  }

  private sweep(slot: number, state: BotState): void {
    for (const [mint, tape] of this.tapes) {
      if (slot - tape.seenAt > 300 && !state.positions.has(mint) && !this.notes.has(mint)) {
        this.tapes.delete(mint);
      }
    }
    for (const [mint, at] of this.lastAttempt) {
      if (slot - at > 2_000) this.lastAttempt.delete(mint);
    }
  }
}

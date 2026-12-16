// Pintu masuknya tipis saja: semua keputusan ada di strategy.ts,
// shim vendor yang mengurus protokol hello/batch/orders stdin-stdout.

import { runBot } from './vendor/makefun-bot.ts';
import { PumpSleeveBot } from './strategy.ts';

const engine = new PumpSleeveBot();

await runBot({
  onBatch(state, batch) {
    return engine.handle(state, batch);
  },
});

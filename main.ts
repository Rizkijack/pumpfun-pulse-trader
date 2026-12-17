// The grader runs `node /bot/main.ts`: hand the strategy to the replay shim and let it speak the
// agent-fun/replay/v2 wire protocol until the harness sends done.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot({ onBatch: createStrategy(DEFAULT_PARAMS) });

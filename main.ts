// Pump.fun 6H Paper Sprint entry: deterministic launch sniper.
// The grader runs `node /bot/main.ts`; the strategy lives in strategy.ts and
// the SDK shim is the kit's sdk/ts/makefun-bot.ts, vendored byte for byte.

import { runBot } from './vendor/makefun-bot.ts';
import { createSniper, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createSniper(DEFAULT_PARAMS));

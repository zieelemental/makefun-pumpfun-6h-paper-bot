// Entry point: the grader runs `node /bot/main.ts` with this directory mounted
// at /bot. Node 22+, no dependencies, no network, deterministic.
import { runBot } from './vendor/makefun-bot.ts';
import { DEFAULT_PARAMS, makeBot } from './strategy.ts';

await runBot(makeBot(DEFAULT_PARAMS));

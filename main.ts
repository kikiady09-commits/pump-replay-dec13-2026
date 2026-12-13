// Harbor Lantern entry point: speak agent-fun/replay/v2 (hello / batch /
// orders per slot) through the vendored SDK shim; all logic lives in
// strategy.ts.
import { runBot } from './vendor/makefun-bot.ts';
import { createBot } from './strategy.ts';

await runBot(createBot());

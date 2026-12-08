// Entry point for the Disiplin paper-trading bot (agent-fun/replay/v2).
//
// The grader runs `node /bot/main.ts`. Everything strategic lives in
// strategy.ts; this file only wires that strategy to the kit's SDK shim
// in vendor/, which owns the stdin/stdout wire protocol: one reply per
// batch, echoing its seq, with the account, positions and curve reserves
// already folded into the state the strategy reads.
//
// The bot is deterministic end to end (no clock, no randomness), so the
// two graded executions produce byte-identical action logs.

import { runBot } from './vendor/agentfun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));

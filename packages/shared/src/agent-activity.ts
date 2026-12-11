/** The `detail` of a `working` signal whose agent finished its own turn while
 * background work (subagents, tasks) still runs: its prompt takes input, but
 * the tool still counts it busy. It stays `working` for everything that waits
 * on busy work (reboot, lane reports); only the gated wake paste treats it
 * as able to take a line (wake-runtime.ts). */
export const MAIN_TURN_OVER = 'main turn over, background work running'
/** A native worker is still active. Unlike MAIN_TURN_OVER, this gives no
 * assurance that the parent's prompt is ready to accept pasted input. */
export const SUBAGENTS_WORKING = 'subagents working'
/** Antigravity reports the team is active even between worker turns. */
export const SWARM_ACTIVE = 'swarm active'
/** The `stateDetail` of an idle agent whose turn is over with background shells of its own still
 * running: their finish starts its next turn, so it is not finished yet. It still takes lines. */
export const BACKGROUND_SHELLS = 'background shells running'

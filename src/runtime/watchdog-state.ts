import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { atomicJson } from '../files.js';

const schema = z.object({ version: z.literal(1), restarts: z.array(z.number().int().nonnegative()).max(100),
  exhausted: z.boolean(), blockedReason: z.string().max(100).nullable(), lastWallAt: z.number().int().nonnegative(),
  run: z.object({ id: z.string().uuid(), pid: z.number().int().positive(), active: z.boolean() }).nullable() }).strict();
export type WatchdogState = z.infer<typeof schema>;
const filename = (dir: string) => join(dir, 'watchdog-state.local.json');
export function readWatchdogState(dir: string): WatchdogState {
  if (!existsSync(filename(dir))) return { version: 1, restarts: [], exhausted: false, blockedReason: null, lastWallAt: 0, run: null };
  try { return schema.parse(JSON.parse(readFileSync(filename(dir), 'utf8'))); }
  catch { throw new Error('Unreadable watchdog ledger; checked manual intervention required'); }
}
export class RestartLedger {
  state: WatchdogState;
  constructor(readonly dir: string, readonly limit = 3, readonly windowMs = 3_600_000, readonly now = () => Date.now()) {
    this.state = readWatchdogState(dir);
  }
  private save(): void { atomicJson(filename(this.dir), this.state); }
  private check(): number {
    const at = this.now();
    if (at + 5000 < this.state.lastWallAt) { this.state.blockedReason = 'clock-rollback'; this.save(); }
    if (this.state.exhausted || this.state.blockedReason) throw new Error('Watchdog paused: ' + (this.state.blockedReason ?? 'restart-budget-exhausted'));
    this.state.lastWallAt = Math.max(at, this.state.lastWallAt);
    this.state.restarts = this.state.restarts.filter(t => at - t < this.windowMs);
    return at;
  }
  consume(): void {
    const at = this.check();
    if (this.state.restarts.length >= this.limit) {
      this.state.exhausted = true; this.state.blockedReason = 'restart-budget-exhausted'; this.save();
      throw new Error('Host restart budget exhausted; checked manual Start required');
    }
    this.state.restarts.push(at); this.save();
  }
  begin(): void {
    this.check();
    // An unfinished supervisor run survives both process death and reboot.
    if (this.state.run?.active) this.consume();
    this.state.run = { id: randomUUID(), pid: process.pid, active: true }; this.save();
  }
  finish(reason?: string): void {
    if (this.state.run?.pid === process.pid) this.state.run.active = false;
    if (reason) this.state.blockedReason = reason;
    this.save();
  }
  resetAfterCheckedStart(): void {
    this.state = { version: 1, restarts: [], exhausted: false, blockedReason: null, lastWallAt: this.now(), run: null };
    this.save();
  }
}
export function watchdogBudget(dir: string): { used: number | null; limit: number; exhausted: boolean; reason: string | null } {
  try {
    const state = readWatchdogState(dir);
    return { used: state.restarts.filter(t => Date.now() - t < 3_600_000).length, limit: 3,
      exhausted: state.exhausted, reason: state.blockedReason };
  } catch { return { used: null, limit: 3, exhausted: true, reason: 'unreadable-watchdog-ledger' }; }
}

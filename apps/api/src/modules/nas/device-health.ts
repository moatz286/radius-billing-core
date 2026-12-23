export type DeviceStatus = 'online' | 'degraded' | 'offline' | 'unknown' | 'disabled';

export interface HealthInput {
  now: Date;
  isActive: boolean;
  /** The net-worker's last look at the router over its API. */
  probe: { at: Date | null; ok: boolean | null; cpuLoad: number | null; error?: string | null };
  /** The WireGuard tunnel as the hub reports it. Left out or `unknown`, it says nothing. */
  tunnel?: 'connected' | 'stale' | 'down' | 'never' | 'unknown';
  /** The newest accounting record from this router (it proves the tunnel and the router are alive). */
  lastAccountingAt: Date | null;
  /** Commands to this router that ran out of tries in the last hour (it did not answer a disconnect). */
  failedCommands: number;
}

export interface Health {
  status: DeviceStatus;
  /** Machine-readable, for the screen to translate. */
  reason: string;
}

/** A probe older than this is not trusted: the worker may be down, which says nothing about the router. */
export const PROBE_FRESH_MS = 5 * 60_000;
/** Interim updates arrive every few minutes while anyone is online. */
export const ACCOUNTING_FRESH_MS = 15 * 60_000;
export const HIGH_CPU = 90;
/** What the net-worker records when the router answers but does not take the stored login. */
export const LOGIN_REFUSED = 'The router refused the login';

/**
 * online: it answered a probe, or sent accounting, recently.
 * degraded: online, but overloaded, not obeying disconnects, or refusing the stored API login.
 * offline: the tunnel is down, or the latest probe failed, and no accounting is arriving.
 * unknown: nothing recent either way (no API login set up, or the worker is not probing).
 */
export function deviceHealth(i: HealthInput): Health {
  if (!i.isActive) return { status: 'disabled', reason: 'disabled' };
  const age = (d: Date | null) => (d ? i.now.getTime() - d.getTime() : Infinity);
  const probeFresh = age(i.probe.at) <= PROBE_FRESH_MS;
  const accountingFresh = age(i.lastAccountingAt) <= ACCOUNTING_FRESH_MS;

  const alive = (probeFresh && i.probe.ok === true) || accountingFresh;
  if (alive) {
    if (probeFresh && i.probe.ok === true && (i.probe.cpuLoad ?? 0) >= HIGH_CPU) return { status: 'degraded', reason: 'high_cpu' };
    if (i.failedCommands > 0) return { status: 'degraded', reason: 'commands_failing' };
    return { status: 'online', reason: probeFresh && i.probe.ok === true ? 'probe_ok' : 'accounting_recent' };
  }
  // The most specific cause first: with no tunnel nothing can work, and a refused login is not an unreachable router.
  if (i.tunnel === 'down' || i.tunnel === 'never') return { status: 'offline', reason: i.tunnel === 'never' ? 'tunnel_never' : 'tunnel_down' };
  if (probeFresh && i.probe.ok === false) return i.probe.error === LOGIN_REFUSED ? { status: 'degraded', reason: 'login_refused' } : { status: 'offline', reason: 'probe_failed' };
  return { status: 'unknown', reason: i.probe.at === null && i.lastAccountingAt === null ? 'no_data' : 'stale' };
}

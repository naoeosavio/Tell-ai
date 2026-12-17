/**
 * Stateful server-side chain runs for `POST /api/chain`.
 *
 * Pure in-memory store (only `crypto`), deliberately dependency-light
 * like `guards.ts` so `test/test-web-backend.js` loads it directly. The
 * server keeps the pending script: confirm payloads carry only a
 * `decisionId`/`approvalId`, `expectedVersion` and `approve`|`skip` (validated
 * by `validate_chain_decision_payload` from `@tell-ai/core` before any
 * transition here runs). Same `decisionId` + same verdict replays the stored
 * result without re-executing; a concurrent different verdict is a 409;
 * cancel invalidates the pending approval; entries expire after a TTL and a
 * restart drops every run (fail-closed, never resumed blindly).
 */

import crypto from 'crypto';

/** How long an idle run survives before reads report it as unknown. */
export const CHAIN_TTL_MS = 15 * 60 * 1000;

/**
 * Max model turns per run.
 *
 * Deliberately kept free of `@tell-ai/core` imports (this file stays
 * dependency-light so `test/test-web-backend.js` loads it directly). The
 * value equals the core default `DEFAULT_MAX_CHAIN_STEPS` — pinned by an
 * equality assertion in the backend harness — and stays a sandbox clamp even
 * though the CLI accepts up to `MAX_CHAIN_STEPS` rounds.
 */
export const CHAIN_MAX_ROUNDS = 8;

/** Max live chain runs kept in memory (admission ceiling, 15 min TTL each). */
export const CHAIN_MAX_RUNS = 16;

/** Max events kept per run (oldest replay entries drop first). */
export const CHAIN_MAX_EVENTS = 128;

/** Max stored messages per run (oldest model context drops first). */
export const CHAIN_MAX_MESSAGES = 256;

/** Max stored chars per run text, message or event field (same as the core context cap). */
export const CHAIN_MAX_TEXT_CHARS = 64 * 1024;

/** Longest a replay GET may hold for the next change (`?wait=`, task_094). */
export const CHAIN_WAIT_MAX_SECONDS = 25;

/** Failure text for a silently empty completion (STR-6 choke point). */
export const EMPTY_RESPONSE_MESSAGE = 'Model error: empty response (no visible answer)';

/** Run ids are server-generated UUIDs, never client-supplied paths. */
export const CHAIN_RUN_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Lifecycle of one chain run. `denied` is folded into `completed` events. */
export type ChainRunStatus = 'running' | 'awaiting_approval' | 'completed' | 'cancelled' | 'failed';

/** Observable event kinds kept per run (replay source for `GET /api/chain/:runId`). */
export type ChainEventType =
  | 'message'
  | 'approval_requested'
  | 'approved'
  | 'skipped'
  | 'denied'
  | 'executed'
  | 'failed'
  | 'cancelled'
  | 'completed'
  | 'error';

/** One sequenced fact inside a run (monotonic `seq`, never reused). */
export type ChainEvent = {
  seq: number;
  type: ChainEventType;
  at: string;
  text?: string;
  script?: string;
  output?: string;
  exitCode?: number;
  decisionId?: string;
};

/** Server-kept pending approval (the client never supplies the script). */
export type ChainPending = {
  decisionId: string;
  script: string;
  scriptHash: string;
  expectedVersion: number;
  createdAt: number;
  /** Optional server-kept risk reason, shown on the confirm card when present. */
  risk?: string;
  /** Model justification when this park is a one-shot escalation (WEB-14). */
  escalation?: string;
};

/** Approval level for nested delegation (v2): parent or child. */
export type ChainApprovalLevel = 'parent' | 'child';

/** Stored verdict for one decided approval (idempotency + conflict source). */
export type ChainVerdict = 'approve' | 'skip';

/** Chat turn kept inside the run (model context, server-side only). */
export type ChainMessage = {
  role: 'user' | 'assistant';
  content: string;
};

/** Public snapshot served by `GET /api/chain/:runId` (replay-friendly). */
export type ChainRunSnapshot = {
  runId: string;
  status: ChainRunStatus;
  version: number;
  rounds: number;
  text: string;
  events: ChainEvent[];
  pending: { decisionId: string; script: string; expectedVersion: number; risk?: string; escalation?: string } | null;
  /** Second slot for nested delegation (v2): child approval while parent waits. */
  childPending: {
    decisionId: string;
    script: string;
    expectedVersion: number;
    risk?: string;
    escalation?: string;
  } | null;
};

/** Machine-readable reason for a rejected confirm transition. */
export type ChainConfirmError =
  | 'unknown_run'
  | 'run_cancelled'
  | 'no_pending_approval'
  | 'unknown_decision'
  | 'stale_version'
  | 'script_changed'
  | 'conflicting_decision'
  | 'decision_in_flight';

/** Outcome of the atomic confirm gate (runs before any execution). */
export type ChainConfirmGate =
  | { ok: true; script: string }
  | { ok: true; idempotent: true; snapshot: ChainRunSnapshot }
  | { ok: false; error: ChainConfirmError };

/** Options for `createChainStore` (all optional, test-injectable clock). */
export type ChainStoreOptions = {
  /** Idle TTL in ms (defaults to `CHAIN_TTL_MS`). */
  ttlMs?: number;
  /** Clock in ms (defaults to `Date.now`, injectable for TTL tests). */
  now?: () => number;
  /** Max live runs (defaults to `CHAIN_MAX_RUNS`). */
  maxRuns?: number;
  /** Max events per run (defaults to `CHAIN_MAX_EVENTS`). */
  maxEvents?: number;
  /** Max stored messages per run (defaults to `CHAIN_MAX_MESSAGES`). */
  maxMessages?: number;
  /** Max stored chars per text field (defaults to `CHAIN_MAX_TEXT_CHARS`). */
  maxTextChars?: number;
};

type DecidedEntry = {
  verdict: ChainVerdict;
  expectedVersion: number;
  inFlight: boolean;
  snapshot: ChainRunSnapshot | null;
};

type ChainRun = {
  runId: string;
  status: ChainRunStatus;
  version: number;
  rounds: number;
  text: string;
  messages: ChainMessage[];
  events: ChainEvent[];
  /** Next event sequence (survives oldest-event drops, never reused). */
  nextSeq: number;
  pending: ChainPending | null;
  childPending: ChainPending | null;
  decided: Record<string, DecidedEntry>;
  /** True once the final-answer request ran (one per run, F7). */
  finalAsked: boolean;
  createdAt: number;
  updatedAt: number;
};

/**
 * Hashes a pending script (TOCTOU guard: the hash at request time must match
 * the hash at confirm time, otherwise the run changed under the client).
 *
 * @param script - Server-kept pending script.
 * @returns Hex sha256 of the script.
 */
export function hashChainScript(script: string): string {
  return crypto.createHash('sha256').update(script, 'utf8').digest('hex');
}

/**
 * Creates an independent in-memory chain store (no globals, no singletons).
 *
 * @param options - Idle TTL and clock overrides (tests inject `now`).
 * @returns The store handle (create/get/transition/cancel/snapshot).
 */
export function createChainStore(options: ChainStoreOptions = {}): {
  createRun(messages: ChainMessage[]): ChainRunSnapshot;
  getRun(runId: string): ChainRunSnapshot | null;
  /**
   * Long-poll one run (task_094): resolves with the fresh snapshot at the
   * next version bump, at terminal status, or when the timeout passes —
   * whichever comes first. `null` only for an unknown/expired run.
   */
  waitForChange(runId: string, sinceVersion: number, timeoutMs: number): Promise<ChainRunSnapshot | null>;
  /** Internal turn context for the server loop (snapshots stay replay-only). */
  messagesOf(runId: string): Array<{ role: 'user' | 'assistant'; content: string }>;
  appendEvent(runId: string, event: Omit<ChainEvent, 'seq' | 'at'>): ChainEvent | null;
  pushMessage(runId: string, message: ChainMessage): boolean;
  setText(runId: string, text: string): boolean;
  countRound(runId: string): boolean;
  /** Marks the final-answer request done (idempotent, F7); false on unknown run. */
  markFinalAsked(runId: string): boolean;
  requestApproval(
    runId: string,
    script: string,
    level?: ChainApprovalLevel,
    risk?: string,
    escalation?: string,
  ): ChainPending | null;
  tryBeginConfirm(
    runId: string,
    validated: { decision_id: string; expected_version: number; decision: ChainVerdict },
  ): ChainConfirmGate;
  finishConfirm(
    runId: string,
    decisionId: string,
    outcome: Omit<ChainEvent, 'seq' | 'at' | 'decisionId'> & { status: ChainRunStatus },
  ): ChainRunSnapshot | null;
  /**
   * Refreshes the stored idempotency snapshot after the post-confirm
   * continuation appended its own events (so a retry replays exactly what
   * the first confirm answered, never a stale prefix and never a re-run).
   */
  settleDecision(runId: string, decisionId: string): ChainRunSnapshot | null;
  /**
   * Completes a run. A silently empty completion (empty text and no
   * visible event content) converts to `failed` instead (STR-6).
   */
  completeRun(runId: string, text?: string, eventText?: string): ChainRunSnapshot | null;
  failRun(runId: string, text: string): ChainRunSnapshot | null;
  cancelRun(runId: string): ChainRunSnapshot | null;
  size(): number;
} {
  const ttlMs = options.ttlMs ?? CHAIN_TTL_MS;
  const now = options.now ?? Date.now;
  const maxRuns = options.maxRuns ?? CHAIN_MAX_RUNS;
  const maxEvents = options.maxEvents ?? CHAIN_MAX_EVENTS;
  const maxMessages = options.maxMessages ?? CHAIN_MAX_MESSAGES;
  const maxTextChars = options.maxTextChars ?? CHAIN_MAX_TEXT_CHARS;
  const runs = new Map<string, ChainRun>();
  /** Long-poll waiters per run (task_094); signalled on every stamp. */
  const change_waiters = new Map<string, Set<() => void>>();

  /**
   * Wakes every long-poll waiter of one run (called from `stamp`).
   *
   * @param runId - Run whose version just moved.
   */
  function notify_change_waiters(runId: string): void {
    const waiters = change_waiters.get(runId);
    if (waiters === undefined) {
      // Nobody is holding this run — nothing to wake.
    } else {
      change_waiters.delete(runId);
      for (const signal of [...waiters]) signal();
    }
  }

  /**
   * Cuts one stored text field to its budget (fail-closed memory bound).
   *
   * @param value - Text to bound.
   * @returns The text, or its prefix when it exceeds the budget.
   */
  function clampText(value: string): string {
    if (value.length > maxTextChars) {
      return value.slice(0, maxTextChars);
    } else {
      return value;
    }
  }

  /**
   * Bounds the free-text fields of one event before it is stored.
   *
   * @param event - Event as passed to `appendEvent` or `finishConfirm`.
   * @returns The event with every long field cut to the budget.
   */
  function clampEvent(event: Omit<ChainEvent, 'seq' | 'at'>): Omit<ChainEvent, 'seq' | 'at'> {
    let bounded = event;
    if (event.text !== undefined) {
      bounded = { ...bounded, text: clampText(event.text) };
    } else {
      // No text to bound.
    }
    if (event.script !== undefined) {
      bounded = { ...bounded, script: clampText(event.script) };
    } else {
      // No script to bound.
    }
    if (event.output !== undefined) {
      bounded = { ...bounded, output: clampText(event.output) };
    } else {
      // No output to bound.
    }
    return bounded;
  }

  function isExpired(run: ChainRun, at: number): boolean {
    const has_in_flight_confirm = Object.values(run.decided).some((entry) => entry.inFlight);
    if (has_in_flight_confirm) {
      // A confirm in flight (approved command still executing) is never
      // reaped: expiry waits until the decision settles (WEB-10).
      return false;
    } else {
      return at - run.updatedAt > ttlMs;
    }
  }

  /**
   * Drops every run whose TTL has passed.
   *
   * Without this sweep an expired run would live in the map until someone
   * asked for that exact id again — an unbounded leak (each run holds the
   * whole client message history plus every event).
   *
   * @returns The number of reaped runs.
   */
  function pruneExpired(): number {
    const at = now();
    let reaped = 0;
    for (const [runId, run] of runs) {
      if (isExpired(run, at)) {
        runs.delete(runId);
        notify_change_waiters(runId);
        reaped += 1;
      }
    }
    return reaped;
  }

  function takeSnapshot(run: ChainRun): ChainRunSnapshot {
    return {
      runId: run.runId,
      status: run.status,
      version: run.version,
      rounds: run.rounds,
      text: run.text,
      events: run.events.map((event) => ({ ...event })),
      pending: run.pending
        ? {
            decisionId: run.pending.decisionId,
            script: run.pending.script,
            expectedVersion: run.pending.expectedVersion,
            // Optional: cards render without the line when no reason was kept.
            ...(run.pending.risk !== undefined ? { risk: run.pending.risk } : {}),
            ...(run.pending.escalation !== undefined ? { escalation: run.pending.escalation } : {}),
          }
        : null,
      childPending: run.childPending
        ? {
            decisionId: run.childPending.decisionId,
            script: run.childPending.script,
            expectedVersion: run.childPending.expectedVersion,
            ...(run.childPending.risk !== undefined ? { risk: run.childPending.risk } : {}),
            ...(run.childPending.escalation !== undefined ? { escalation: run.childPending.escalation } : {}),
          }
        : null,
    };
  }

  function live(runId: string): ChainRun | null {
    if (!CHAIN_RUN_ID_PATTERN.test(runId)) {
      return null;
    } else {
      const run = runs.get(runId);
      if (run === undefined) {
        return null;
      } else if (isExpired(run, now())) {
        runs.delete(runId);
        notify_change_waiters(runId);
        return null;
      } else {
        return run;
      }
    }
  }

  function stamp(run: ChainRun, event: Omit<ChainEvent, 'seq' | 'at'>): ChainEvent {
    if (run.events.length >= maxEvents) {
      run.events.shift();
    } else {
      // Room for one more event.
    }
    const stamped: ChainEvent = {
      ...clampEvent(event),
      seq: run.nextSeq,
      at: new Date(now()).toISOString(),
    };
    run.nextSeq += 1;
    run.events.push(stamped);
    run.version += 1;
    run.updatedAt = now();
    notify_change_waiters(run.runId);
    return { ...stamped };
  }

  /**
   * Whether anything visible ever landed on the run.
   *
   * Executed/failed commands count, and so does any event carrying text
   * (a denial explanation, a research record). An empty `message` event
   * does not.
   *
   * @param run - The run to inspect.
   * @returns True when the run has visible content.
   */
  function has_visible_content(run: ChainRun): boolean {
    return run.events.some(
      (event) => event.type === 'executed' || event.type === 'failed' || (event.text?.trim() ?? '') !== '',
    );
  }

  /**
   * Marks a live run failed: terminal error event, pending cards dropped.
   *
   * @param run - The live run to fail.
   * @param text - Failure text kept as the run text and the error event.
   * @returns The failed snapshot.
   */
  function mark_failed(run: ChainRun, text: string): ChainRunSnapshot {
    run.text = clampText(text);
    stamp(run, { type: 'error', text: clampText(text) });
    run.status = 'failed';
    run.pending = null;
    run.childPending = null;
    run.updatedAt = now();
    return takeSnapshot(run);
  }

  return {
    createRun(messages: ChainMessage[]): ChainRunSnapshot {
      pruneExpired();
      if (runs.size >= maxRuns) {
        throw new Error(`chain run limit reached (${maxRuns})`);
      } else {
        // Admission under the cap — keep the run below.
      }
      const at = now();
      const run: ChainRun = {
        runId: crypto.randomUUID(),
        status: 'running',
        version: 0,
        rounds: 0,
        text: '',
        messages: messages.map((message) => ({ ...message, content: clampText(message.content) })).slice(-maxMessages),
        events: [],
        nextSeq: 0,
        pending: null,
        childPending: null,
        decided: {},
        finalAsked: false,
        createdAt: at,
        updatedAt: at,
      };
      runs.set(run.runId, run);
      return takeSnapshot(run);
    },

    getRun(runId: string): ChainRunSnapshot | null {
      const run = live(runId);
      if (run === null) {
        return null;
      } else {
        return takeSnapshot(run);
      }
    },

    async waitForChange(runId: string, sinceVersion: number, timeoutMs: number): Promise<ChainRunSnapshot | null> {
      const run = live(runId);
      if (run === null) {
        return null;
      } else if (
        timeoutMs <= 0 ||
        run.version !== sinceVersion ||
        run.status === 'completed' ||
        run.status === 'failed' ||
        run.status === 'cancelled'
      ) {
        return takeSnapshot(run);
      } else {
        // Park until the next stamp (or the timeout). The snapshot is taken
        // after the await, so it always reflects the finished mutation.
        await new Promise<void>((resolve) => {
          const waiters = change_waiters.get(runId) ?? new Set<() => void>();
          function unregister(): void {
            waiters.delete(done);
            if (waiters.size === 0) {
              change_waiters.delete(runId);
            } else {
              // Other waiters of this run are still parked.
            }
          }
          function done(): void {
            unregister();
            resolve();
          }
          // No unref: a pending wait is a real operation and must hold the
          // loop until it resolves (bounded by the caller's timeout).
          setTimeout(done, timeoutMs);
          waiters.add(done);
          change_waiters.set(runId, waiters);
        });
        const fresh = live(runId);
        if (fresh === null) {
          return null;
        } else {
          return takeSnapshot(fresh);
        }
      }
    },

    messagesOf(runId: string): Array<{ role: 'user' | 'assistant'; content: string }> {
      const run = live(runId);
      if (run === null) {
        return [];
      } else {
        return run.messages.map((message) => ({ ...message }));
      }
    },

    appendEvent(runId: string, event: Omit<ChainEvent, 'seq' | 'at'>): ChainEvent | null {
      const run = live(runId);
      if (run === null) {
        return null;
      } else {
        return stamp(run, event);
      }
    },

    pushMessage(runId: string, message: ChainMessage): boolean {
      const run = live(runId);
      if (run === null) {
        return false;
      } else {
        if (run.messages.length >= maxMessages) {
          run.messages.shift();
        } else {
          // Room for one more message.
        }
        run.messages.push({ ...message, content: clampText(message.content) });
        run.updatedAt = now();
        return true;
      }
    },

    setText(runId: string, text: string): boolean {
      const run = live(runId);
      if (run === null) {
        return false;
      } else {
        run.text = clampText(text);
        run.updatedAt = now();
        return true;
      }
    },

    countRound(runId: string): boolean {
      const run = live(runId);
      if (run === null) {
        return false;
      } else {
        run.rounds += 1;
        run.updatedAt = now();
        return true;
      }
    },

    markFinalAsked(runId: string): boolean {
      const run = live(runId);
      if (run === null) {
        return false;
      } else if (run.finalAsked) {
        return false;
      } else {
        run.finalAsked = true;
        run.updatedAt = now();
        return true;
      }
    },

    requestApproval(
      runId: string,
      script: string,
      level: ChainApprovalLevel = 'parent',
      risk?: string,
      escalation?: string,
    ): ChainPending | null {
      const run = live(runId);
      if (run === null) {
        return null;
      } else if (script.length > maxTextChars) {
        return null;
      } else if (level === 'child') {
        if ((run.status !== 'running' && run.status !== 'awaiting_approval') || run.childPending !== null) {
          return null;
        } else {
          stamp(run, { type: 'approval_requested', script });
          const pending: ChainPending = {
            decisionId: crypto.randomUUID(),
            script,
            scriptHash: hashChainScript(script),
            expectedVersion: run.version,
            createdAt: now(),
            ...(risk !== undefined ? { risk } : {}),
            ...(escalation !== undefined ? { escalation } : {}),
          };
          run.childPending = pending;
          // Child activity moves the version: refresh the outstanding
          // parent so a fresh snapshot stays confirmable (no silent brick).
          if (run.pending !== null) {
            run.pending.expectedVersion = run.version;
          }
          run.status = 'awaiting_approval';
          run.updatedAt = now();
          return { ...pending };
        }
      } else {
        if (run.status !== 'running' || run.pending !== null) {
          return null;
        } else {
          stamp(run, { type: 'approval_requested', script });
          const pending: ChainPending = {
            decisionId: crypto.randomUUID(),
            script,
            scriptHash: hashChainScript(script),
            expectedVersion: run.version,
            createdAt: now(),
            ...(risk !== undefined ? { risk } : {}),
            ...(escalation !== undefined ? { escalation } : {}),
          };
          run.pending = pending;
          run.status = 'awaiting_approval';
          run.updatedAt = now();
          return { ...pending };
        }
      }
    },

    tryBeginConfirm(
      runId: string,
      validated: { decision_id: string; expected_version: number; decision: ChainVerdict },
    ): ChainConfirmGate {
      const run = live(runId);
      if (run === null) {
        return { ok: false, error: 'unknown_run' };
      } else if (run.status === 'cancelled') {
        return { ok: false, error: 'run_cancelled' };
      } else {
        const previous = run.decided[validated.decision_id];
        if (previous !== undefined) {
          if (previous.inFlight) {
            return { ok: false, error: 'decision_in_flight' };
          } else if (previous.verdict !== validated.decision) {
            return { ok: false, error: 'conflicting_decision' };
          } else if (previous.snapshot === null) {
            return { ok: false, error: 'conflicting_decision' };
          } else {
            return { ok: true, idempotent: true, snapshot: previous.snapshot };
          }
        } else {
          const parentMatch = run.pending?.decisionId === validated.decision_id ? run.pending : null;
          const childMatch = run.childPending?.decisionId === validated.decision_id ? run.childPending : null;
          const pending = parentMatch ?? childMatch;
          if (run.status !== 'awaiting_approval' || (run.pending === null && run.childPending === null)) {
            return { ok: false, error: 'no_pending_approval' };
          } else if (pending === null) {
            return { ok: false, error: 'unknown_decision' };
          } else if (
            pending.expectedVersion !== validated.expected_version ||
            run.version !== validated.expected_version
          ) {
            return { ok: false, error: 'stale_version' };
          } else if (pending.scriptHash !== hashChainScript(pending.script)) {
            return { ok: false, error: 'script_changed' };
          } else {
            run.decided[validated.decision_id] = {
              verdict: validated.decision,
              expectedVersion: validated.expected_version,
              inFlight: true,
              snapshot: null,
            };
            run.updatedAt = now();
            return { ok: true, script: pending.script };
          }
        }
      }
    },

    finishConfirm(
      runId: string,
      decisionId: string,
      outcome: Omit<ChainEvent, 'seq' | 'at' | 'decisionId'> & { status: ChainRunStatus },
    ): ChainRunSnapshot | null {
      const run = live(runId);
      const entry = run?.decided[decisionId];
      if (run === undefined || run === null || entry === undefined || !entry.inFlight) {
        return null;
      } else {
        // A terminal state that landed mid-flight wins: the outcome event is
        // dropped, so `cancelled`/`completed`/`failed` stays the last event
        // (WEB-5: no `executed` after it; WEB-9: terminal never flips back
        // to running).
        const wasTerminal = run.status === 'cancelled' || run.status === 'completed' || run.status === 'failed';
        const isChild = run.childPending?.decisionId === decisionId;
        const isParent = run.pending?.decisionId === decisionId;
        if (wasTerminal) {
          // Terminal already — nothing is stamped after the terminal event.
        } else {
          stamp(run, { ...outcome, decisionId });
        }
        if (isParent) {
          run.pending = null;
        } else if (isChild) {
          run.childPending = null;
        } else {
          // Pending already moved on — keep the stored outcome only.
        }
        // Finishing one level moves the version: refresh the outstanding
        // level so a fresh snapshot stays confirmable (no silent brick).
        if (isChild && run.pending !== null) {
          run.pending.expectedVersion = run.version;
        } else if (isParent && run.childPending !== null) {
          run.childPending.expectedVersion = run.version;
        } else {
          // No outstanding level to refresh.
        }
        if (wasTerminal) {
          // Keep the terminal status exactly as it is.
        } else if (isChild) {
          // Child confirm never completes the parent: restore the
          // parent-driven state (still awaiting when the parent waits,
          // running otherwise) unless the outcome already failed it.
          if (outcome.status === 'failed' || outcome.status === 'cancelled') {
            run.status = outcome.status;
          } else if (run.pending !== null) {
            run.status = 'awaiting_approval';
          } else {
            run.status = 'running';
          }
        } else {
          if (outcome.status === 'completed' || outcome.status === 'failed' || outcome.status === 'cancelled') {
            run.status = outcome.status;
          } else if (run.childPending !== null) {
            run.status = 'awaiting_approval';
          } else {
            run.status = outcome.status;
          }
        }
        run.updatedAt = now();
        const snapshot = takeSnapshot(run);
        entry.inFlight = false;
        entry.snapshot = snapshot;
        return snapshot;
      }
    },

    settleDecision(runId: string, decisionId: string): ChainRunSnapshot | null {
      const run = live(runId);
      const entry = run?.decided[decisionId];
      if (run === undefined || run === null || entry === undefined || entry.inFlight) {
        return null;
      } else {
        const snapshot = takeSnapshot(run);
        entry.snapshot = snapshot;
        return snapshot;
      }
    },

    completeRun(runId: string, text?: string, eventText?: string): ChainRunSnapshot | null {
      const run = live(runId);
      if (run === null) {
        return null;
      } else if (run.status === 'cancelled' || run.status === 'completed' || run.status === 'failed') {
        // Terminal is terminal: completing never resurrects the run and
        // never stamps a second `completed` event (WEB-11).
        return takeSnapshot(run);
      } else {
        const effective_text = text !== undefined ? text : run.text;
        if (effective_text.trim() === '' && !has_visible_content(run)) {
          // STR-6 choke point: every completion path funnels through here,
          // so a silently empty run can never complete — it fails with the
          // consultable snapshot instead. Runs with any visible content
          // (a denial explanation, an executed command) complete normally.
          return mark_failed(run, EMPTY_RESPONSE_MESSAGE);
        } else {
          if (text !== undefined) {
            run.text = clampText(text);
          } else {
            // Keep the last assistant text.
          }
          stamp(run, {
            type: 'completed',
            ...(eventText !== undefined ? { text: clampText(eventText) } : {}),
          });
          run.status = 'completed';
          run.pending = null;
          run.childPending = null;
          run.updatedAt = now();
          return takeSnapshot(run);
        }
      }
    },

    failRun(runId: string, text: string): ChainRunSnapshot | null {
      const run = live(runId);
      if (run === null) {
        return null;
      } else if (run.status === 'cancelled' || run.status === 'completed' || run.status === 'failed') {
        // Terminal is terminal: failing never overwrites a completed,
        // failed or cancelled run with a second terminal event.
        return takeSnapshot(run);
      } else {
        return mark_failed(run, text);
      }
    },

    cancelRun(runId: string): ChainRunSnapshot | null {
      const run = live(runId);
      if (run === null) {
        return null;
      } else if (run.status === 'completed' || run.status === 'failed' || run.status === 'cancelled') {
        return takeSnapshot(run);
      } else {
        stamp(run, { type: 'cancelled' });
        run.status = 'cancelled';
        run.pending = null;
        run.childPending = null;
        run.updatedAt = now();
        return takeSnapshot(run);
      }
    },

    size(): number {
      pruneExpired();
      return runs.size;
    },
  };
}

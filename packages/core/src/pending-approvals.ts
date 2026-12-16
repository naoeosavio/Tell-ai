/**
 * Pending approvals for delegated children (browser-safe, no builtins).
 *
 * The core `ApprovalPort` already parks by returning a promise. What every
 * host reimplements is the lifecycle around the park: decision ids, idempotent
 * confirm (same id + same verdict replays), and fail-closed cancel. This helper
 * owns exactly that. Transport stays in the host: HTTP status, TTL sweeps,
 * rate limits and concurrency caps never move here.
 *
 * Each decision id is unique in the instance. A duplicate id from `make_id`
 * never overwrites a waiter. An empty, non-string or throwing factory
 * resolves the park as `denied` with no waiter. Node hosts inject
 * `crypto.randomUUID()` as `make_id`; the default also uses it when the
 * host provides the global.
 */

import type { ApprovalDecision, ApprovalPort, RiskAssessment } from './runtime-api';

/** Idempotent confirm outcome (replay never re-executes). */
export type PendingConfirmResult = { ok: true; replay: boolean } | { ok: false; reason: 'unknown' | 'conflict' };

/** Outstanding approval (for host TTL/debug surfaces). */
export type PendingApproval = {
  /** Stable decision id for this park. */
  decision_id: string;
  /** Script waiting for a verdict. */
  script: string;
  /** Advisory risk assessment from the approval request, when the runtime sent one. */
  risk?: RiskAssessment | undefined;
  /** Model justification for a one-shot escalation, when present. */
  escalation?: string | undefined;
};

/** Parking approval port with idempotent confirm (created by `create_pending_approvals`). */
export type PendingApprovals = {
  /** Parks one script until `confirm` (or `cancel_all`) resolves it. */
  approval: ApprovalPort;
  /** Outstanding parks (for host TTL/debug surfaces). */
  pending: () => PendingApproval[];
  /** Resolves one park; same id + same verdict replays. */
  confirm: (decision_id: string, verdict: ApprovalDecision) => PendingConfirmResult;
  /** Denies every outstanding park (TTL/cancel/restart, fail-closed). */
  cancel_all: () => void;
};

/** Options for `create_pending_approvals` (all optional). */
export type PendingApprovalsOptions = {
  /**
   * Id factory. The default uses `crypto.randomUUID()` when the host provides
   * the global; else a per-instance counter (`pending-N`). A duplicate value
   * is made unique here; it never overwrites a waiter. An empty, non-string
   * or throwing factory resolves the park as `denied` with no waiter.
   */
  make_id?: (() => string) | undefined;
  /** Observer for a fresh park (host returns 202/asks from here). */
  on_request?:
    | ((event: {
        decision_id: string;
        script: string;
        risk?: RiskAssessment | undefined;
        escalation?: string | undefined;
      }) => void)
    | undefined;
  /**
   * Cause reporter for a failed park (broken factory or throwing observer).
   * The park still resolves `denied`; the hook only makes the cause visible
   * to the host. Without the hook, the denial is the only signal.
   */
  on_error?: ((error: unknown) => void) | undefined;
};

/**
 * Creates a parking approval port with idempotent confirm.
 *
 * Each call parks until `confirm` (or `cancel_all`) resolves it. Confirming an
 * unknown id is `unknown`; confirming a decided id with another verdict is
 * `conflict`; the same verdict replays without touching the waiter.
 *
 * @param options - Optional id factory and request observer.
 * @returns The parking approval plus its lifecycle.
 */
export function create_pending_approvals(options: PendingApprovalsOptions = {}): PendingApprovals {
  const make_id = options.make_id;
  const on_request = options.on_request;
  const on_error = options.on_error;
  let counter = 0;
  const waiters = new Map<
    string,
    {
      script: string;
      risk?: RiskAssessment | undefined;
      escalation?: string | undefined;
      resolve: (verdict: ApprovalDecision) => void;
    }
  >();
  const decided = new Map<string, ApprovalDecision>();

  function default_id(): string {
    const web_crypto = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
    if (web_crypto !== undefined && web_crypto.randomUUID !== undefined) {
      return web_crypto.randomUUID();
    } else {
      // No crypto global (non-secure context): fall back to the counter.
      counter += 1;
      return `pending-${counter}`;
    }
  }

  function next_id(): string {
    const base = make_id !== undefined ? make_id() : default_id();
    if (typeof base !== 'string' || base.length === 0) {
      // A JS host broke the factory contract. Fail closed before any park:
      // no waiter is registered and no script can execute under a bad id.
      throw new TypeError('make_id must return a non-empty string');
    } else {
      // Non-empty string id — a duplicate is made unique below.
    }
    const stem = base;
    let candidate = stem;
    while (waiters.has(candidate) || decided.has(candidate)) {
      counter += 1;
      candidate = `${stem}-${counter}`;
    }
    return candidate;
  }

  function report_error(error: unknown): void {
    if (on_error !== undefined) {
      try {
        on_error(error);
      } catch {
        // A broken error hook never changes the verdict.
      }
    } else {
      // No hook — the denial alone signals the failure to the host.
    }
  }

  async function approval(request: Parameters<ApprovalPort>[0]): Promise<ApprovalDecision> {
    let decision_id: string;
    try {
      decision_id = next_id();
    } catch (error) {
      // Broken id factory (empty, non-string or throwing). Fail closed:
      // the script is denied and no waiter is registered.
      report_error(error);
      return 'denied';
    }
    const parked = new Promise<ApprovalDecision>((resolve) => {
      waiters.set(decision_id, {
        script: request.script,
        ...(request.risk !== undefined ? { risk: request.risk } : {}),
        ...(request.escalation !== undefined ? { escalation: request.escalation } : {}),
        resolve,
      });
    });
    if (on_request !== undefined) {
      try {
        on_request({
          decision_id,
          script: request.script,
          ...(request.risk !== undefined ? { risk: request.risk } : {}),
          ...(request.escalation !== undefined ? { escalation: request.escalation } : {}),
        });
      } catch (error) {
        // Fail closed: a host that cannot take the park gets a denial.
        waiters.delete(decision_id);
        report_error(error);
        return 'denied';
      }
    } else {
      // No observer — the host polls `pending()` instead.
    }
    return parked;
  }

  function pending(): PendingApproval[] {
    const out: PendingApproval[] = [];
    for (const [decision_id, waiter] of waiters) {
      out.push({
        decision_id,
        script: waiter.script,
        ...(waiter.risk !== undefined ? { risk: waiter.risk } : {}),
        ...(waiter.escalation !== undefined ? { escalation: waiter.escalation } : {}),
      });
    }
    return out;
  }

  function confirm(decision_id: string, verdict: ApprovalDecision): PendingConfirmResult {
    const prior = decided.get(decision_id);
    if (prior !== undefined) {
      if (prior === verdict) {
        return { ok: true, replay: true };
      } else {
        return { ok: false, reason: 'conflict' };
      }
    } else {
      const waiter = waiters.get(decision_id);
      if (waiter === undefined) {
        return { ok: false, reason: 'unknown' };
      } else {
        waiters.delete(decision_id);
        decided.set(decision_id, verdict);
        waiter.resolve(verdict);
        return { ok: true, replay: false };
      }
    }
  }

  function cancel_all(): void {
    for (const [decision_id, waiter] of [...waiters]) {
      waiters.delete(decision_id);
      decided.set(decision_id, 'denied');
      waiter.resolve('denied');
    }
  }

  return { approval, pending, confirm, cancel_all };
}

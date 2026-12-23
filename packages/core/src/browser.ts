/**
 * Browser-safe surface of `@tell-ai/core`.
 *
 * Only modules with zero builtin imports (bare or `node:`-prefixed) and zero
 * module-scope environment access may be re-exported here. `runtime-api` is
 * in because its only SDK dependency is the dependency-free `@tell-ai/sdk/pure`
 * entry (tags, system prompt, wire constants — no provider, no network), so
 * it adds no provider graph and no builtin. `loop` is import-pure (the
 * single-turn runner arrives injected). `exec`, `paths`, `project-context` and
 * `sdk-config` are Node-only and stay out (builtins / filesystem / env).
 * The `test-core-package.js` gate fails the build if this entry ever gains a
 * builtin import; `test-core-browser.js` proves the bundle runs with no Node
 * globals. Browser callers must pass environment records explicitly
 * (`load_env_layer`, `runtime_env_from_process`) and inject the model/storage
 * ports (no executor in the browser — commands are reported, never run); the
 * `process.env` defaults exist only on Node.
 */

export { createLocalStorageAdapter } from './browser-runtime';
export type { ChainDecision, ChainDecisionPayload, ChainDecisionValidation } from './chain-decision';
export { validate_chain_decision_payload } from './chain-decision';
export type { ConfigLayer, CoreConfig, CoreHost, ResolvedConfigInput } from './config';
export { HOST_DEFAULT_MODEL, load_env_layer, resolve_core_config } from './config';
export { CUSTOM_SYSTEM_PREFIX, compose_custom_system } from './custom-system';
export type {
  ChildDecision,
  ChildFamily,
  DelegationChildEnv,
  DelegationChildEvent,
  DelegationOutcome,
  DelegationRefusalReason,
  DelegationRequest,
  DelegationResult,
  DelegationRunner,
  DelegationRunnerOptions,
  DelegationStats,
} from './delegation';
export {
  build_child_message,
  child_system_prompt,
  create_child_approval,
  decide_child_command,
  format_child_project_context,
  is_broad_destructive_script,
} from './delegation';
export type {
  DelegationDisplay,
  DelegationDisplayOptions,
  DelegationSummary,
  DisplayEvent,
  DisplayFacts,
  DisplayGlyphs,
  DisplayTheme,
  TextAnimation,
  TextAnimationOptions,
} from './delegation-display';
export {
  create_delegation_display,
  create_text_animation,
  fit_round_line,
  format_child_event_lines,
  format_delegation_line,
  format_duration,
  format_facts,
  indent_record,
  MAX_ANIMATION_RATE,
  MIN_ANIMATION_RATE,
  one_line,
  SPINNER_FRAMES,
  SPINNER_RATE,
  THINKING_FRAMES,
  THINKING_RATE,
} from './delegation-display';
export type { DelegationPromptMode } from './delegation-prompt';
export { delegation_prompt_section } from './delegation-prompt';
export type { DelegationFacts, DelegationStatus } from './delegation-status';
export { delegation_budget_notice, derive_delegation_status } from './delegation-status';
export type {
  DelegationBlock,
  DelegationKind,
} from './delegation-tags';
export {
  delegation_kind,
  extract_delegation,
  find_blocks,
  strip_delegation_tags,
} from './delegation-tags';
export type { CoreLoopOptions } from './loop';
export {
  CHAIN_LIMIT_NOTICE,
  CONTINUE_INSTRUCTION,
  chain_limit_notice,
  DELEGATION_REFUSED_FOLLOW_UP,
  LOOP_MAX_ROUNDS,
  run_primitive_loop,
} from './loop';
export type {
  CommandFeedbackKind,
  CommandFeedbackOptions,
  ParsedCommandFeedback,
} from './loop-feedback';
export {
  CANCELLED_HEADER,
  COMMAND_DENIED_INSTRUCTION,
  COMMAND_DENIED_PREAMBLE,
  COMMAND_FEEDBACK_FAILED_PREAMBLE,
  COMMAND_FEEDBACK_INSTRUCTION,
  COMMAND_SKIPPED_PREAMBLE,
  ESCALATION_HEADER,
  ESCALATION_HINT,
  EXECUTED_HEADER,
  extract_escalation_justification,
  format_cancelled_command,
  format_command_feedback,
  format_command_result,
  format_command_skipped,
  format_denied_feedback,
  format_escalation_request,
  format_executed_command,
  format_failed_command,
  format_ignored_command,
  format_research_result,
  format_skipped_feedback,
  format_subtask_result,
  IGNORED_HEADER,
  is_delegation_record_header,
  OUTPUT_SEPARATOR,
  parse_command_feedback,
  RESEARCH_HEADER,
  SKIPPED_HEADER,
  SUBTASK_HEADER,
  strip_escalation_tags,
} from './loop-feedback';
export type {
  PendingApproval,
  PendingApprovals,
  PendingApprovalsOptions,
  PendingConfirmResult,
} from './pending-approvals';
export { create_pending_approvals } from './pending-approvals';
export type { PermissionClass, PermissionEffect, PermissionVerdict } from './permission';
export {
  classify_script,
  decide_permission,
  derive_always_prefix,
  is_escalatable_class,
  is_escalatable_script,
  is_valid_always_pattern,
  launcher_tail,
  matches_always_pattern,
  split_statements,
} from './permission';
export type { ResolvePathToken } from './read-only';
export {
  cd_target_path,
  create_read_only_approval,
  has_file_redirect,
  is_cd_inside_root,
  is_cd_script,
  is_read_only_script,
  is_sensitive_rel_path,
  is_token_inside_cwd,
  is_token_real_inside_cwd,
  script_path_tokens,
  script_touches_sensitive_path,
} from './read-only';
export type { RiskProfile, RiskRule } from './risk';
export { assess_base_risk, create_base_risk_port, DEFAULT_RISK_PROFILE } from './risk';
export type { CoreRuntime, CoreRuntimeInput } from './runtime';
export { CORE_MAX_OUTPUT_BYTES, create_core_runtime } from './runtime';
export type {
  ApprovalPort,
  CancellationToken,
  CommandExecutor,
  DelegationRecord,
  ModelPort,
  Redactor,
  RiskAssessment,
  RiskCategory,
  RiskPort,
  RiskSeverity,
  RuntimeCallbacks,
  StorageLike,
  StoragePort,
  TellResult,
  TellRuntime,
  TellRuntimeOptions,
} from './runtime-api';
export {
  type ApprovalDecision,
  cancelled_token,
  combine_output,
  create_cancellation_token,
  createTellRuntime,
  DEFAULT_STORAGE_KEY,
  MemoryStorageAdapter,
  never_cancelled,
  type RuntimeCommand,
  type RuntimeStatus,
} from './runtime-api';
export type {
  ExecutionOptions,
  ParseRuntimeLimitsInput,
  RuntimeLimitEnv,
  RuntimeLimitFlags,
  RuntimeLimits,
  RuntimeLimitTellrcLayer,
  StdinLimitErrorKind,
} from './runtime-limits';
export {
  build_execution_options,
  CONTEXT_OBJECTIVE_MAX_CHARS,
  CONTEXT_TRUNCATE_MARKER,
  DEFAULT_CONTEXT_MAX_CHARS,
  DEFAULT_EXEC_TIMEOUT_MS,
  DEFAULT_MAX_BUFFER_BYTES,
  DEFAULT_MAX_CHAIN_STEPS,
  DEFAULT_OUTPUT_MAX_BYTES,
  DEFAULT_STDIN_MAX_BYTES,
  DEFAULT_STDIN_TIMEOUT_MS,
  DELEGATION_BRIEFING_MAX_CHARS,
  DELEGATION_CONTEXT_MAX_CHARS,
  DELEGATION_MAX_DELEGATIONS,
  DELEGATION_MAX_ROUNDS,
  DELEGATION_OBJECTIVE_MAX_CHARS,
  DELEGATION_OUTPUT_MAX_BYTES,
  DELEGATION_RECORD_CONTEXT_MAX_CHARS,
  DELEGATION_SUMMARY_MAX_CHARS,
  EXIT_CONFIG_ERROR,
  EXIT_LIMIT,
  EXIT_MODEL_ERROR,
  EXIT_SUCCESS,
  EXIT_TIMEOUT,
  has_balanced_tags,
  MAX_CHAIN_STEPS,
  MAX_EXEC_TIMEOUT_MS,
  MAX_SCRIPT_CHARS,
  MIN_EXEC_TIMEOUT_MS,
  max_delegations_for_chain,
  OUTPUT_TRUNCATE_MARKER_PREFIX,
  PAYLOAD_MAX_CONTENT_CHARS,
  PAYLOAD_MAX_MESSAGES,
  PAYLOAD_MAX_SYSTEM_CHARS,
  parse_runtime_limits,
  RuntimeLimitError,
  resolve_max_delegations,
  runtime_env_from_process,
  StdinLimitError,
  split_context_turns,
  TELL_LIMIT_ENV_KEYS,
  TELLRC_LIMIT_KEYS,
  truncate_context,
  truncate_output,
  validate_tellrc_limit_value,
} from './runtime-limits';
export type { SummarizeResult, SummarizeUsed } from './summarize-result';
export { build_summarize_message, SUMMARIZE_SYSTEM, summarize_result } from './summarize-result';
export type { TaskResolution } from './task-naming';
export {
  assert_task_value,
  find_task_id,
  format_task_id,
  is_task_id,
  next_task_number,
  resolve_task_id,
  split_task_value,
  task_name_from_ref,
  to_task_name,
} from './task-naming';

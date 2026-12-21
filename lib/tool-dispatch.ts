/**
 * Shared tool-call dispatch kernel.
 *
 * Background:
 * Before this module landed, tool-call detection (`detectAllToolCalls`)
 * had two independent implementations: `cli/tools.ts` (CLI) and
 * `app/src/lib/tool-dispatch.ts` (web). The CLI version was fence-only
 * and silently dropped any tool-call JSON that wasn't wrapped in a
 * ` ```json ... ``` ` block, which surfaced as an "empty TUI transcript"
 * bug when Gemini-3-flash on Ollama Cloud emitted `json\n{...}` without
 * the leading triple-backtick. See
 * `docs/decisions/Tool-Call Parser Convergence Gap.md` for the full
 * four-layer analysis.
 *
 * This module is the shared kernel the CLI now routes through. It
 * exports a `createToolDispatcher(sources)` factory that takes a list of
 * per-source detectors and returns a `detectAllToolCalls(text)` function.
 * Each shell registers its own source detectors; the dispatcher owns
 * fenced-block extraction, JSON parsing with repair, bare-object
 * fallback (the fix for the missing-fence case), dedup, and
 * malformed-call reporting.
 *
 * The web dispatcher (`app/src/lib/tool-dispatch.ts`) is a separate
 * tranche: its result shape groups calls by execution phase
 * (readOnly / fileMutations / mutating / extraMutations) rather than
 * returning a flat list. Once shape unification lands, the web path can
 * compose `createToolDispatcher` as its low-level primitive and add the
 * grouping state machine on top.
 */

import {
  applyJsonTextRepairs,
  escapeRawNewlinesInJsonStrings,
  repairToolJson,
} from './tool-call-parsing.js';
import { recoverNamespacedToolCalls } from './tool-call-namespaced-recovery.js';
import { recoverTokenDelimitedToolCalls } from './tool-call-token-recovery.js';
import { recoverXmlToolCalls } from './tool-call-xml-recovery.js';
import {
  logToolArgOutcome,
  normalizeToolArgs,
  normalizeToolArgsAgainstSchema,
} from './tool-arg-normalization.js';
import type { NativeToolCall, ToolFunctionSchema } from './provider-contract.js';

/**
 * Result of scanning assistant text for tool calls.
 *
 * `calls` is the list of detections that parsed AND passed at least one
 * registered source's `detect` function, in the order they appeared in
 * the text. Duplicates (same tool + same stable-key serialized args)
 * are collapsed.
 *
 * `malformed` captures parse/shape failures and unknown-tool reports.
 * Three contributing paths:
 *
 *   - Fenced blocks (` ```json … ``` ` / ` ```tool … ``` `) that contain
 *     a `"tool":` key but fail JSON parsing, shape validation, or whose
 *     tool name isn't claimed by any registered source.
 *   - Bare `{tool, args}` objects outside any fence that pass the
 *     conservative `isBareBlockEligible` gate AND parse correctly but
 *     whose tool name isn't claimed by any source. Prose-embedded
 *     examples are rejected by the eligibility gate, so these reports
 *     are not noise.
 *   - Namespaced fallback traces (`functions.<name>:<id> <args>`) that
 *     either fail source match in the zero-fenced-candidates fallback
 *     path, OR that appear alongside fenced/bare candidates AND are
 *     NOT duplicates of an executing call (mixed-shape silent-drop
 *     diagnostic, PR #542).
 */
export interface ToolDispatchResult<TCall> {
  calls: TCall[];
  /**
   * Parallel to `calls`: the textual start offset of each call's source
   * candidate in the input `text`. Same length and order as `calls`.
   *
   * Useful when the caller needs to merge kernel calls with their own
   * textual-order parses (e.g. web's `detectAllToolCalls` interleaves
   * kernel calls with a legacy bare-args scan and needs offsets to
   * sort the merged list). Pre-`callOffsets`, web had to re-derive
   * offsets via `text.indexOf` — a heuristic that could misorder when
   * the same tool name appeared more than once. PR #683 surfaced this
   * as a follow-up to the parser convergence track; this field
   * replaces the heuristic with exact data.
   */
  callOffsets: number[];
  malformed: ToolMalformedReport[];
}

export interface ToolMalformedReport {
  /** Machine-readable category — stable identifier for telemetry. */
  reason: ToolMalformedReason;
  /** First ~120 chars of the failing candidate, for diagnostics. */
  sample: string;
  /** Raw `tool` name as the model wrote it, when the candidate parsed far
   *  enough to expose one (`missing_args_object`, `unknown_tool`, recovery).
   *  Absent for `json_parse_error` / `invalid_shape` / `missing_tool`, where
   *  no usable name exists. Carries the name to BOTH surfaces so neither has
   *  to re-derive it from the (truncated) sample — the web wrapper previously
   *  re-parsed `sample`, the CLI dropped the name entirely. */
  rawToolName?: string;
  /** Stable `tool + args` key for candidates that parsed far enough to carry
   *  args. Lets callers reconcile recovered calls without collapsing distinct
   *  same-name siblings. */
  canonicalInvocationKey?: string;
}

export type ToolMalformedReason =
  | 'json_parse_error'
  | 'invalid_shape'
  | 'missing_tool'
  | 'missing_args_object'
  | 'unknown_tool';

/**
 * A tool source turns a parsed `{tool, args, ...}` object into a
 * strongly typed tool call for a specific shell, or returns null if
 * this source doesn't claim the object.
 *
 * Sources are tried in registration order; the first source to return
 * a non-null value wins. A detector MUST NOT throw — return null to let
 * the dispatcher try the next source.
 */
export interface ToolSource<TCall> {
  readonly name: string;
  readonly detect: (parsed: ParsedToolObject) => TCall | null;
}

/**
 * Shape of a JSON object that has already passed the dispatcher's
 * structural validation: `.tool` is a non-empty string, `.args` is a
 * plain object. Individual source detectors can trust these invariants.
 */
export interface ParsedToolObject {
  readonly tool: string;
  readonly args: Record<string, unknown>;
  /** Full parsed object — sources may read extra fields if needed. */
  readonly raw: Record<string, unknown>;
}

export interface ToolDispatcher<TCall> {
  detectAllToolCalls(text: string): ToolDispatchResult<TCall>;
  detectNativeToolCalls(calls: readonly NativeToolCall[]): ToolDispatchResult<TCall>;
}

export interface ToolDispatcherOptions {
  /**
   * When `true` (default), and Phases 1+2 produced zero candidates,
   * the dispatcher promotes namespaced/XML recovery shapes into the
   * candidate list — covers the case where a model emits a non-canonical
   * tool form (Kimi/Blackbox namespaced, Hermes/Qwen XML) without any
   * canonical wrapper.
   *
   * When `false`, the dispatcher still REPORTS non-duplicate recovery
   * matches as `unknown_tool` malformed (so the OpenCode silent-failure
   * diagnostic still fires), but does NOT promote them into `calls`.
   * The caller is expected to run its own gated recovery pass over the
   * source text.
   *
   * Web (`app/src/lib/tool-dispatch.ts:webDispatcher`) sets this to
   * `false` because it runs its own recovery wrapped in an outer
   * `!hasExplicitWrappers` gate — letting both fire means a message
   * with a kernel-rejected canonical wrapper (e.g. flat-form scratchpad)
   * plus a non-canonical trace would still execute the recovered call
   * even though the canonical wrapper signals "don't fall back to
   * heuristic recovery." Codex P2 review on PR #679.
   *
   * CLI (`cli/tools.ts` via `PASS_THROUGH_CLI_SOURCE`) leaves this at
   * the default — the CLI has no separate recovery layer and relies
   * on the kernel.
   */
  readonly enableInternalRecovery?: boolean;
  /**
   * The schema to check a detected call's arguments against, by tool name.
   * Return null to fall back to the shared registry. The CLI supplies this
   * because its local tool names collide with GitHub tools in the registry.
   */
  readonly resolveArgSchema?: (toolName: string) => ToolFunctionSchema | null;
}

/**
 * Create a tool dispatcher from a list of source detectors.
 *
 * The returned `detectAllToolCalls(text)` does a single textual-order
 * scan in two collection phases:
 *
 *   1. Fenced-block phase — extract content from ` ```json ... ``` `,
 *      ` ```tool ... ``` `, and tilde-fence variants (case-insensitive).
 *      Attempt JSON.parse, falling back to `repairToolJson` for common
 *      LLM garbling. Successful parses run through source detection;
 *      failures (parse error, shape error, no source claims the call)
 *      are recorded in `malformed` so the caller can emit
 *      `tool.call_malformed` events.
 *
 *   2. Bare-object phase — scan regions NOT covered by any fenced
 *      block for brace-counted JSON objects with a `tool` string key.
 *      Fenced regions (regardless of language tag) are skipped so
 *      tool-call-shaped JSON inside illustrative ` ```ts ` / ` ```python `
 *      code examples is not executed. This phase is gated by a
 *      conservative contiguity check — see `isBareBlockEligible` — to
 *      avoid mining a single prose-embedded `{...}` object and
 *      executing it as a real tool call.
 *
 * All candidates are collected with their textual offsets, then
 * sorted by offset before dedup + source match so the final `calls`
 * list preserves the model's intended ordering across both phases.
 * `cli/engine.ts` depends on that ordering to group reads → file
 * mutations → trailing side-effect within one turn.
 *
 * Duplicate calls (same tool + same stable-key args) are collapsed
 * across both phases so a model that echoes the same call in both a
 * fenced block and bare JSON doesn't execute it twice.
 */
export function createToolDispatcher<TCall>(
  sources: readonly ToolSource<TCall>[],
  options: ToolDispatcherOptions = {},
): ToolDispatcher<TCall> {
  const enableInternalRecovery = options.enableInternalRecovery !== false;
  const detectParsedCandidate = (
    parsed: ParsedToolObject,
    sample: string,
  ): { ok: true; call: TCall } | { ok: false; report: ToolMalformedReport } => {
    // Reconcile cross-provider argument-type drift against the tool's derived
    // schema before the source builds the executable call: a model that quotes
    // an integer (`start_line: "5"`) or a boolean (`stat: "true"`) emits valid
    // JSON of the wrong contract, which would otherwise reach the executor
    // untouched. Coercions are safe + lossless; non-coercible mismatches are
    // logged (not rejected) so behavior stays lenient and ops gains visibility.
    const ownSchema = options.resolveArgSchema?.(parsed.tool) ?? null;
    const normalized = ownSchema
      ? normalizeToolArgsAgainstSchema(parsed.args, ownSchema)
      : normalizeToolArgs(parsed.tool, parsed.args);
    if (normalized.coercions.length > 0 || normalized.mismatches.length > 0) {
      logToolArgOutcome(parsed.tool, normalized);
    }
    const effective: ParsedToolObject = normalized.changed
      ? { tool: parsed.tool, args: normalized.args, raw: parsed.raw }
      : parsed;
    const matched = matchSources(sources, effective);
    if (matched.ok) {
      return { ok: true, call: matched.call };
    }
    return {
      ok: false,
      report: {
        reason: 'unknown_tool',
        sample: truncateSample(sample),
        rawToolName: parsed.tool.trim(),
        canonicalInvocationKey: canonicalKey(parsed),
      },
    };
  };

  return {
    detectNativeToolCalls(nativeCalls: readonly NativeToolCall[]): ToolDispatchResult<TCall> {
      const calls: TCall[] = [];
      const callOffsets: number[] = [];
      const malformed: ToolMalformedReport[] = [];
      const seen = new Set<string>();

      nativeCalls.forEach((nativeCall, index) => {
        const sample = nativeToolCallSample(nativeCall);
        const shaped = shapeParsedObject({
          tool: nativeCall.name,
          args: nativeCall.args,
          ...(nativeCall.id ? { id: nativeCall.id } : {}),
        });
        if (!shaped.ok) {
          malformed.push({
            reason: shaped.reason,
            sample: truncateSample(sample),
            rawToolName: shaped.rawToolName,
          });
          return;
        }

        const key = canonicalKey(shaped.value);
        if (seen.has(key)) return;
        seen.add(key);

        const detected = detectParsedCandidate(shaped.value, sample);
        if (detected.ok) {
          // Carry Gemini's `thoughtSignature` onto the matched call so it
          // survives into the stored tool_use sidecar and replays next turn.
          // The web kernel attaches it at the call top-level; here the matched
          // call is the inner shape (re-wrapped by the CLI binding), so the
          // coder kernel reads both positions. See `getKernelToolCallFields`.
          if (nativeCall.thoughtSignature) {
            (detected.call as { thoughtSignature?: string }).thoughtSignature =
              nativeCall.thoughtSignature;
          }
          calls.push(detected.call);
          // Native calls are ordered by stream position, not text position.
          // Preserve that order for callers that still sort by callOffsets.
          callOffsets.push(index);
          return;
        }
        malformed.push(detected.report);
      });

      return { calls, callOffsets, malformed };
    },

    detectAllToolCalls(text: string): ToolDispatchResult<TCall> {
      const malformed: ToolMalformedReport[] = [];
      const candidates: DetectedCandidate[] = [];

      // Phase 1: find all fenced regions so both phases can reason
      // about them. Phase 1 processes the ones with a tool-call-eligible
      // language tag; phase 2 excludes ALL fenced regions from its
      // bare-object scan regardless of language (so code examples in
      // `ts`/`python`/etc. fences can't accidentally execute).
      const fences = findFencedRegions(text);

      for (const fence of fences) {
        if (!isToolCallLangTag(fence.lang)) continue;
        const trimmed = fence.content.trim();
        if (!trimmed) continue;
        // Tool-call payloads come in two shapes:
        //   { "tool": "...", "args": {...} }              — single
        //   [ { "tool": "...", ... }, { "tool": "...", ... } ] — array
        // Single-object form is the documented protocol. Array form
        // is what models like Gemini 3 Flash emit naturally — small
        // models often batch their planned calls into one fenced
        // block. Before this branch the detector silently dropped
        // arrays (the `startsWith('{')` check below rejected them
        // and there was no array path), which manifested as
        // "successful" runs that returned the array JSON as the
        // assistant's final text. See
        // `docs/decisions/Tool-Call Parser Convergence Gap.md` for
        // the broader pattern this fits and the 2026-04-18 PR #333
        // measurement narrative for the typed-memory fallout.
        if (!/"tool"\s*:|'tool'\s*:/.test(trimmed) && !/\btool\s*:/.test(trimmed)) continue;
        if (trimmed.startsWith('[')) {
          // Stricter array-specific gate (Copilot review on PR #334):
          // the loose pre-check above can match `tool:` inside a
          // string value (e.g., `["tool: read_file"]`), which would
          // otherwise enter the array path, fail per-element shape,
          // and emit a TOOL_CALL_PARSE_ERROR correction prompt to
          // the model. Require an object-key context — `{` then
          // optional whitespace then optional quote then `tool` —
          // before treating the fence as an array of tool calls.
          if (!/\{\s*['"]?tool['"]?\s*:/.test(trimmed)) continue;
          const arrayResult = parseToolArrayCandidate(trimmed);
          if (!arrayResult.ok) {
            malformed.push({
              reason: arrayResult.reason,
              sample: truncateSample(trimmed),
              rawToolName: extractRawToolName(trimmed),
            });
            continue;
          }
          // Per-element malformed reports surface the same way single
          // fenced candidates do — operators see the specific
          // failures, not just "the whole array was bad".
          for (const report of arrayResult.perElementMalformed) {
            malformed.push(report);
          }
          // All array elements share the fence's content offset so
          // they sort as a contiguous block in the final ordering.
          // Within that block, push order matches array order, and
          // Array.sort is stable, so the model-intended sequence is
          // preserved.
          for (const parsed of arrayResult.values) {
            candidates.push({
              kind: 'fenced',
              offset: fence.contentOffset,
              parsed,
              sample: trimmed,
            });
          }
          continue;
        }
        if (!trimmed.startsWith('{')) continue;
        const parsed = parseToolCandidate(trimmed);
        if (!parsed.ok) {
          malformed.push({
            reason: parsed.reason,
            sample: truncateSample(trimmed),
            rawToolName: parsed.rawToolName,
          });
          continue;
        }
        candidates.push({
          kind: 'fenced',
          offset: fence.contentOffset,
          parsed: parsed.value,
          sample: trimmed,
        });
      }

      // Phase 2: bare-object fallback — scans regions OUTSIDE any
      // fenced block. Gated by `isBareBlockEligible` so prose-embedded
      // documentation examples do not execute as tools.
      const bareObjects = extractBareToolObjectsOutsideFences(text, fences);
      if (bareObjects.length > 0 && isBareBlockEligible(text, fences, bareObjects)) {
        for (const bare of bareObjects) {
          const shaped = shapeParsedObject(bare.parsed);
          if (!shaped.ok) continue;
          candidates.push({
            kind: 'bare',
            offset: bare.start,
            parsed: shaped.value,
            sample: text.slice(bare.start, bare.end + 1),
          });
        }
      }

      // Phase 3: non-canonical recovery — namespaced `functions.<name>:<id>
      // <args>` traces (Kimi/Blackbox), XML-wrapped `<tool_call>…
      // </tool_call>` blocks (Hermes/Qwen/Nous finetunes), and
      // token-delimited native formats (Mistral `[TOOL_CALLS]`, DeepSeek
      // `<｜tool▁calls▁begin｜>`). Merged into one promotion path so a
      // model that emits MULTIPLE non-canonical shapes runs all of them
      // rather than executing one and dropping the rest as malformed.
      // Codex/Copilot review on PR #558.
      // Two paths:
      //
      //   (a) Phases 1+2 produced zero candidates — promote ALL
      //       recoveries (both shapes) to candidates, in textual order.
      //   (b) Phases 1+2 produced candidates AND recoveries also exist —
      //       surface NON-DUPLICATE recoveries as `unknown_tool` so the
      //       model sees the divergence (OpenCode silent-failure
      //       shape). Duplicate-suppression is critical: a tool+args
      //       emitted as both a fenced call AND a recovery shape
      //       executes once via the fence; reporting the recovery
      //       copy as malformed would trigger a spurious
      //       `[TOOL_CALL_PARSE_ERROR]` correction round.
      const recoveries: RecoveredCandidate[] = [
        ...recoverNamespacedToolCalls(text).map((r) => ({
          kind: 'namespaced' as const,
          tool: r.tool,
          args: r.args,
          offset: r.offset,
          sample: `functions.${r.tool}:* ${JSON.stringify(r.args)}`,
        })),
        ...recoverXmlToolCalls(text).map((r) => ({
          kind: 'xml' as const,
          tool: r.tool,
          args: r.args,
          offset: r.offset,
          sample: formatXmlRecoverySample(r.tool, r.args),
        })),
        ...recoverTokenDelimitedToolCalls(text).map((r) => ({
          kind: 'token' as const,
          tool: r.tool,
          args: r.args,
          offset: r.offset,
          sample: formatTokenRecoverySample(r.format, r.tool, r.args),
        })),
      ].sort((a, b) => a.offset - b.offset);

      if (candidates.length === 0 && enableInternalRecovery) {
        // Caller relies on the kernel's recovery layer (CLI default).
        // Promote every recovery shape into the candidate list so the
        // model's non-canonical traces still execute.
        for (const recovered of recoveries) {
          candidates.push({
            kind: recovered.kind,
            offset: recovered.offset,
            parsed: {
              tool: recovered.tool,
              args: recovered.args,
              raw: { tool: recovered.tool, args: recovered.args },
            },
            sample: recovered.sample,
          });
        }
      } else {
        // Either (a) Phases 1+2 produced candidates and we're surfacing
        // divergent recoveries as `unknown_tool` diagnostic, OR (b)
        // `enableInternalRecovery` is false and the caller runs its own
        // gated recovery. In both cases, recovery shapes do NOT get
        // promoted to `calls` from this branch; non-duplicate matches
        // are reported as malformed so the OpenCode silent-failure
        // diagnostic still fires.
        const existingKeys = new Set<string>();
        for (const c of candidates) {
          existingKeys.add(canonicalKey(c.parsed));
        }
        for (const recovered of recoveries) {
          const parsed: ParsedToolObject = {
            tool: recovered.tool,
            args: recovered.args,
            raw: { tool: recovered.tool, args: recovered.args },
          };
          if (existingKeys.has(canonicalKey(parsed))) continue;
          malformed.push({
            reason: 'unknown_tool',
            sample: truncateSample(recovered.sample),
            rawToolName: recovered.tool.trim(),
            canonicalInvocationKey: canonicalKey(parsed),
          });
        }
      }

      // Sort by textual offset so the final call order matches the
      // order the model intended. Dedup + source-match after sorting.
      candidates.sort((a, b) => a.offset - b.offset);

      const seen = new Set<string>();
      const calls: TCall[] = [];
      const callOffsets: number[] = [];
      for (const candidate of candidates) {
        const key = canonicalKey(candidate.parsed);
        if (seen.has(key)) continue;
        seen.add(key);
        const detected = detectParsedCandidate(candidate.parsed, candidate.sample);
        if (detected.ok) {
          calls.push(detected.call);
          // Mirror the candidate's textual offset alongside the call so
          // callers can sort/merge with their own textual-order parses
          // without re-deriving offsets via `text.indexOf` heuristics.
          callOffsets.push(candidate.offset);
          continue;
        }
        // Fenced, bare, or namespaced object parsed as a tool-shaped
        // invocation but no source claimed the tool name. Report as
        // malformed so the caller can surface a "this tool name isn't
        // recognized" hint to the model. Bare and namespaced
        // candidates only reach this point after strict eligibility
        // gates (`isBareBlockEligible` / `hasRecoverableTrailingContext`),
        // so reporting them is not spammy — the gates protect this
        // branch from amplifying documentation/prose examples.
        if (
          candidate.kind === 'fenced' ||
          candidate.kind === 'bare' ||
          candidate.kind === 'namespaced' ||
          candidate.kind === 'xml' ||
          candidate.kind === 'token'
        ) {
          malformed.push(detected.report);
        }
      }

      return { calls, callOffsets, malformed };
    },
  };
}

/**
 * Pass-through source detector: accepts any structurally-valid tool
 * call and returns it verbatim. Used by the CLI, which doesn't
 * distinguish by source at parse time — tool-name validation happens
 * downstream in the executor.
 */
export const PASS_THROUGH_CLI_SOURCE: ToolSource<{
  tool: string;
  args: Record<string, unknown>;
}> = {
  name: 'cli',
  detect: (parsed) => ({ tool: parsed.tool, args: parsed.args }),
};

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/**
 * Captured shape of a fenced code block.
 *
 * `blockStart` / `blockEnd` cover the entire fenced region including
 * opening and closing fences — phase 2's bare-object scanner uses these
 * to skip over fence interiors regardless of language tag.
 *
 * `contentOffset` points at the first character of the captured content
 * group and is the offset phase 1 attaches to a fenced candidate so the
 * final textual-order sort places each fenced call where it originally
 * appeared in the assistant message.
 */
interface FencedRegion {
  blockStart: number;
  blockEnd: number;
  contentOffset: number;
  content: string;
  /** Lowercased language tag, possibly empty. */
  lang: string;
}

/**
 * Match opening + optional language tag + content + closing fence.
 * Uses the `d` flag so `match.indices` gives us per-group offsets, and
 * the `i` flag so `JSON` / `Tool` / `JavaScript` language tags aren't
 * skipped (the old CLI parser lowercased the tag before matching).
 */
const FENCE_REGEX = /(?:`{3,}|~{3,})([a-z0-9_+-]*)[ \t]*\n?([\s\S]*?)\n?[ \t]*(?:`{3,}|~{3,})/dgi;

const TOOL_CALL_LANG_TAGS = new Set(['', 'json', 'jsonc', 'json5', 'tool', 'javascript']);

function isToolCallLangTag(lang: string): boolean {
  return TOOL_CALL_LANG_TAGS.has(lang.toLowerCase());
}

function findFencedRegions(text: string): FencedRegion[] {
  const out: FencedRegion[] = [];
  const regex = new RegExp(FENCE_REGEX.source, FENCE_REGEX.flags);
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    const blockStart = match.index;
    const blockEnd = match.index + match[0].length;
    const contentIndices = match.indices?.[2];
    const contentOffset = contentIndices ? contentIndices[0] : blockStart;
    out.push({
      blockStart,
      blockEnd,
      contentOffset,
      content: match[2] ?? '',
      lang: (match[1] ?? '').toLowerCase(),
    });
  }
  return out;
}

interface BareToolObject {
  /** Offset of the opening `{` in the source text. */
  start: number;
  /** Offset of the matching closing `}` in the source text. */
  end: number;
  parsed: Record<string, unknown>;
}

/**
 * Scan `text` for brace-counted JSON objects containing a `tool` string
 * key, skipping any region covered by a fenced block. Returns both the
 * parsed object and its start/end offsets so the caller can reason
 * about contiguity (see `isBareBlockEligible`) and can sort candidates
 * by textual position.
 *
 * Mirrors `extractBareToolJsonObjects` from `lib/tool-call-parsing.ts`
 * but inlined here so the offset plumbing stays local and the
 * tool-call-parsing helper can keep its simpler shape for the Web
 * dispatcher until the second convergence tranche lands.
 */
function extractBareToolObjectsOutsideFences(
  text: string,
  fences: readonly FencedRegion[],
): BareToolObject[] {
  const out: BareToolObject[] = [];
  let i = 0;
  while (i < text.length) {
    const braceIdx = text.indexOf('{', i);
    if (braceIdx === -1) break;

    // If this brace is inside any fenced block, jump past the fence.
    const containing = fences.find((f) => braceIdx >= f.blockStart && braceIdx < f.blockEnd);
    if (containing) {
      i = containing.blockEnd;
      continue;
    }

    // Brace-counting scan with string/escape awareness.
    let depth = 0;
    let inString = false;
    let escaped = false;
    let end = -1;
    for (let j = braceIdx; j < text.length; j++) {
      const ch = text[j];
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === '\\' && inString) {
        escaped = true;
        continue;
      }
      if (ch === '"') {
        inString = !inString;
        continue;
      }
      if (inString) continue;
      if (ch === '{') depth++;
      if (ch === '}') {
        depth--;
        if (depth === 0) {
          end = j;
          break;
        }
      }
    }
    if (end === -1) {
      i = braceIdx + 1;
      continue;
    }

    const candidate = text.slice(braceIdx, end + 1);
    try {
      const parsed = JSON.parse(candidate);
      if (isRecord(parsed) && typeof parsed.tool === 'string') {
        out.push({ start: braceIdx, end, parsed });
      }
    } catch {
      const repaired = repairToolJson(candidate);
      if (repaired) {
        out.push({ start: braceIdx, end, parsed: repaired });
      }
    }
    i = end + 1;
  }
  return out;
}

/**
 * Gate for the bare-object fallback. Returns true iff the text looks
 * like the model intended to emit tool calls without fences, and false
 * iff it looks like the model is describing/documenting tool calls
 * (prose-embedded examples).
 *
 * Accepted shapes:
 *
 *   - The whole text is exactly one bare `{tool, args}` object,
 *     possibly prefixed by whitespace and an optional `json` / `tool`
 *     language marker on its own line. Matches the old CLI's
 *     whole-message fallback behavior.
 *   - Two or more bare `{tool, args}` objects appear in sequence, with
 *     only whitespace (and optional `json` / `tool` markers) between
 *     them, and the entire text consists of those objects plus
 *     allowed whitespace/markers. Matches the Gemini-3-flash failure
 *     mode documented in Tool-Call Parser Convergence Gap.md.
 *
 * Rejected shapes (false negatives are acceptable for safety):
 *
 *   - A single bare `{tool, args}` object preceded or followed by
 *     prose — looks like a documentation example, not an invocation.
 *   - Multiple bare objects separated by prose (`"use {...} or {...}"`)
 *     — looks like inline documentation.
 *   - Any shape where non-whitespace prose sits between bare objects.
 *
 * The regex allows an optional stray ` ``` ` or `~~~` marker so we
 * handle models that produce almost-correct fences (missing only the
 * closing or opening triple-backtick but still marking the language).
 */
const BARE_GAP_REGEX =
  /^\s*(?:`{3,}|~{3,})?\s*(?:json[c5]?|tool|javascript)?\s*(?:`{3,}|~{3,})?\s*$/i;

function isBareBlockEligible(
  text: string,
  fences: readonly FencedRegion[],
  bareObjects: readonly BareToolObject[],
): boolean {
  if (bareObjects.length === 0) return false;

  // Extract a `[start, end)` slice of `text` with any overlapping
  // fenced regions removed. Fenced blocks are handled by phase 1, so
  // from phase 2's perspective they behave as "gaps the user is
  // allowed to put between bare tool calls" — we test only the
  // non-fenced residue against BARE_GAP_REGEX.
  const sliceWithoutFences = (start: number, end: number): string => {
    if (end <= start) return '';
    let out = '';
    let cursor = start;
    for (const fence of fences) {
      if (fence.blockEnd <= start || fence.blockStart >= end) continue;
      if (fence.blockStart > cursor) out += text.slice(cursor, fence.blockStart);
      cursor = Math.max(cursor, fence.blockEnd);
      if (cursor >= end) break;
    }
    if (cursor < end) out += text.slice(cursor, end);
    return out;
  };

  // Prefix before the first bare object must be allowed.
  if (!BARE_GAP_REGEX.test(sliceWithoutFences(0, bareObjects[0].start))) return false;

  // Each gap between consecutive bare objects must be allowed —
  // whitespace, optional language markers, and fenced blocks only.
  for (let i = 1; i < bareObjects.length; i++) {
    const gap = sliceWithoutFences(bareObjects[i - 1].end + 1, bareObjects[i].start);
    if (!BARE_GAP_REGEX.test(gap)) return false;
  }

  // Suffix after the last bare object must be allowed.
  const suffix = sliceWithoutFences(bareObjects[bareObjects.length - 1].end + 1, text.length);
  if (!BARE_GAP_REGEX.test(suffix)) return false;

  return true;
}

interface DetectedCandidate {
  kind: 'fenced' | 'bare' | 'namespaced' | 'xml' | 'token';
  offset: number;
  parsed: ParsedToolObject;
  /** Truncatable sample for malformed reports. */
  sample: string;
}

/**
 * Normalized shape for the merged phase-3 recovery list (namespaced
 * + XML traces). Lets the dispatcher walk both shapes through one
 * promotion/dedup loop instead of duplicating the logic per source.
 */
interface RecoveredCandidate {
  kind: 'namespaced' | 'xml' | 'token';
  tool: string;
  args: Record<string, unknown>;
  offset: number;
  sample: string;
}

/**
 * Render an XML-recovered call as a short string sample for malformed
 * reports. Mirrors the namespaced phase's `functions.NAME:* ARGS`
 * shape so the model sees a compact reminder of what it emitted
 * without us echoing the full original XML body (which could be
 * arbitrarily large).
 */
function formatXmlRecoverySample(tool: string, args: Record<string, unknown>): string {
  return `<tool_call> ${tool} ${JSON.stringify(args)}`;
}

/**
 * Render a token-delimited recovery (Mistral `[TOOL_CALLS]` / DeepSeek
 * native) as a short malformed-report sample. Labels the source format
 * so the model sees a compact reminder of what it emitted without
 * echoing the full original payload.
 */
function formatTokenRecoverySample(
  format: 'mistral' | 'deepseek',
  tool: string,
  args: Record<string, unknown>,
): string {
  const label = format === 'mistral' ? '[TOOL_CALLS]' : '<｜tool▁call｜>';
  return `${label} ${tool} ${JSON.stringify(args)}`;
}

type ParseOutcome =
  | { ok: true; value: ParsedToolObject }
  | { ok: false; reason: ToolMalformedReason; rawToolName?: string };

/**
 * Best-effort extraction of the attempted `tool` name from candidate text that
 * never parsed as JSON (e.g. an unclosed `{"tool":"repo_read","args":{`).
 * Bounded to identifier characters so it can't capture trailing garbage. This
 * keeps `rawToolName` populated on the `json_parse_error` path — without it, a
 * malformed-but-named call that fails JSON parsing (rather than just missing
 * `args`) would drop out of source attribution / usage telemetry on both
 * surfaces, which is exactly the regex the CLI used to do per-surface.
 */
function extractRawToolName(text: string): string | undefined {
  // Accept single- or double-quoted `tool`/value: the repair pass normalizes
  // quote style only when it can fully reparse, so a single-quoted call that
  // breaks elsewhere reaches here with its original quotes. The value stays
  // quoted-and-identifier-bounded on purpose — matching a bare unquoted value
  // would risk capturing a nested `"tool"` key from args or prose.
  // Backreferenced quotes (\1 / \2) require matching open/close so we don't
  // extract from mismatched-quote noise; `\s*` inside the value quotes mirrors
  // the `.trim()` applied at the parsed-tool origins, so a padded name
  // (`{"tool":" pr "}`) recovers cleanly here too. `.exec` returns the first
  // `tool` occurrence — in the rare case a nested `"tool"` inside `args`
  // precedes the top-level key (only when the model writes `args` first AND the
  // JSON is broken), that nested name wins. Accepted as a best-effort limit on
  // already-broken JSON; anchoring to the first key instead would drop the
  // common `args`-after-`tool` case.
  const match = /(['"])tool\1\s*:\s*(['"])\s*([A-Za-z0-9_]+)\s*\2/.exec(text);
  return match ? match[3] : undefined;
}

function parseToolCandidate(candidate: string): ParseOutcome {
  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    const repaired = repairToolJson(candidate);
    if (!repaired) {
      return { ok: false, reason: 'json_parse_error', rawToolName: extractRawToolName(candidate) };
    }
    parsed = repaired;
  }
  if (!isRecord(parsed)) return { ok: false, reason: 'invalid_shape' };
  return shapeParsedObject(parsed);
}

interface ArrayParseOutcome {
  ok: true;
  /** Successfully parsed + shaped tool-call objects, in array order. */
  values: ParsedToolObject[];
  /** Per-element shape failures — surfaced alongside the successful values. */
  perElementMalformed: ToolMalformedReport[];
}

type ArrayParseResult = ArrayParseOutcome | { ok: false; reason: ToolMalformedReason };

/**
 * Parse a fenced candidate that begins with `[` as an array of tool-call
 * objects. Per-element shape failures are reported individually rather
 * than failing the whole array, so a partly-malformed array still
 * surfaces the calls that did parse correctly.
 *
 * On JSON.parse failure, applies the same textual repairs the
 * single-object path uses (`applyJsonTextRepairs`: trailing commas,
 * double commas, single quotes, unquoted keys, Python literals,
 * control chars). `repairToolJson` itself isn't appropriate here
 * because it returns null for any non-object shape — so an array
 * with a normal LLM trailing comma (`[{...},]`) would otherwise fall
 * to `json_parse_error` even though the textual repair was trivially
 * available. Codex P2 review on PR follow-up to commit 253bacf.
 */
function parseToolArrayCandidate(candidate: string): ArrayParseResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    // Two-phase recovery, mirroring repairToolJson's interleaving:
    // first apply shape-agnostic textual repairs (trailing commas,
    // unquoted keys, Python literals, etc.) and try parse; if still
    // failing, try escaping raw newlines inside JSON string values
    // before giving up. Codex P1 review on PR #334 caught the
    // single-object/array asymmetry: batched `write_file`/`edit_file`
    // calls with literal newlines in string args were recoverable as
    // single-object payloads but failed as array form because this
    // path skipped the newline pass.
    const repairedText = applyJsonTextRepairs(candidate);
    try {
      parsed = JSON.parse(repairedText);
    } catch {
      const newlineEscaped = escapeRawNewlinesInJsonStrings(repairedText);
      if (newlineEscaped === repairedText) {
        return { ok: false, reason: 'json_parse_error' };
      }
      try {
        parsed = JSON.parse(newlineEscaped);
      } catch {
        return { ok: false, reason: 'json_parse_error' };
      }
    }
  }
  if (!Array.isArray(parsed)) return { ok: false, reason: 'invalid_shape' };

  const values: ParsedToolObject[] = [];
  const perElementMalformed: ToolMalformedReport[] = [];
  for (const element of parsed) {
    if (!isRecord(element)) {
      perElementMalformed.push({
        reason: 'invalid_shape',
        sample: truncateSample(safeStringifySample(element)),
      });
      continue;
    }
    const shaped = shapeParsedObject(element);
    if (!shaped.ok) {
      perElementMalformed.push({
        reason: shaped.reason,
        sample: truncateSample(safeStringifySample(element)),
        rawToolName: shaped.rawToolName,
      });
      continue;
    }
    values.push(shaped.value);
  }

  // Partial-execution annotation: when the array has BOTH successful
  // elements AND per-element failures, prefix each failure's sample so
  // the model sees that its sibling calls executed. Without this
  // marker the model reads `[TOOL_CALL_PARSE_ERROR]` and may assume
  // the whole batch was rejected, then re-emit calls that already ran
  // (double-execute) or skip following up on a half-completed
  // transaction. Audit item #6 from the OpenCode silent-failure
  // inventory.
  //
  // Wording is `parsed` (not `executed`) because at this point the
  // siblings have only passed shape validation — they still need to
  // survive source-match dedup in the outer dispatcher loop. The
  // exact "X executed vs Y parsed-but-unknown" split is less
  // important than the signal "your array had partial success."
  // Codex P2 + Copilot + GH Actions on PR #543.
  if (values.length > 0 && perElementMalformed.length > 0) {
    const prefix = `[ARRAY_PARTIAL: ${values.length} sibling element(s) parsed] `;
    for (const report of perElementMalformed) {
      report.sample = truncateSample(`${prefix}${report.sample}`);
    }
  }

  return { ok: true, values, perElementMalformed };
}

function safeStringifySample(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function shapeParsedObject(parsed: Record<string, unknown>): ParseOutcome {
  if (typeof parsed.tool !== 'string' || parsed.tool.trim().length === 0) {
    return { ok: false, reason: 'missing_tool' };
  }
  if (!isRecord(parsed.args)) {
    // The model named a tool but botched `args` (e.g. `{"tool":"pr"}`). The
    // name is still intent to use that tool, so surface it for diagnostics
    // and usage telemetry.
    return { ok: false, reason: 'missing_args_object', rawToolName: parsed.tool.trim() };
  }
  return {
    ok: true,
    value: {
      tool: parsed.tool,
      args: parsed.args,
      raw: parsed,
    },
  };
}

function matchSources<TCall>(
  sources: readonly ToolSource<TCall>[],
  parsed: ParsedToolObject,
): { ok: true; call: TCall } | { ok: false } {
  for (const source of sources) {
    const call = source.detect(parsed);
    if (call != null) return { ok: true, call };
  }
  return { ok: false };
}

/**
 * Stable `tool + args` invocation key. Single source of truth shared by the
 * kernel's malformed reports (`canonicalInvocationKey`) and the web dispatcher's
 * recovery reconciliation — defining it once is load-bearing: if the two
 * surfaces computed the key differently, the keys would never match and web
 * recovery would silently stop executing (recovered calls would never clear
 * their own dropped-candidate reports, so `chat-send` short-circuits the turn).
 * Order-independent (object keys sorted, `undefined` dropped) so logically equal
 * calls collapse regardless of how the model emitted them.
 */
export function stableInvocationKey(tool: string, args: unknown): string {
  return `${tool}:${stableJsonStringify(args)}`;
}

function canonicalKey(parsed: ParsedToolObject): string {
  return stableInvocationKey(parsed.tool, parsed.args);
}

function stableJsonStringify(value: unknown): string {
  return JSON.stringify(normalizeJsonValue(value) ?? null);
}

function normalizeJsonValue(value: unknown): unknown {
  if (value === null) return null;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => {
      const normalized = normalizeJsonValue(item);
      return normalized === undefined ? null : normalized;
    });
  }
  if (isRecord(value)) {
    const output: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const normalized = normalizeJsonValue(value[key]);
      if (normalized !== undefined) output[key] = normalized;
    }
    return output;
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function truncateSample(text: string): string {
  return text.length > 120 ? text.slice(0, 120) : text;
}

function nativeToolCallSample(call: NativeToolCall): string {
  try {
    return JSON.stringify({
      ...(call.id ? { id: call.id } : {}),
      tool: call.name,
      args: call.args,
    });
  } catch {
    return `{"tool":${JSON.stringify(call.name)},"args":null}`;
  }
}

import { estimateOpenCodeCost } from './pricing.ts';
import type { OpenCodeSessionRow, OpenCodeUsageRow } from './reefTypes.ts';

export const OPENCODE_PARSER_VERSION = 1;

export interface RawOpenCodeMessage {
  id: string;
  session_id: string;
  time_created: number;
  time_updated: number;
  data: string;
  directory: string | null;
  title: string | null;
  parent_id: string | null;
  session_created: number | null;
}

export interface RawOpenCodeSession {
  id: string;
  directory: string | null;
  title: string | null;
  parent_id: string | null;
  time_created: number;
}

type Json = Record<string, unknown>;

const obj = (v: unknown): Json | null => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : null);
const nonNegInt = (v: unknown): number | null =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null;
const toUnixSeconds = (ms: unknown): number | null => {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return null;
  return Math.floor(ms / 1000);
};

/** Parse one OpenCode V2 `session_message` row joined with its `session_v2` metadata. */
export function parseOpenCodeMessage(
  row: RawOpenCodeMessage,
  source = 'local',
): { usage: OpenCodeUsageRow | null; session: OpenCodeSessionRow | null; error?: string } {
  let data: Json | null;
  try {
    data = obj(JSON.parse(row.data));
  } catch {
    return { usage: null, session: null, error: `message ${row.id}: malformed JSON data` };
  }
  if (!data) return { usage: null, session: null, error: `message ${row.id}: non-object data` };

  const tokens = obj(data.tokens);
  if (!tokens) return { usage: null, session: null };

  const input = nonNegInt(tokens.input);
  const outputRaw = nonNegInt(tokens.output);
  const reasoning = tokens.reasoning === undefined ? 0 : nonNegInt(tokens.reasoning);
  const cache = obj(tokens.cache);
  const cacheRead = cache?.read === undefined ? 0 : nonNegInt(cache.read);
  const cacheWrite = cache?.write === undefined ? 0 : nonNegInt(cache.write);
  if (input === null || outputRaw === null || reasoning === null || cacheRead === null || cacheWrite === null) {
    return { usage: null, session: null, error: `message ${row.id}: invalid token counters` };
  }

  // OpenCode stores reasoning tokens separately from output; combine into output_tokens
  // to match Codex/Claude billing semantics while preserving reasoning_output_tokens.
  const output = outputRaw + reasoning;
  if (input + output + cacheRead + cacheWrite === 0) return { usage: null, session: null };

  const time = obj(data.time);
  const ts = toUnixSeconds(time?.completed) ?? toUnixSeconds(row.time_updated) ?? toUnixSeconds(row.time_created);
  if (ts === null) return { usage: null, session: null, error: `message ${row.id}: invalid timestamp` };

  const modelObj = obj(data.model);
  const model = typeof modelObj?.id === 'string' && modelObj.id.trim() ? modelObj.id.trim() : 'unknown';
  const modelProvider = typeof modelObj?.providerID === 'string' && modelObj.providerID.trim()
    ? modelObj.providerID.trim()
    : null;
  const reportedRaw = typeof data.cost === 'number' && Number.isFinite(data.cost) ? data.cost : null;
  const { cost, reportedCost } = estimateOpenCodeCost(model, {
    input,
    output,
    cacheRead,
    cacheWrite,
    reportedCost: reportedRaw,
  });

  const sessionId = `opencode:${row.session_id}`;
  const project = typeof row.directory === 'string' ? row.directory : '';
  const sessionTs = toUnixSeconds(row.session_created) ?? toUnixSeconds(row.time_created) ?? ts;
  const label = typeof row.title === 'string' ? row.title.trim().slice(0, 160) : '';

  return {
    usage: {
      requestId: `opencode:${row.id}`,
      ts,
      sessionId,
      project,
      model,
      input,
      output,
      cacheRead,
      cacheWrite,
      reasoningOutput: reasoning,
      cost,
      reportedCost,
    },
    session: {
      sessionId,
      nativeId: row.session_id,
      parentSessionId: row.parent_id ? `opencode:${row.parent_id}` : null,
      project,
      ts: sessionTs,
      label,
      modelProvider,
      source,
    },
  };
}

/** Build a session metadata row for title/project refresh from `session_v2`. */
export function parseOpenCodeSession(row: RawOpenCodeSession, source = 'local'): OpenCodeSessionRow | null {
  const ts = toUnixSeconds(row.time_created);
  if (!row.id || ts === null) return null;
  return {
    sessionId: `opencode:${row.id}`,
    nativeId: row.id,
    parentSessionId: row.parent_id ? `opencode:${row.parent_id}` : null,
    project: typeof row.directory === 'string' ? row.directory : '',
    ts,
    label: typeof row.title === 'string' ? row.title.trim().slice(0, 160) : '',
    modelProvider: null,
    source,
  };
}

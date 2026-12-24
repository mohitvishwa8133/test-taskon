// The models a provider offers, for the dashboard's model picker, and a quick test that a model can drive the agent.
// For OpenAI-style servers (OpenAI, OpenRouter, LM Studio, and any OpenAI-compatible router such as OmniRoute) the
// list's own facts are kept: where each model comes from, its window, and whether it calls tools and reads images.
import { listModels, openAICompatibleBaseUrl, testConnection } from '@src/llm';
import type { ProviderKind } from '@src/llm';

export interface ModelChoice {
  id: string;
  /** Where the model comes from: the list's `owned_by`, or the part of the id before its first "/". */
  source: string;
  context?: number;
  /** false when the list says the model cannot call tools; the agent needs tools. */
  tools?: boolean;
  vision?: boolean;
  /** Deprecated, or not a chat model, as the list or the model's name says. */
  hidden?: boolean;
}

export interface ProviderInput {
  kind: ProviderKind;
  baseUrl?: string;
  apiKey?: string;
}

type Json = Record<string, unknown>;

const OPENAI_STYLE = new Set<ProviderKind>(['openai', 'openai-compatible', 'openrouter', 'lmstudio']);

function baseOf(input: ProviderInput): string {
  const base =
    input.kind === 'openai'
      ? input.baseUrl || 'https://api.openai.com/v1'
      : openAICompatibleBaseUrl(input.kind, input.baseUrl || undefined);
  if (!base) throw new Error('Give the server address, such as http://localhost:20128/v1');
  return base.replace(/\/+$/, '');
}

function choiceOf(m: Json): ModelChoice {
  const id = String(m.id);
  const caps = (m.capabilities && typeof m.capabilities === 'object' ? m.capabilities : {}) as Json;
  const inputs = Array.isArray(m.input_modalities)
    ? m.input_modalities
    : Array.isArray((m.architecture as Json | undefined)?.input_modalities)
      ? ((m.architecture as Json).input_modalities as unknown[])
      : undefined;
  const params = Array.isArray(m.supported_parameters) ? m.supported_parameters : undefined;
  const context = [m.context_length, m.max_input_tokens, m.max_context_length].find(
    (v): v is number => typeof v === 'number' && v > 0,
  );
  const tools =
    typeof caps.tool_calling === 'boolean' ? caps.tool_calling : params ? params.includes('tools') : undefined;
  return {
    id,
    source: typeof m.owned_by === 'string' && m.owned_by ? m.owned_by : id.includes('/') ? id.split('/')[0] : 'models',
    ...(context ? { context } : {}),
    ...(tools !== undefined ? { tools } : {}),
    ...(inputs ? { vision: inputs.map(String).includes('image') } : {}),
  };
}

/** Every model the provider lists, sorted by source and name. */
export async function providerModels(input: ProviderInput): Promise<ModelChoice[]> {
  if (OPENAI_STYLE.has(input.kind)) {
    const base = baseOf(input);
    let response: Response;
    try {
      response = await fetch(`${base}/models`, {
        headers: input.apiKey ? { authorization: `Bearer ${input.apiKey}` } : {},
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new Error(`Could not reach ${base}. Is the server running?`);
    }
    if (!response.ok) {
      const body = (await response.json().catch(() => null)) as { error?: { message?: string } } | null;
      throw new Error(`${response.status} ${body?.error?.message ?? response.statusText}`.trim());
    }
    const body = (await response.json()) as { data?: Json[] };
    const hidden = new Set((await listModels(input).catch(() => ({ hidden: [] as string[] }))).hidden);
    return (body.data ?? [])
      .map(m => ({ ...choiceOf(m), ...(hidden.has(String(m.id)) ? { hidden: true } : {}) }))
      .sort((a, b) => a.source.localeCompare(b.source) || a.id.localeCompare(b.id));
  }
  // Anthropic, Gemini, Ollama and Bedrock: the extension's own listing, by name.
  const list = await listModels(input);
  const named = (id: string, hidden: boolean): ModelChoice => ({
    id,
    source: input.kind,
    ...(hidden ? { hidden } : {}),
  });
  return [...list.models.map(id => named(id, false)), ...list.hidden.map(id => named(id, true))];
}

/** One short request that asks the model to call a tool: the agent works only with a model that does. */
export async function testModel(input: ProviderInput & { model: string }) {
  const result = await testConnection({
    kind: input.kind,
    modelName: input.model,
    apiKey: input.apiKey,
    baseUrl: input.baseUrl || undefined,
  });
  return { ok: result.ok, toolCalling: result.toolCalling, error: result.error, ms: result.ms };
}

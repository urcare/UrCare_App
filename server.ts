import express from 'express';
import path from 'path';
import crypto from 'crypto';
import dotenv from 'dotenv';
import Groq from 'groq-sdk';
import Anthropic from '@anthropic-ai/sdk';
import multer from 'multer';
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { createServer as createViteServer } from 'vite';
import { UAParser } from 'ua-parser-js';
import { registerMaster } from './server/master';

dotenv.config();

const app = express();
const PORT = Number(process.env.PORT) || 3000;

// Body parser middleware for base64-data-URL payloads (chat/report/plan
// attachments elsewhere in the app — all well under this). Large media
// (Care Team Status images/videos) uploads as real binary via multer +
// Supabase Storage instead (see /api/admin/status below), not through this
// JSON body parser, so this limit stays modest.
// The raw bytes are kept as well: the Razorpay webhook signature is computed
// over the exact body Razorpay sent.
app.use(express.json({ limit: '25mb', verify: (req, _res, buf) => { (req as any).rawBody = buf; } }));
app.use(express.urlencoded({ extended: true, limit: '25mb' }));

// Never let a browser/WebView cache an /api/* response — the website and
// the native app are the exact same server and the exact same data (the
// app's Capacitor shell just points at this same URL, see
// capacitor.config.ts), so if the two ever visibly disagree (e.g. a
// product edited in the admin panel showing on the website but not yet in
// the app) it is this kind of stale HTTP cache, not two separate catalogs.
app.use('/api', (_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

// The iOS app bundles its screens (App Store Guideline 4.2), so its page
// origin is capacitor://localhost and its /api calls are cross-origin. Allow
// exactly the native app origins; auth is a Bearer token, not cookies.
const NATIVE_APP_ORIGINS = new Set(['capacitor://localhost', 'ionic://localhost', 'https://localhost', 'http://localhost']);
app.use('/api', (req, res, next) => {
  const origin = req.headers.origin;
  if (origin && NATIVE_APP_ORIGINS.has(origin)) {
    res.set('Access-Control-Allow-Origin', origin);
    res.set('Vary', 'Origin');
    res.set('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    res.set('Access-Control-Allow-Headers', req.headers['access-control-request-headers'] || 'Authorization, Content-Type');
    res.set('Access-Control-Max-Age', '86400');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
  }
  next();
});

// Real binary file uploads (currently: Care Team Status media) — kept in
// memory just long enough to stream straight into Supabase Storage, never
// written to local disk.
const uploadMedia = multer({ storage: multer.memoryStorage(), limits: { fileSize: 100 * 1024 * 1024 } });

// Every AI call in this app goes through callAIForJson (further down), which
// uses Claude when ANTHROPIC_API_KEY is set and falls back to Groq
// (GROQ_API_KEY, https://console.groq.com/keys) when Claude is missing or a
// Claude call fails. With only GROQ_API_KEY set, the app behaves exactly as
// before. Groq setup below — two different models, picked by whether THIS call includes an image —
// verified directly against the real Groq API before shipping this:
// - qwen/qwen3.8-27b: the vision-capable model, used whenever an image is
//   attached. It reliably follows a strict JSON schema for image input, but
//   (tested) flatly refuses pure-text input ("I'm a vision-based AI").
// - openai/gpt-oss-20b: text-only, used whenever there's no image (typed
//   report text, a food description, the daily quote). Reliable with a
//   strict JSON schema; the larger openai/gpt-oss-120b was tried first and
//   occasionally emitted malformed JSON that failed schema validation.
const GROQ_VISION_MODEL = 'qwen/qwen3.8-27b';
const GROQ_TEXT_MODEL = 'openai/gpt-oss-20b';
const GROQ_CHAT_MODEL = 'openai/gpt-oss-120b';

// Lazy Groq client helper
function getGroqClient(): Groq | null {
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) {
    console.warn('GROQ_API_KEY is not set in environment.');
    return null;
  }
  // maxRetries: 0 — the SDK's own default retry-with-backoff on a 429 was
  // stacking on top of our own explicit rate-limit handling below (see
  // callGroqForVisionWithRetry), each layer waiting and retrying
  // independently. That double-backoff was a real, measured contributor to
  // a long multi-page PDF upload taking far longer than the actual token
  // budget requires — we now own retry timing completely ourselves.
  return new Groq({ apiKey, maxRetries: 0 });
}

// ----------------------------------------------------------------------------
// VISION-MODEL RATE LIMITING — Groq's free tier enforces a hard 1000
// output-tokens-PER-MINUTE ceiling on the vision model specifically (see
// callGroqForJson below); asking for more doesn't get truncated, the whole
// request is rejected outright. A multi-page PDF upload calls this model
// once per page — firing those back-to-back (as the old flat 350ms delay
// did) mostly just bought 429s well before a minute of real budget had
// elapsed, and a page that failed was silently dropped rather than retried,
// which is exactly why a long upload was both slow AND incomplete.
// This tracks ACTUAL token usage (not the requested max) in a rolling
// 60-second window, process-wide (the ceiling is per API key, not per
// user), and makes every vision call wait until it can actually fit before
// ever sending it — so calls mostly succeed on the first try instead of
// bouncing off 429s.
// ----------------------------------------------------------------------------
const VISION_TOKENS_PER_MINUTE = 1000;
const visionUsageLog: { time: number; tokens: number }[] = [];

function pruneVisionUsageLog(now: number) {
  while (visionUsageLog.length && now - visionUsageLog[0].time >= 60_000) visionUsageLog.shift();
}

async function waitForVisionBudget(estimatedTokens: number): Promise<void> {
  for (;;) {
    const now = Date.now();
    pruneVisionUsageLog(now);
    const used = visionUsageLog.reduce((sum, e) => sum + e.tokens, 0);
    if (used + estimatedTokens <= VISION_TOKENS_PER_MINUTE || visionUsageLog.length === 0) return;
    const waitMs = Math.max(300, 60_000 - (now - visionUsageLog[0].time) + 100);
    await new Promise((r) => setTimeout(r, waitMs));
  }
}

function recordVisionUsage(tokens: number) {
  visionUsageLog.push({ time: Date.now(), tokens: Math.max(1, tokens) });
}

// Strips the data-URL prefix ("data:image/jpeg;base64," or "data:application/pdf;base64,") if present.
function toRawBase64(fileBase64: string): string {
  return fileBase64.replace(/^data:[a-zA-Z0-9.+/-]+;base64,/, '');
}

function fileMediaType(fileBase64: string): string {
  const match = /^data:([a-zA-Z0-9.+/-]+);base64,/.exec(fileBase64);
  return match?.[1] || 'image/jpeg';
}

/** Thrown by callGroqForJson when the input was a PDF — Groq's vision model
 *  reads images only, not PDF bytes, unlike the old Claude setup.
 *  Callers that accept a PDF upload (report/daily-plan) must catch this and
 *  return a real, honest rejection instead of silently misreading it. */
class PdfNotSupportedError extends Error {}

/** Pulls a short, safe-to-show diagnostic string out of whatever an AI call
 *  actually threw (a structured Groq API error, a plain Error, or something
 *  else entirely) — the catch blocks around each analyze-* endpoint used to
 *  collapse every failure into the same generic "check your connection"
 *  message, which reads as a network problem even when the real cause was
 *  a rate limit, a malformed model response, or an outage — completely
 *  undiagnosable from the client, and this app has no server-log access to
 *  fall back on. Attached to the response as `debugReason` so a repeat
 *  failure is actually readable on the device that hit it. */
function extractDebugReason(error: any): string | undefined {
  const msg = error?.error?.error?.message || error?.error?.message || error?.message;
  if (!msg || typeof msg !== 'string') return undefined;
  return msg.length > 160 ? `${msg.slice(0, 160)}…` : msg;
}

/** Fills in any top-level required key missing from a salvaged partial
 *  result (see callGroqForJson's json_validate_failed handling) with a
 *  type-appropriate empty default — [] for an array-typed field, null for
 *  everything else — never a fabricated value. */
function fillMissingRequiredKeys(partial: Record<string, any>, schema: Record<string, any>): Record<string, any> {
  const required: string[] = schema.required || [];
  const properties: Record<string, any> = schema.properties || {};
  const result = { ...partial };
  for (const key of required) {
    if (result[key] !== undefined) continue;
    const propType = properties[key]?.type;
    const isArrayType = propType === 'array' || (Array.isArray(propType) && propType.includes('array'));
    result[key] = isArrayType ? [] : null;
  }
  return result;
}

// Runs a Groq vision/text call and asks for structured JSON output via
// response_format's JSON schema (OpenAI-compatible Chat Completions API —
// see console.groq.com/docs/structured-outputs). `fileBase64`, when present,
// MUST be an image — see PdfNotSupportedError above.
async function callGroqForJson(opts: {
  client: Groq;
  system: string;
  text: string;
  imageBase64?: string;
  toolName: string;
  inputSchema: Record<string, any>;
  /** Defaults to 1536 — plenty for a single short structured answer (a
   *  quote, one food item). Callers whose schema can legitimately grow large
   *  (many biomarkers each with their own explanation, many daily-plan
   *  steps) MUST pass a bigger budget — the model silently truncates
   *  mid-JSON when it runs out, which drops whole fields (like biomarkers)
   *  rather than erroring, so this was previously a real, hard-to-notice bug. */
  maxTokens?: number;
}): Promise<Record<string, any>> {
  const content: Groq.Chat.ChatCompletionContentPart[] = [];
  let hasImage = false;
  if (opts.imageBase64) {
    const mediaType = fileMediaType(opts.imageBase64);
    if (mediaType === 'application/pdf') throw new PdfNotSupportedError();
    const dataUrl = opts.imageBase64.startsWith('data:') ? opts.imageBase64 : `data:${mediaType};base64,${toRawBase64(opts.imageBase64)}`;
    content.push({ type: 'image_url', image_url: { url: dataUrl } });
    hasImage = true;
  }
  content.push({ type: 'text', text: opts.text });

  // Tested directly against the real API: this Groq account's free tier
  // enforces a HARD 1000 output-tokens-PER-MINUTE ceiling on the vision
  // model specifically — asking for more doesn't just get truncated, the
  // ENTIRE request is rejected (429) before it even runs. So a vision call
  // must always stay at or under 1000, no matter what the caller requested;
  // the text model wasn't observed to hit this in testing.
  const requestedMaxTokens = opts.maxTokens ?? 1536;
  const effectiveMaxTokens = hasImage ? Math.min(requestedMaxTokens, 1000) : requestedMaxTokens;

  const requestOnce = () => opts.client.chat.completions.create({
    model: hasImage ? GROQ_VISION_MODEL : GROQ_TEXT_MODEL,
    max_completion_tokens: effectiveMaxTokens,
    // Deterministic — this is structured data extraction, not creative
    // writing; temperature 0 measurably reduced garbled/inconsistent output
    // in testing (e.g. a biomarker value coming back as literal "}, {").
    temperature: 0,
    messages: [
      { role: 'system', content: opts.system },
      { role: 'user', content },
    ],
    response_format: {
      type: 'json_schema',
      // strict — every schema passed to this function must mark ALL its
      // properties (at every nesting level) required, using a ['x','null']
      // type union for anything actually optional, plus additionalProperties:
      // false on every object. Tested: best-effort (strict:false) was
      // unreliable — it sometimes returned only isValidReport and dropped
      // every other field, which is exactly the silent-data-loss bug this
      // whole file is already once bitten by (see maxTokens comment above).
      json_schema: { name: opts.toolName, schema: opts.inputSchema, strict: true },
    },
  });

  let completion: Groq.Chat.Completions.ChatCompletion;
  // Up to 3 attempts total for a vision call, ONLY on an actual 429 — a
  // multi-page PDF calls this once per page, and a page that silently lost
  // its 429 used to just vanish from the extracted plan with no retry at
  // all (see waitForVisionBudget above for why 429s happen in the first
  // place). Every attempt still waits for real budget first, so this
  // doesn't turn into another blind hammer against the same ceiling.
  const maxAttempts = hasImage ? 3 : 1;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (hasImage) await waitForVisionBudget(effectiveMaxTokens);
    try {
      completion = await requestOnce();
      if (hasImage) recordVisionUsage(completion.usage?.completion_tokens ?? effectiveMaxTokens);
      break;
    } catch (err: any) {
      const isRateLimited = err?.status === 429 || err?.error?.error?.code === 'rate_limit_exceeded';
      if (isRateLimited && attempt < maxAttempts) {
        // The account-wide budget was already exhausted by a call outside
        // our own tracking (or our estimate undercounted) — force the
        // tracker to treat the whole current window as spent so the next
        // waitForVisionBudget call above actually waits instead of
        // immediately retrying into the same 429.
        recordVisionUsage(VISION_TOKENS_PER_MINUTE);
        continue;
      }
      // Tested directly against the real API: on a long/dense generation (a
      // 19-row lab report), the model sometimes emits a real, complete,
      // internally-valid `biomarkers` array but stops without also writing
      // the other required top-level keys — Groq's strict mode then rejects
      // the WHOLE call with a 400 before ever returning it to us, discarding
      // a perfectly good extraction. If that's what happened, salvage the
      // model's own JSON (in `failed_generation`) instead of failing outright —
      // real data it already read, just missing bookkeeping fields we can
      // safely default (never fabricating what it didn't find).
      const apiError = err?.error?.error;
      if (apiError?.code === 'json_validate_failed' && typeof apiError?.failed_generation === 'string') {
        try {
          const partial = JSON.parse(apiError.failed_generation);
          console.error(`callGroqForJson: '${opts.toolName}' failed strict validation — salvaged a partial result instead of discarding it.`);
          return fillMissingRequiredKeys(partial, opts.inputSchema);
        } catch {
          // The salvaged text wasn't valid JSON either — nothing to recover, fall through.
        }
      }
      throw err;
    }
  }

  const choice = completion.choices[0];
  if (choice?.finish_reason === 'length') {
    // The JSON was cut off mid-generation — whatever fields hadn't been
    // emitted yet (often the biggest ones, like `biomarkers`) are just
    // missing, not present-but-empty, so this MUST be surfaced rather than
    // silently returned as a valid-looking partial result.
    console.error(`callGroqForJson: '${opts.toolName}' hit max_completion_tokens (${effectiveMaxTokens}) — response was truncated.`);
  }

  try {
    return JSON.parse(choice?.message?.content || '{}');
  } catch {
    console.error(`callGroqForJson: '${opts.toolName}' returned non-JSON output:`, choice?.message?.content);
    return {};
  }
}

// ============================================================================
// CLAUDE (Anthropic) — primary AI provider when ANTHROPIC_API_KEY is set.
// Two tiers, both overridable from .env without a code change:
// - heavy (lab reports, daily-plan pages): Claude Sonnet 5.5 — reads PDFs
//   natively and has no tiny per-minute output ceiling, so dense multi-panel
//   reports come back complete.
// - light (food scan, custom-step safety check, daily quote): Claude Haiku
//   4.5 — the cheapest/fastest Claude, plenty for short structured answers.
// Any Claude failure (outage, rate limit, refusal, bad output) falls back to
// Groq inside callAIForJson, so a user never sees a hard failure just
// because one provider had a bad moment.
// ============================================================================
type AITier = 'heavy' | 'light';
type ClaudeEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

const CLAUDE_MODELS: Record<AITier, string> = {
  heavy: process.env.CLAUDE_HEAVY_MODEL || 'claude-sonnet-5-5',
  // Haiku 5.5: about 10x cheaper than Haiku 4.5 for the short structured jobs.
  light: process.env.CLAUDE_LIGHT_MODEL || 'claude-haiku-5-5',
};
// heavy stays at 16000 — tried bumping this to 24000 for extra headroom on
// a long multi-page plan, but the Anthropic SDK refuses ANY non-streaming
// call above its own internal ~16-18k-token safety threshold ("Streaming
// is required for operations that may take longer than 10 minutes"),
// confirmed directly against the real API. 16000 is comfortably under that
// and was never actually the bottleneck anyway — the native whole-PDF read
// (see isWholePdf below) is what fixes multi-page extraction, not a bigger
// token budget; a real 12-step, 2-page test plan used well under half of
// this.
const CLAUDE_MAX_TOKENS: Record<AITier, number> = { heavy: 16000, light: 4096 };
// Lab-report/plan extraction is transcription plus light interpretation, not
// deep reasoning — "low" keeps it fast and cheap. Raise to "medium" in .env
// if results ever look shallow.
const CLAUDE_HEAVY_EFFORT = (process.env.CLAUDE_HEAVY_EFFORT || 'low') as ClaudeEffort;
const CLAUDE_IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);

let claudeClient: Anthropic | null = null;
function getClaudeClient(): Anthropic | null {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) return null;
  // The SDK's own retries (2, honoring retry-after on 429/5xx) are the only
  // retry layer for Claude — anything still failing after them goes to Groq.
  if (!claudeClient) claudeClient = new Anthropic({ apiKey, maxRetries: 2, timeout: 120_000 });
  return claudeClient;
}

function isAIConfigured(): boolean {
  return !!(process.env.ANTHROPIC_API_KEY || process.env.GROQ_API_KEY);
}

/** Rewrites the Groq-style strict schemas used throughout this file into the
 *  shape Claude's structured outputs accept: a nullable union written as
 *  `type: ['string', 'null']` becomes `anyOf: [{type: 'string', ...}, {type:
 *  'null'}]` (keeping the non-null branch's own properties/items/enum), at
 *  every nesting level. */
function toClaudeSchema(schema: any): any {
  if (Array.isArray(schema)) return schema.map(toClaudeSchema);
  if (!schema || typeof schema !== 'object') return schema;
  const out: Record<string, any> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === 'properties' && value && typeof value === 'object') {
      out.properties = Object.fromEntries(Object.entries(value as Record<string, any>).map(([k, v]) => [k, toClaudeSchema(v)]));
    } else if (key === 'items' || key === 'anyOf' || key === 'allOf') {
      out[key] = toClaudeSchema(value);
    } else {
      out[key] = value;
    }
  }
  if (Array.isArray(out.type)) {
    const types: string[] = out.type;
    const nonNull = types.filter((t) => t !== 'null');
    if (types.includes('null') && nonNull.length === 1) {
      const { description, ...rest } = out;
      // An enum on the non-null branch may only list values of that type —
      // `null` lives in the separate { type: 'null' } branch.
      if (Array.isArray(rest.enum)) rest.enum = rest.enum.filter((v: unknown) => v !== null);
      return {
        ...(description ? { description } : {}),
        anyOf: [{ ...rest, type: nonNull[0] }, { type: 'null' }],
      };
    }
  }
  return out;
}

type AIJsonOptions = {
  system: string;
  text: string;
  /** A data URL (or raw base64) of an image — or, with Claude, a PDF. */
  imageBase64?: string;
  toolName: string;
  inputSchema: Record<string, any>;
  /** Output budget for the Groq path only (see callGroqForJson) — Claude
   *  uses CLAUDE_MAX_TOKENS for its tier instead, since it has no tiny
   *  per-minute output ceiling to squeeze under. */
  maxTokens?: number;
  tier: AITier;
};

async function callClaudeForJson(client: Anthropic, opts: AIJsonOptions): Promise<Record<string, any>> {
  const model = CLAUDE_MODELS[opts.tier];
  const content: Anthropic.ContentBlockParam[] = [];
  if (opts.imageBase64) {
    const mediaType = fileMediaType(opts.imageBase64);
    const data = toRawBase64(opts.imageBase64);
    if (mediaType === 'application/pdf') {
      content.push({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data } });
    } else if (CLAUDE_IMAGE_TYPES.has(mediaType)) {
      content.push({ type: 'image', source: { type: 'base64', media_type: mediaType as 'image/jpeg', data } });
    } else {
      throw new Error(`Unsupported file type for Claude: ${mediaType}`);
    }
  }
  content.push({ type: 'text', text: opts.text });

  const outputConfig: Anthropic.OutputConfig = {
    format: { type: 'json_schema', schema: toClaudeSchema(opts.inputSchema) },
  };
  // Effort is set for the heavy tier only; the light tier uses the model's default.
  if (opts.tier === 'heavy' && !model.startsWith('claude-haiku')) outputConfig.effort = CLAUDE_HEAVY_EFFORT;

  const response = await client.messages.create({
    model,
    max_tokens: CLAUDE_MAX_TOKENS[opts.tier],
    // Identical for every user of this feature — cached, so repeat calls
    // within a few minutes pay ~10% for it.
    system: [{ type: 'text', text: opts.system, cache_control: { type: 'ephemeral' } }],
    messages: [{ role: 'user', content }],
    output_config: outputConfig,
  });

  if (response.stop_reason === 'refusal') {
    throw new Error(`Claude declined '${opts.toolName}' (${response.stop_details?.category ?? 'no category'})`);
  }
  if (response.stop_reason === 'max_tokens') {
    console.error(`callClaudeForJson: '${opts.toolName}' hit max_tokens (${CLAUDE_MAX_TOKENS[opts.tier]}) — response was truncated.`);
  }
  const textBlock = response.content.find((b): b is Anthropic.TextBlock => b.type === 'text');
  if (!textBlock) throw new Error(`Claude returned no text for '${opts.toolName}'`);
  // A truncated response fails to parse here and throws — which sends this
  // call on to Groq rather than returning a silently partial result.
  return JSON.parse(textBlock.text);
}

/** The one entry point every AI feature uses: Claude first (when
 *  configured), Groq as the fallback. Returns which model actually answered
 *  so callers that record it (food_scans.model_version) stay accurate.
 *  Throws PdfNotSupportedError only when the call ends up on Groq with a PDF. */
async function callAIForJson(opts: AIJsonOptions): Promise<{ data: Record<string, any>; model: string }> {
  const claude = getClaudeClient();
  const groq = getGroqClient();
  if (claude) {
    try {
      return { data: await callClaudeForJson(claude, opts), model: CLAUDE_MODELS[opts.tier] };
    } catch (err) {
      if (!groq) throw err;
      console.error(`callAIForJson: Claude failed for '${opts.toolName}', falling back to Groq —`, extractDebugReason(err));
    }
  }
  if (!groq) throw new Error('No AI provider is configured (set ANTHROPIC_API_KEY or GROQ_API_KEY).');
  const data = await callGroqForJson({ ...opts, client: groq });
  return { data, model: opts.imageBase64 ? GROQ_VISION_MODEL : GROQ_TEXT_MODEL };
}

// ============================================================================
// SUPABASE — service-role client (server-only, bypasses RLS). Every real
// record lives in Postgres; nothing here is cached in memory.
// ============================================================================

function getSupabaseAdmin(): SupabaseClient | null {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) {
    console.warn('SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY not configured.');
    return null;
  }
  return createClient(url, key, { auth: { persistSession: false } });
}

/** Verifies the caller's real Supabase session (Google or email login) from the Authorization header. */
async function verifyUser(req: express.Request): Promise<{ id: string; email: string } | null> {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
  if (!token) return null;
  const supabase = getSupabaseAdmin();
  if (!supabase) return null;
  const { data, error } = await supabase.auth.getUser(token);
  if (error || !data.user) return null;
  return { id: data.user.id, email: data.user.email || '' };
}

function requireUser(handler: (req: express.Request, res: express.Response, user: { id: string; email: string }) => any) {
  return async (req: express.Request, res: express.Response) => {
    const user = await verifyUser(req);
    if (!user) return res.status(401).json({ error: 'Please sign in again.' });
    return handler(req, res, user);
  };
}

// ============================================================================
// ADMIN AUTH — checked ONLY here on the server against ADMIN_EMAIL/PASSWORD
// in .env. Never shipped to the browser bundle. Issues a signed, expiring
// session token (HMAC-SHA256) — no admin password is ever stored client-side.
// ============================================================================

function signAdminToken(email: string): string {
  const secret = process.env.ADMIN_SESSION_SECRET || '';
  const expiry = Date.now() + 12 * 60 * 60 * 1000; // 12 hours
  const payload = `${email}:${expiry}`;
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('hex');
  return Buffer.from(`${payload}:${sig}`).toString('base64');
}

function verifyAdminToken(token: string): boolean {
  try {
    const secret = process.env.ADMIN_SESSION_SECRET || '';
    const decoded = Buffer.from(token, 'base64').toString('utf8');
    const [email, expiryStr, sig] = decoded.split(':');
    const expiry = Number(expiryStr);
    if (!email || !expiry || !sig) return false;
    if (Date.now() > expiry) return false;
    const expectedSig = crypto.createHmac('sha256', secret).update(`${email}:${expiry}`).digest('hex');
    return crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expectedSig));
  } catch {
    return false;
  }
}

function requireAdmin(handler: (req: express.Request, res: express.Response) => any) {
  return (req: express.Request, res: express.Response) => {
    const authHeader = req.headers.authorization || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
    if (!token || !verifyAdminToken(token)) {
      return res.status(401).json({ error: 'Admin session expired or invalid. Please log in again.' });
    }
    return handler(req, res);
  };
}

/** Writes one real notification row for a real event — never called
 *  speculatively/on a timer, only right after something has actually
 *  happened to this user (a prescription was issued, a report was
 *  reviewed, an order changed). Swallows its own errors: a notification
 *  failing to write should never fail the request that triggered it. */
async function createNotification(
  supabase: SupabaseClient,
  userId: string,
  type: 'prescription' | 'report' | 'order' | 'plan' | 'system' | 'chat',
  title: string,
  body?: string,
  data?: Record<string, any>,
): Promise<void> {
  try {
    await supabase.from('notifications').insert({ user_id: userId, type, title, body: body || null, data: data || {} });
  } catch (err) {
    console.warn('createNotification failed:', err);
  }
  // Also to the phone's notification bar (Firebase push), even with the app
  // closed. Plan reminders are already scheduled on the phone itself.
  if (!data?.dedupeKey) sendPushToUser(supabase, userId, title, body || '', { type, ...(data || {}) }).catch(() => {});
}

// ----------------------------------------------------------------------------
// FIREBASE CLOUD MESSAGING (push) — set FIREBASE_SERVICE_ACCOUNT to the
// service-account JSON of the Firebase project (raw JSON or base64). Phones
// register their FCM token via /api/push/register (kept in app_metadata).
// Without the variable, push is simply off and nothing else changes.
// ----------------------------------------------------------------------------
function firebaseServiceAccount(): { project_id: string; client_email: string; private_key: string } | null {
  const raw = (process.env.FIREBASE_SERVICE_ACCOUNT || '').trim();
  if (!raw) return null;
  try {
    const json = JSON.parse(raw.startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8'));
    return json?.private_key && json?.client_email && json?.project_id ? json : null;
  } catch {
    return null;
  }
}

let fcmToken: { value: string; expires: number } | null = null;
async function fcmAccessToken(): Promise<string | null> {
  const sa = firebaseServiceAccount();
  if (!sa) return null;
  if (fcmToken && fcmToken.expires > Date.now() + 60_000) return fcmToken.value;
  const now = Math.floor(Date.now() / 1000);
  const b64url = (o: any) => Buffer.from(typeof o === 'string' ? o : JSON.stringify(o)).toString('base64url');
  const unsigned = `${b64url({ alg: 'RS256', typ: 'JWT' })}.${b64url({ iss: sa.client_email, scope: 'https://www.googleapis.com/auth/firebase.messaging', aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 })}`;
  const signature = crypto.createSign('RSA-SHA256').update(unsigned).sign(sa.private_key, 'base64url');
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${signature}` }),
  });
  const json: any = await res.json().catch(() => null);
  if (!res.ok || !json?.access_token) { console.warn('FCM auth failed:', json?.error || res.status); return null; }
  fcmToken = { value: json.access_token, expires: Date.now() + (Number(json.expires_in) || 3600) * 1000 };
  return fcmToken.value;
}

async function sendPushToUser(supabase: any, userId: string, title: string, body: string, data: Record<string, any> = {}) {
  const sa = firebaseServiceAccount();
  if (!sa) return;
  const { data: got } = await supabase.auth.admin.getUserById(userId);
  const tokens: string[] = Array.isArray(got?.user?.app_metadata?.push_tokens) ? got.user.app_metadata.push_tokens : [];
  if (!tokens.length) return;
  const access = await fcmAccessToken();
  if (!access) return;
  const stringData = Object.fromEntries(Object.entries(data).filter(([, v]) => v != null).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]));
  const dead: string[] = [];
  await Promise.all(tokens.map(async (token) => {
    const r = await fetch(`https://fcm.googleapis.com/v1/projects/${sa.project_id}/messages:send`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${access}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: {
          token,
          notification: { title: title.slice(0, 120), body: body.slice(0, 300) },
          data: stringData,
          android: { priority: 'high', notification: { channel_id: 'urcare', icon: 'ic_stat_urcare', color: '#059669', sound: 'default' } },
        },
      }),
    }).catch(() => null);
    if (r && (r.status === 404 || r.status === 400)) {
      const err: any = await r.json().catch(() => null);
      if (r.status === 404 || /UNREGISTERED|INVALID_ARGUMENT/.test(JSON.stringify(err || ''))) dead.push(token);
    }
  }));
  if (dead.length) {
    await supabase.auth.admin.updateUserById(userId, { app_metadata: { ...(got.user.app_metadata || {}), push_tokens: tokens.filter((t) => !dead.includes(t)) } });
  }
}

/** Writes one "My Timeline" row for a real server-side/admin-driven action
 *  (a prescription issued, an order updated, a report/plan uploaded) — the
 *  same audit-trail table the client writes its own entries into directly
 *  for user-initiated actions, just via service_role here since these are
 *  actions done TO the user's account, not BY it. */
async function createActivityLog(
  supabase: SupabaseClient,
  userId: string,
  action: 'created' | 'uploaded' | 'updated' | 'deleted',
  category: 'report' | 'plan' | 'profile' | 'target' | 'prescription' | 'order' | 'assessment' | 'meal',
  title: string,
  detail?: string,
  data?: Record<string, any>,
): Promise<void> {
  try {
    await supabase.from('activity_log').insert({ user_id: userId, action, category, title, detail: detail || null, data: data || {} });
  } catch (err) {
    console.warn('createActivityLog failed:', err);
  }
}

// ================= API ENDPOINTS =================

// Health check
app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    aiConfigured: isAIConfigured(),
    aiProvider: process.env.ANTHROPIC_API_KEY ? 'claude' : process.env.GROQ_API_KEY ? 'groq' : null,
    supabaseConfigured: !!(process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY),
  });
});

// What UrCare knows about a person (profile, conditions, medicines, sugar/BP,
// lab findings) as plain text — the context for the AI plan.
async function buildUserHealthContext(supabase: SupabaseClient, userId: string): Promise<string> {
  const [{ data: profile }, { data: hp }, { data: reports }] = await Promise.all([
    supabase.from('profiles').select('full_name').eq('user_id', userId).maybeSingle(),
    supabase.from('health_profiles').select('age, gender, height, weight, target_weight_kg, goal, diet_preference, existing_concerns, activity_level, extra_data').eq('user_id', userId).maybeSingle(),
    supabase.from('lab_reports').select('report_name, uploaded_at, biomarkers, identified_risks').eq('user_id', userId).order('uploaded_at', { ascending: false }).limit(2),
  ]);
  const lines: string[] = [];
  if (profile?.full_name) lines.push(`Name: ${profile.full_name}`);
  if (hp) {
    if (hp.age) lines.push(`Age: ${hp.age}`);
    if (hp.gender) lines.push(`Gender: ${hp.gender}`);
    if (hp.height && hp.weight) lines.push(`Height ${hp.height} cm, weight ${hp.weight} kg${hp.target_weight_kg ? `, target ${hp.target_weight_kg} kg` : ''}`);
    if (hp.goal) lines.push(`Goal: ${String(hp.goal).replace(/_/g, ' ')}`);
    if (hp.diet_preference) lines.push(`Diet: ${hp.diet_preference}`);
    if (hp.activity_level) lines.push(`Activity: ${String(hp.activity_level).replace(/_/g, ' ')}`);
    const conditions = (hp.existing_concerns || []).filter((c: string) => c && c !== 'None');
    lines.push(`Medical conditions: ${conditions.length ? conditions.join(', ') : 'none reported'}`);
    const dd = hp.extra_data?.healthDeepDive || {};
    if (dd.medicinesText) lines.push(`Medicines: ${dd.medicinesText}`);
    if (dd.onInsulin === 'yes') lines.push(`On insulin${dd.insulinDetails ? `: ${dd.insulinDetails}` : ''}`);
    if (dd.fastingSugar || dd.postMealSugar || dd.hba1c) lines.push(`Self-reported sugar: fasting ${dd.fastingSugar || '?'}, post-meal ${dd.postMealSugar || '?'}, HbA1c ${dd.hba1c || '?'}`);
    if (dd.bloodPressure) lines.push(`Self-reported BP: ${dd.bloodPressure}`);
    if (dd.sleepHours) lines.push(`Sleep: ${dd.sleepHours} hours`);
    if (dd.stressLevel) lines.push(`Stress: ${dd.stressLevel}`);
  }
  for (const r of reports || []) {
    const abnormal = (r.biomarkers || []).filter((b: any) => b.status && b.status !== 'normal')
      .map((b: any) => `${b.name} ${b.value} (${b.status}, ref ${b.referenceRange})`);
    lines.push(`Lab report "${r.report_name}" (${String(r.uploaded_at).slice(0, 10)}): ${abnormal.length ? 'abnormal — ' + abnormal.join('; ') : 'all values normal'}`);
  }
  if (!reports?.length) lines.push('No lab reports uploaded yet.');
  return lines.join('\n');
}

// ----------------------------------------------------------------------------
// DAILY QUOTE — one real Groq-generated line per calendar day, cached in
// memory so every user gets the same quote for the day and Groq is only
// called once per day (on the first request after midnight), not once per
// page load. Not personalized, so no auth needed.
// ----------------------------------------------------------------------------
let dailyQuoteCache: { date: string; en: string; hi: string } | null = null;
const DAILY_QUOTE_FALLBACK = { en: 'Discipline today, freedom tomorrow.', hi: 'आज अनुशासन, कल आज़ादी।' };

app.get('/api/daily-quote', async (req, res) => {
  const today = new Date().toISOString().slice(0, 10);
  if (dailyQuoteCache && dailyQuoteCache.date === today) {
    return res.json({ en: dailyQuoteCache.en, hi: dailyQuoteCache.hi });
  }

  if (!isAIConfigured()) return res.json(DAILY_QUOTE_FALLBACK);

  try {
    const { data: parsed } = await callAIForJson({
      tier: 'light',
      system: 'You write one short, original, motivating line for a metabolic-health/diabetes-reversal app\'s home screen, in the spirit of "Discipline today, freedom tomorrow." Under 10 words, no clichés about "journeys", no medical claims, no emoji. Provide an English version and a natural (not literally/machine-translated-sounding) Hindi version with the same meaning.',
      text: `Write today's motivational line (today is ${today}).`,
      toolName: 'record_daily_quote',
      inputSchema: {
        type: 'object',
        properties: {
          en: { type: 'string', description: "The English quote, under 10 words." },
          hi: { type: 'string', description: 'The Hindi quote, same meaning, natural Hindi phrasing.' },
        },
        required: ['en', 'hi'],
        additionalProperties: false,
      },
    });
    if (!parsed.en || !parsed.hi) throw new Error('Incomplete quote from AI');
    dailyQuoteCache = { date: today, en: parsed.en, hi: parsed.hi };
    res.json({ en: parsed.en, hi: parsed.hi });
  } catch (error) {
    console.error('Error generating daily quote:', error);
    res.json(DAILY_QUOTE_FALLBACK);
  }
});

// ----------------------------------------------------------------------------
// ADMIN LOGIN
// ----------------------------------------------------------------------------
app.post('/api/admin/login', (req, res) => {
  const { email, password } = req.body;
  const adminEmail = process.env.ADMIN_EMAIL || '';
  const adminPassword = process.env.ADMIN_PASSWORD || '';

  if (!adminEmail || !adminPassword) {
    return res.status(500).json({ error: 'Admin login is not configured on the server.' });
  }

  const emailOk = typeof email === 'string' && email.trim().toLowerCase() === adminEmail.toLowerCase();
  const passwordOk = typeof password === 'string' &&
    Buffer.from(password).length === Buffer.from(adminPassword).length &&
    crypto.timingSafeEqual(Buffer.from(password), Buffer.from(adminPassword));

  if (!emailOk || !passwordOk) {
    return res.status(401).json({ error: 'Invalid admin email or password.' });
  }

  res.json({ success: true, token: signAdminToken(adminEmail) });
});

// ----------------------------------------------------------------------------
// CONDITION ↔ REVERSAL-PLAN-TAG VOCABULARY — shared by report analysis below
// (which can ADD to a user's real conditions) and /api/daily-plan further
// down (which reads them back to pick sections). Nothing here is AI — it's
// the same static lookup table either way.
// ----------------------------------------------------------------------------

// Mirrors the condition checkboxes in OnboardingFlow.tsx / EditHealthProfileModal.tsx
// — keep this in sync if that list changes. Maps the label the user picked
// (stored verbatim in health_profiles.existing_concerns) to the canonical
// tag used on reversal_plan_sections.condition_tags.
const CONDITION_LABEL_TO_TAG: Record<string, string> = {
  'Diabetes / Pre-Diabetes': 'diabetes',
  'Obesity': 'obesity',
  'High Blood Pressure': 'hypertension',
  'High Cholesterol / Fatty Liver': 'fatty_liver',
  'Thyroid (Hypo/Hyper)': 'thyroid',
  'PCOS / PCOD': 'pcos',
  'Neuropathy (Nerve Pain/Tingling)': 'neuropathy',
  'Diabetic Retinopathy': 'retinopathy',
  'Heart Disease': 'heart_disease',
  'Kidney Disease': 'kidney_disease',
  'Joint Pain / Arthritis': 'joint_pain',
  'Chronic Fatigue': 'chronic_fatigue',
  'Sleep Apnea / Sleep Issues': 'sleep_apnea',
  'Erectile Dysfunction': 'erectile_dysfunction',
  'Uric Acid / Gout': 'uric_acid_gout',
  'Digestive / IBS': 'digestive_issues',
};

function conditionLabelsToTags(labels: string[] | null | undefined): Set<string> {
  const tags = new Set<string>();
  for (const label of labels || []) {
    const tag = CONDITION_LABEL_TO_TAG[label];
    if (tag) tags.add(tag);
  }
  return tags;
}

// Inverse lookup — turns a derived tag back into the exact condition label
// stored in health_profiles.existing_concerns.
const TAG_TO_CONDITION_LABEL: Record<string, string> = Object.fromEntries(
  Object.entries(CONDITION_LABEL_TO_TAG).map(([label, tag]) => [tag, label])
);

// Deterministic (NOT AI) biomarker-name → condition-tag rules. Only an
// ABNORMAL (low/high/critical) biomarker whose name matches one of these
// counts — a normal reading never adds a condition. This is what lets a lab
// report automatically WIDEN (never shrink) which reversal_plan_sections a
// user's Daily Plan pulls from, the moment a real report is uploaded.
const BIOMARKER_NAME_TO_TAG: { pattern: RegExp; tag: string }[] = [
  { pattern: /hba1c|glucose|blood sugar|fasting sugar|post.?prandial|insulin/i, tag: 'diabetes' },
  { pattern: /cholesterol|\bldl\b|\bhdl\b|triglyceride|\bsgot\b|\bsgpt\b|\balt\b|\bast\b|liver/i, tag: 'fatty_liver' },
  { pattern: /\btsh\b|\bt3\b|\bt4\b|thyroid/i, tag: 'thyroid' },
  { pattern: /creatinine|\begfr\b|\burea\b|\bbun\b|kidney/i, tag: 'kidney_disease' },
  { pattern: /uric acid/i, tag: 'uric_acid_gout' },
  { pattern: /vitamin d|vitamin b12|hemoglobin|\bhb\b/i, tag: 'chronic_fatigue' },
];

// Same idea, scanning the free-text risks Groq already extracted from THIS
// report (e.g. "Risk of hypertension") — still a rule-based match against
// already-extracted text, not a second model judgment call.
const RISK_TEXT_TO_TAG: { pattern: RegExp; tag: string }[] = [
  { pattern: /diabet|blood sugar|glycemic/i, tag: 'diabetes' },
  { pattern: /hypertension|blood pressure|\bbp\b/i, tag: 'hypertension' },
  { pattern: /obes|overweight/i, tag: 'obesity' },
  { pattern: /fatty liver|cholesterol|lipid|triglyceride/i, tag: 'fatty_liver' },
  { pattern: /thyroid|hypothyroid|hyperthyroid/i, tag: 'thyroid' },
  { pattern: /\bpcos\b|\bpcod\b/i, tag: 'pcos' },
  { pattern: /neuropath|nerve/i, tag: 'neuropathy' },
  { pattern: /retinopathy|diabetic eye/i, tag: 'retinopathy' },
  { pattern: /heart|cardiac|cardiovascular/i, tag: 'heart_disease' },
  { pattern: /kidney|renal/i, tag: 'kidney_disease' },
  { pattern: /joint|arthritis/i, tag: 'joint_pain' },
  { pattern: /fatigue/i, tag: 'chronic_fatigue' },
  { pattern: /sleep apnea|sleep issue/i, tag: 'sleep_apnea' },
  { pattern: /uric acid|gout/i, tag: 'uric_acid_gout' },
  { pattern: /digestive|\bibs\b|\bgut\b/i, tag: 'digestive_issues' },
];

/** Deterministically derives which reversal condition tags THIS report
 *  supports — only from its own abnormal biomarker names and its own
 *  already-extracted risk text, never a fresh AI judgment call. */
function deriveConditionTagsFromReport(biomarkers: any[], identifiedRisks: any[]): Set<string> {
  const tags = new Set<string>();
  for (const b of biomarkers || []) {
    if (!b || typeof b.name !== 'string') continue;
    if (b.status !== 'high' && b.status !== 'low' && b.status !== 'critical') continue;
    for (const rule of BIOMARKER_NAME_TO_TAG) {
      if (rule.pattern.test(b.name)) tags.add(rule.tag);
    }
  }
  for (const risk of identifiedRisks || []) {
    if (typeof risk !== 'string') continue;
    for (const rule of RISK_TEXT_TO_TAG) {
      if (rule.pattern.test(risk)) tags.add(rule.tag);
    }
  }
  return tags;
}

// health_profiles has many NOT NULL columns that only onboarding fills. To
// create a row for someone who hasn't onboarded (a family member, or a plan
// view before onboarding finishes), those columns get the same neutral
// values onboarding itself writes (see upsertProfile in src/utils/supabase.ts)
// — they are never displayed anywhere; real answers live in extra_data.
// Without this, the insert failed silently and the family member's
// conditions / plan start date were simply never saved.
const HEALTH_PROFILE_REQUIRED_DEFAULTS = {
  age: 0, gender: 'other', height: 0, weight: 0, activity_level: 'lightly_active',
  daily_routine_type: 'standard', sitting_hours_per_day: 8, exercise_frequency_per_week: 3,
  diet_preference: 'Not specified', meals_per_day: 3, daily_water_intake_liters: 2.5,
  average_sleep_hours: 7, sleep_quality: 'average', bedtime: '23:00', wake_time: '07:00',
  stress_level: 'moderate', energy_level: 'moderate', primary_goals: [] as string[],
  smoking_status: 'never', alcohol_consumption: 'none',
};

async function saveHealthProfileFields(supabase: SupabaseClient, userId: string, fields: Record<string, any>): Promise<void> {
  const { data: existing } = await supabase.from('health_profiles').select('user_id').eq('user_id', userId).maybeSingle();
  const { error } = existing
    ? await supabase.from('health_profiles').update({ ...fields, updated_at: new Date().toISOString() }).eq('user_id', userId)
    : await supabase.from('health_profiles').insert({ ...HEALTH_PROFILE_REQUIRED_DEFAULTS, ...fields, user_id: userId });
  if (error) console.error(`Could not save health profile for ${userId}:`, error.message);
}

// ============================================================================
// PERSONAL ROUTINE → PLAN TIMES. The built-in reversal plan is written around
// one default day (wake 5:00 AM, breakfast 8:35, lunch 1:05 PM, dinner 7:35
// PM, sleep 10:00 PM). Each user's real routine — from the Detailed Health
// Assessment first (newest, most deliberate), then onboarding — re-times
// every step: the day is mapped piece by piece between those five anchors,
// so "after waking" steps follow the user's wake time, pre-lunch steps sit
// before THEIR lunch, and so on, with the original order always preserved.
// ============================================================================
type RoutineAnchor = 'wake' | 'breakfast' | 'lunch' | 'dinner' | 'sleep';
const ROUTINE_ANCHORS: RoutineAnchor[] = ['wake', 'breakfast', 'lunch', 'dinner', 'sleep'];
const DEFAULT_ROUTINE_MINUTES: Record<RoutineAnchor, number> = { wake: 300, breakfast: 515, lunch: 785, dinner: 1175, sleep: 1320 };

/** Reads a free-text time the user typed ("6:30 AM", "6.30am", "18:30",
 *  "7", "subah 6", "raat 11 baje") into minutes after midnight. Without an
 *  AM/PM hint, the anchor decides (dinner "8" is 8 PM, sleep "1" is 1 AM —
 *  returned as 25:00 so it still sorts after the evening). */
function parseRoutineTime(raw: unknown, anchor: RoutineAnchor): number | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const text = raw.trim().toLowerCase();
  const m = /(\d{1,2})(?:\s*[:.]\s*(\d{2}))?/.exec(text);
  if (!m) return null;
  let h = parseInt(m[1], 10);
  const min = m[2] ? parseInt(m[2], 10) : 0;
  if (h > 23 || min > 59) return null;
  const pm = /\bp\.?\s?m\b|pm|shaam|sham|raat|night|evening|eve\b/.test(text);
  const am = /\ba\.?\s?m\b|am\b|subah|morning|savere|sawere/.test(text);
  if (pm && h < 12) h += 12;
  else if (am && h === 12) h = 0;
  else if (!pm && !am && h <= 12) {
    if (anchor === 'lunch' && h >= 1 && h <= 5) h += 12;
    if (anchor === 'dinner' && h < 12) h += 12;
    if (anchor === 'sleep' && h >= 6 && h < 12) h += 12;
    if (anchor === 'sleep' && h === 12) h = 0;
  }
  let total = h * 60 + min;
  if (anchor === 'sleep' && total < 6 * 60) total += 24 * 60; // after midnight
  return total;
}

type RoutineSource = 'assessment' | 'onboarding';
type UserRoutine = { minutes: Record<RoutineAnchor, number>; given: Partial<Record<RoutineAnchor, RoutineSource>> };

/** The user's routine anchors, assessment first, then onboarding; any
 *  anchor they never gave follows the nearest one they did (so a later wake
 *  time moves the whole morning). Out-of-order answers are ignored. */
function buildUserRoutine(extra: any): UserRoutine | null {
  const a = extra?.assessmentData || {};
  const dd = extra?.healthDeepDive || {};
  const sources: Record<RoutineAnchor, [unknown, RoutineSource][]> = {
    wake: [[a.dailyRoutine?.wakeUpTime, 'assessment'], [a.sleep?.wakeUpTime, 'assessment'], [dd.wakeUpTime, 'onboarding'], [dd.wakeTime, 'onboarding']],
    breakfast: [[a.dailyRoutine?.breakfastTime, 'assessment'], [dd.breakfastTime, 'onboarding']],
    lunch: [[a.dailyRoutine?.lunchTime, 'assessment'], [dd.lunchTime, 'onboarding']],
    dinner: [[a.dailyRoutine?.dinnerTime, 'assessment'], [dd.dinnerTime, 'onboarding']],
    sleep: [[a.dailyRoutine?.sleepTime, 'assessment'], [a.sleep?.sleepTime, 'assessment'], [dd.sleepTime, 'onboarding']],
  };
  const found: Partial<Record<RoutineAnchor, number>> = {};
  const given: Partial<Record<RoutineAnchor, RoutineSource>> = {};
  for (const anchor of ROUTINE_ANCHORS) {
    for (const [value, source] of sources[anchor]) {
      const minutes = parseRoutineTime(value, anchor);
      if (minutes != null) { found[anchor] = minutes; given[anchor] = source; break; }
    }
  }
  // Keep only answers that are in a sensible order (wake < breakfast < … < sleep).
  let last = -1;
  for (const anchor of ROUTINE_ANCHORS) {
    const v = found[anchor];
    if (v == null) continue;
    if (v <= last) { delete found[anchor]; delete given[anchor]; continue; }
    last = v;
  }
  const known = ROUTINE_ANCHORS.filter((x) => found[x] != null);
  if (known.length === 0) return null;
  const minutes = {} as Record<RoutineAnchor, number>;
  ROUTINE_ANCHORS.forEach((anchor, i) => {
    if (found[anchor] != null) { minutes[anchor] = found[anchor]!; return; }
    // Follow the nearest anchor they did give (earlier one preferred).
    let ref: RoutineAnchor | undefined;
    for (let d = 1; d < ROUTINE_ANCHORS.length && !ref; d++) {
      const before = ROUTINE_ANCHORS[i - d];
      const after = ROUTINE_ANCHORS[i + d];
      if (before && found[before] != null) ref = before;
      else if (after && found[after] != null) ref = after;
    }
    minutes[anchor] = DEFAULT_ROUTINE_MINUTES[anchor] + (found[ref!]! - DEFAULT_ROUTINE_MINUTES[ref!]);
  });
  // Filling can still cross a given anchor — fall back to defaults if so.
  for (let i = 1; i < ROUTINE_ANCHORS.length; i++) {
    if (minutes[ROUTINE_ANCHORS[i]] <= minutes[ROUTINE_ANCHORS[i - 1]] + 30) return null;
  }
  return { minutes, given };
}

/** Maps a default-day minute onto the user's day (piecewise-linear between anchors). */
function warpPlanMinute(t: number, r: UserRoutine, roundTo = 5): number {
  const D = ROUTINE_ANCHORS.map((x) => DEFAULT_ROUTINE_MINUTES[x]);
  const U = ROUTINE_ANCHORS.map((x) => r.minutes[x]);
  let out: number;
  if (t <= D[0]) out = U[0] + (t - D[0]);
  else if (t >= D[D.length - 1]) out = U[U.length - 1] + (t - D[D.length - 1]);
  else {
    let i = 0;
    while (t > D[i + 1]) i++;
    out = U[i] + ((t - D[i]) * (U[i + 1] - U[i])) / (D[i + 1] - D[i]);
  }
  return Math.round(out / roundTo) * roundTo;
}

/** Re-times one plan label: "5:30 AM", or a range like "2:15 – 2:45 PM". */
function retimePlanLabel(label: string | null, r: UserRoutine | null): string | null {
  if (!label || !r) return label;
  const parts = label.split(/\s*[–-]\s*/);
  if (parts.length === 1) {
    const t = parseClockTimeToMinutes(label);
    return t > 24 * 60 ? label : minutesToClockLabel(((warpPlanMinute(t, r) % 1440) + 1440) % 1440);
  }
  if (parts.length !== 2) return label;
  const suffix = /\b(AM|PM)$/i.exec(parts[1].trim())?.[1] || '';
  const first = /\b(AM|PM)$/i.test(parts[0].trim()) ? parts[0].trim() : `${parts[0].trim()} ${suffix}`;
  const a = parseClockTimeToMinutes(first);
  const b = parseClockTimeToMinutes(parts[1].trim());
  if (a > 24 * 60 || b > 24 * 60) return label;
  const fmt = (m: number) => minutesToClockLabel(((m % 1440) + 1440) % 1440);
  return `${fmt(warpPlanMinute(a, r))} – ${fmt(warpPlanMinute(b, r))}`;
}

/** Re-times every clock time written INSIDE a step's text ("5:00 AM — Wake
 *  up gently", "drink by 7:30 PM") the same way as its heading, so the
 *  heading and the instructions under it always agree. */
function retimeTimesInText(text: string | null, r: UserRoutine | null): string | null {
  if (!text || !r) return text;
  return text.replace(/\b(\d{1,2}):(\d{2})\s?(AM|PM)\b/gi, (match, h, m, ap) => {
    const t = parseClockTimeToMinutes(`${parseInt(h, 10)}:${m} ${String(ap).toUpperCase()}`);
    if (t > 24 * 60) return match;
    return minutesToClockLabel(((warpPlanMinute(t, r, 1) % 1440) + 1440) % 1440);
  });
}

/** Condition tags from the Detailed Health Assessment's diagnosed
 *  conditions (free text) — they widen the plan just like profile ones. */
function assessmentConditionTags(extra: any): Set<string> {
  const tags = new Set<string>();
  const a = extra?.assessmentData || {};
  const texts: string[] = [
    ...((a.diagnosedConditions || []).map((c: any) => c?.conditionName).filter(Boolean)),
    ...((a.gutHealth?.diagnosedConditions || []) as string[]),
  ];
  for (const text of texts) {
    if (typeof text !== 'string') continue;
    for (const rule of RISK_TEXT_TO_TAG) if (rule.pattern.test(text)) tags.add(rule.tag);
  }
  return tags;
}

// 1. Medical & Health Report AI Analysis — persists to `lab_reports`
// Max lab reports a user can have on file — every upload (including a
// "Re-upload" from an existing report's card) inserts a brand new row, so
// this cap applies uniformly everywhere a report gets analyzed. The user
// deletes an existing report (already-built feature) to free up a slot.
const MAX_REPORTS_PER_USER = 2;

app.post('/api/analyze-report', requireUser(async (req, res, user) => {
  try {
    const { imageBase64, mimeType = 'image/jpeg', reportText, reportType } = req.body;
    if (await blockIfAiLimitReached(res, getSupabaseAdmin(), user.id, 'report')) return;
    if (!isAIConfigured()) {
      return res.status(503).json({ analysisFailed: true, rejectionReason: 'The scanner is not configured right now. Please try again later.' });
    }

    const supabaseForLimitCheck = getSupabaseAdmin();
    if (supabaseForLimitCheck) {
      const { count } = await supabaseForLimitCheck.from('lab_reports').select('id', { count: 'exact', head: true }).eq('user_id', user.id);
      if ((count || 0) >= MAX_REPORTS_PER_USER) {
        return res.json({
          isValidReport: false,
          reportLimitReached: true,
          rejectionReason: `You already have ${MAX_REPORTS_PER_USER} reports on file — the maximum allowed. Please delete an old one before uploading a new one.`,
        });
      }
    }

    const systemInstruction = `You are UrCare's world-class Clinical Nutritionist and Metabolic Health AI.
CRITICAL FIRST STEP: Decide whether the provided image/text is actually a genuine medical/health lab report or prescription (e.g. Blood test, Lipid profile, CBC, Thyroid panel, Liver panel, HbA1c/Diabetes, Vitamin test, doctor's prescription, or clearly-stated lab values as text).
- If it is NOT a medical/health report (e.g. a random photo, an unrelated document, a screenshot, a selfie, blank/unreadable image, or text with no actual lab values/clinical content), you MUST set isValidReport to false, explain in rejectionReason what was actually provided, and leave biomarkers/risks/recommendations empty. Do NOT invent biomarkers for a non-report input.
- Only if it IS a genuine medical/health report, set isValidReport to true, then extract EVERY SINGLE individual test row shown in the report as its OWN separate biomarker entry — do NOT group, merge, summarize, or combine multiple test rows into one entry (e.g. Fasting Blood Sugar, Post-Prandial Blood Sugar and HbA1c are THREE separate biomarkers, never one combined entry). Never invent a generic/summary entry — every entry must be one real, specific, named test that is actually printed in the report, with its own actual value.
Only report biomarkers you can actually read from the provided report/text — never invent numbers that aren't present.
OUTPUT LENGTH IS STRICTLY LIMITED — you must fit ALL test rows within a small token budget, so keep every other field extremely brief:
- summary: max 1 short sentence.
- identifiedRisks / dietaryRecommendations: at most 2 short items each, only for genuinely abnormal findings — empty arrays are correct and expected for a mostly-normal report.
- macroAdjustments: only fill fields truly warranted by an abnormal finding; leave the rest null.
Prioritize including EVERY test row over writing any explanatory text — completeness of the biomarker list matters more than prose anywhere else.
MANDATORY OUTPUT SHAPE — your JSON MUST always contain ALL EIGHT top-level keys, every single time, with no exceptions: isValidReport, rejectionReason, reportName, summary, biomarkers, identifiedRisks, dietaryRecommendations, macroAdjustments. Never stop generating after only "biomarkers" — a response missing any of these keys is invalid and will be rejected outright. If a key doesn't apply, its value is null (for a string/object) or an empty array [] (for a list) — but the key itself must still be written. Write the short/empty top-level keys (isValidReport, rejectionReason, reportName, summary) FIRST, then biomarkers, then the remaining keys — never let a long biomarkers list be the last thing you write. Call the record_report_analysis tool exactly once with the complete result.`;

    const { data: parsed } = await callAIForJson({
      tier: 'heavy',
      system: systemInstruction,
      text: `Please analyze this health/medical report${reportText ? `: "${reportText}"` : ''} and output structured clinical nutrition recommendations.`,
      imageBase64: imageBase64 ? (imageBase64.startsWith('data:') ? imageBase64 : `data:${mimeType || 'image/jpeg'};base64,${imageBase64}`) : undefined,
      toolName: 'record_report_analysis',
      // A dense multi-panel report (CBC + biochemistry + thyroid etc.) can
      // have 20+ rows — tested directly: this account's free-tier vision
      // model has a hard 1000 completion-token/minute ceiling (see
      // callGroqForJson), so there's no budget left for a per-biomarker
      // explanation (`impactOnDiet` was dropped from this schema entirely —
      // general diet notes now live in the top-level dietaryRecommendations
      // instead) — every token has to go toward listing every real row.
      maxTokens: 1000,
      inputSchema: {
        type: 'object',
        properties: {
          isValidReport: { type: 'boolean', description: 'true only if the image/text is genuinely a medical/health lab report, biomarker panel, or prescription.' },
          rejectionReason: { type: ['string', 'null'], description: 'Required when isValidReport is false — a short, specific description of what was actually provided instead of a report.' },
          reportName: { type: ['string', 'null'] },
          summary: { type: ['string', 'null'] },
          biomarkers: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                name: { type: 'string' },
                value: { type: 'string' },
                status: { type: 'string', enum: ['normal', 'low', 'high', 'critical'] },
                referenceRange: { type: 'string' },
              },
              required: ['name', 'value', 'status', 'referenceRange'],
              additionalProperties: false,
            },
          },
          identifiedRisks: { type: 'array', items: { type: 'string' } },
          dietaryRecommendations: { type: 'array', items: { type: 'string' } },
          macroAdjustments: {
            type: ['object', 'null'],
            properties: {
              proteinMultiplier: { type: ['number', 'null'] },
              carbAdjustment: { type: ['string', 'null'] },
              fatAdjustment: { type: ['string', 'null'] },
              keyNutrientsToBoost: { type: 'array', items: { type: 'string' } },
              foodsToAvoid: { type: 'array', items: { type: 'string' } },
            },
            required: ['proteinMultiplier', 'carbAdjustment', 'fatAdjustment', 'keyNutrientsToBoost', 'foodsToAvoid'],
            additionalProperties: false,
          },
        },
        required: ['isValidReport', 'rejectionReason', 'reportName', 'summary', 'biomarkers', 'identifiedRisks', 'dietaryRecommendations', 'macroAdjustments'],
        additionalProperties: false,
      },
    });

    if (parsed.isValidReport === false) {
      return res.json({
        isValidReport: false,
        rejectionReason: parsed.rejectionReason || 'This does not look like a medical/health lab report. Please upload an actual lab report, blood test, or prescription.',
      });
    }

    const reportId = 'rep_' + Date.now();
    const supabase = getSupabaseAdmin();
    let addedConditions: string[] = [];
    let recommendedConditionsForResponse: string[] = [];
    let preExistingConditionsForResponse: string[] = [];
    if (supabase) {
      const { data: profileRow } = await supabase.from('profiles').select('full_name').eq('user_id', user.id).maybeSingle();

      // Daily Plan integration — a real abnormal finding on this report can
      // WIDEN (never shrink) which of the static reversal_plan_sections this
      // user's Daily Plan pulls from, exactly as if they'd ticked that
      // condition themselves in Edit Health Profile. Deterministic and
      // additive only — a report never removes a condition already on file.
      // Computed BEFORE the insert so the report's own row can permanently
      // record what it recommended/added/found-already-present — a real,
      // honest point-wise history shown on the report itself (ReportPhotoViewer),
      // not just a one-time toast that's gone once the upload screen closes.
      const { data: hpRow } = await supabase.from('health_profiles').select('existing_concerns').eq('user_id', user.id).maybeSingle();
      const preExistingConditions: string[] = (hpRow?.existing_concerns || []).filter((c: string) => c !== 'None');
      const existingTags = conditionLabelsToTags(preExistingConditions);
      const derivedTags = deriveConditionTagsFromReport(parsed.biomarkers || [], parsed.identifiedRisks || []);
      const recommendedConditions = Array.from(derivedTags).map((tag) => TAG_TO_CONDITION_LABEL[tag]).filter(Boolean);
      const newLabels = Array.from(derivedTags)
        .filter((tag) => !existingTags.has(tag))
        .map((tag) => TAG_TO_CONDITION_LABEL[tag])
        .filter(Boolean);
      recommendedConditionsForResponse = recommendedConditions;
      preExistingConditionsForResponse = preExistingConditions;

      await supabase.from('lab_reports').insert({
        id: reportId,
        user_id: user.id,
        user_name: profileRow?.full_name || user.email,
        report_name: parsed.reportName || reportType || 'Diagnostic Lab Report',
        uploaded_at: new Date().toISOString(),
        image_url: imageBase64 && fileMediaType(imageBase64).startsWith('image/') ? imageBase64 : null,
        report_text: reportText || null,
        summary: parsed.summary || '',
        biomarkers: parsed.biomarkers || [],
        identified_risks: parsed.identifiedRisks || [],
        dietary_recommendations: parsed.dietaryRecommendations || [],
        macro_adjustments: parsed.macroAdjustments || {},
        admin_reviewed: false,
        recommended_conditions: recommendedConditions,
        pre_existing_conditions: preExistingConditions,
        added_conditions: newLabels,
      });
      await createNotification(supabase, user.id, 'report', 'Report uploaded', parsed.reportName || 'Your report was analyzed and saved.', { reportId });
      await createActivityLog(supabase, user.id, 'uploaded', 'report', `Uploaded report: ${parsed.reportName || 'Diagnostic Lab Report'}`, undefined, { reportId });

      if (newLabels.length > 0) {
        const merged = Array.from(new Set([...preExistingConditions, ...newLabels]));
        await supabase.from('health_profiles').update({ existing_concerns: merged, updated_at: new Date().toISOString() }).eq('user_id', user.id);
        addedConditions = newLabels;
        await createNotification(supabase, user.id, 'plan', 'Your Daily Plan was updated', `Based on this report, we added ${newLabels.join(', ')} to your reversal focus.`, { reportId, addedConditions: newLabels });
        await createActivityLog(supabase, user.id, 'updated', 'plan', 'Daily Plan updated from report', `Added: ${newLabels.join(', ')}`, { reportId, addedConditions: newLabels });
      }
    }

    await recordAiUse(getSupabaseAdmin(), user.id, 'report');
    return res.json({
      ...parsed,
      id: reportId,
      uploadedAt: new Date().toISOString(),
      addedConditions,
      recommendedConditions: recommendedConditionsForResponse,
      preExistingConditions: preExistingConditionsForResponse,
    });
  } catch (error: any) {
    if (error instanceof PdfNotSupportedError) {
      return res.json({ isValidReport: false, rejectionReason: 'PDF reports aren\'t supported right now — please upload a clear photo of your report instead.' });
    }
    console.error('Error analyzing report:', error);
    return res.status(200).json({
      isValidReport: null,
      analysisFailed: true,
      rejectionReason: 'Could not analyze this report right now. Please check your connection and try again.',
      debugReason: extractDebugReason(error),
    });
  }
}));

// The same plate is a different choice at breakfast, lunch, dinner or as a
// snack, so the verdict, rating and add / remove / swap advice are always
// written for one meal slot.
type MealSlot = 'breakfast' | 'lunch' | 'dinner' | 'snack';
const MEAL_SLOT_GUIDE: Record<MealSlot, string> = {
  breakfast: 'BREAKFAST: the first meal of the day. Favour protein and fibre, and slow carbs over sugary or refined ones, so sugar stays steady through the morning. Suggest only foods Indians commonly eat at breakfast.',
  lunch: 'LUNCH: a main meal on an active part of the day. A balanced plate (about half vegetables/salad, a quarter protein, a quarter whole grains) is fine. Suggest only foods commonly eaten at lunch.',
  dinner: 'DINNER: the last meal, before sleep. It should be lighter than lunch, lower in carbs and fried food, and eaten 2-3 hours before bed. Be stricter about rice, sweets and heavy or late meals. Suggest only light foods suited to dinner.',
  snack: 'SNACK: a small bite between meals, roughly 100-200 kcal. A full meal is too much as a snack: say so and suggest a small portion. Suggest only real snack foods (nuts, roasted chana, fruit, curd, sprouts and similar), not full meals.',
};
const toMealSlot = (v: unknown): MealSlot => (typeof v === 'string' && Object.hasOwn(MEAL_SLOT_GUIDE, v) ? (v as MealSlot) : 'lunch');

const MEAL_ADVICE_RULES = `Judge the meal for THIS user AND for the meal slot given:
- suitability "good", "moderate" or "avoid" for eating it in this slot, with a brief reason that names the slot (consider their goal, dietary preference and any medical conditions).
- a 1-10 score for this slot, what is good in it, what is bad in it, its likely effect on blood sugar (low/medium/high), and a portion tip for this slot.
- addItems: 0-3 foods to eat together with it in this slot. removeItems: 0-3 items on this plate to leave out or cut down in this slot (only items really in the meal). swaps: 0-4 swaps of one specific item for a better, commonly available Indian option for this slot. Leave a list empty when nothing is needed.
- foods to eat more of and foods to avoid.
Keep every point short, specific to the foods in the meal, and practical. Respect the dietary preference in every suggestion. Never suggest changing any medicine or insulin dose.`;

const ITEM_WHY_LIST = (description: string) => ({
  type: 'array',
  description,
  items: {
    type: 'object',
    properties: { item: { type: 'string' }, why: { type: 'string' } },
    required: ['item', 'why'],
    additionalProperties: false,
  },
});
const MEAL_ADVICE_PROPERTIES = {
  suitability: { type: ['string', 'null'], enum: ['good', 'moderate', 'avoid', null] },
  suitabilityReason: { type: ['string', 'null'] },
  score: { type: ['number', 'null'], description: '1-10: how good this meal is for THIS user in THIS meal slot.' },
  goodPoints: { type: 'array', items: { type: 'string' }, description: "What's good in this meal for the user (2-4 short points)." },
  badPoints: { type: 'array', items: { type: 'string' }, description: "What's bad or risky in this meal for the user (0-4 short points)." },
  bloodSugarImpact: { type: ['string', 'null'], enum: ['low', 'medium', 'high', null] },
  portionTip: { type: ['string', 'null'] },
  addItems: ITEM_WHY_LIST('0-3 foods to add alongside this meal in this slot.'),
  removeItems: ITEM_WHY_LIST('0-3 items of this meal to leave out or cut down in this slot.'),
  swaps: {
    type: 'array',
    description: '0-4 healthier swaps for specific items in this meal, suited to this slot.',
    items: {
      type: 'object',
      properties: { from: { type: 'string' }, to: { type: 'string' }, why: { type: 'string' } },
      required: ['from', 'to', 'why'],
      additionalProperties: false,
    },
  },
  eatMore: { type: 'array', items: { type: 'string' }, description: 'Foods to eat more of with meals like this.' },
  avoidFoods: { type: 'array', items: { type: 'string' }, description: 'Foods this user should avoid.' },
};
const MEAL_ADVICE_KEYS = Object.keys(MEAL_ADVICE_PROPERTIES);

function foodProfileContext(profile: any): string {
  if (!profile) return '';
  return [
    profile.goal ? `Goal: ${profile.goal}` : '',
    profile.gender ? `Gender: ${profile.gender}` : '',
    profile.age ? `Age: ${profile.age}` : '',
    profile.dietaryPreference ? `Dietary preference: ${profile.dietaryPreference}` : '',
    Array.isArray(profile.medicalConditions) && profile.medicalConditions.length
      ? `Medical conditions: ${profile.medicalConditions.join(', ')}`
      : '',
    profile.calculatedPlan?.targetCalories ? `Daily calorie target: ${profile.calculatedPlan.targetCalories} kcal` : '',
  ].filter(Boolean).join('. ');
}

// 2. AI Food Scanner & Meal Analyzer — persists to `food_scans`
app.post('/api/analyze-food', requireUser(async (req, res, user) => {
  try {
    const { imageBase64, description, mealCategory = 'lunch', profile, language } = req.body;
    const replyInHindi = language === 'hi';
    const slot = toMealSlot(mealCategory);
    const profileContext = foodProfileContext(profile);

    if (!isAIConfigured()) {
      return res.status(503).json({ analysisFailed: true, rejectionReason: 'The scanner is not configured right now. Please try again later.' });
    }

    const systemInstruction = `You are UrCare's food identification and nutrition vision intelligence.
CRITICAL FIRST STEP: Decide whether the image (or, if no image, the text description) actually shows/describes real, edible food or a drink meant for human consumption.
- If it is NOT food or a drink (e.g. a person, an object, an animal, a document, a screenshot, blank/unclear image, or any other non-food item), you MUST set isFood to false, explain in rejectionReason what you actually see, and leave the nutrition fields at 0 / empty. Do NOT invent or guess nutrition numbers for a non-food item.
- Only if it IS genuinely food/drink, set isFood to true, then identify the food items, estimate a realistic portion size, and calculate calories, protein (g), carbs (g), fats (g), fiber (g) as accurately as you can from what is visible/described — never fabricate implausible values.
When isFood is true: ${MEAL_ADVICE_RULES}
Meal slot — ${MEAL_SLOT_GUIDE[slot]}
- Write all text fields in ${replyInHindi ? 'simple Hindi (Devanagari)' : 'simple English'}.
Call the record_food_analysis tool exactly once with the complete result.`;

    const { data: parsed, model: answeredBy } = await callAIForJson({
      tier: 'light',
      system: systemInstruction,
      text: `Analyze this food image/description: "${description || 'Meal on plate'}". Meal slot: ${slot}.${
        profileContext ? ` User health profile context: ${profileContext}.` : ''
      }`,
      imageBase64: imageBase64 || undefined,
      toolName: 'record_food_analysis',
      inputSchema: {
        type: 'object',
        properties: {
          isFood: { type: 'boolean', description: 'true only if the image/description clearly shows or describes actual edible food or a drink.' },
          rejectionReason: { type: ['string', 'null'], description: 'Required when isFood is false — a short, specific description of what was actually scanned instead of food.' },
          name: { type: ['string', 'null'] },
          calories: { type: ['number', 'null'] },
          protein: { type: ['number', 'null'] },
          carbs: { type: ['number', 'null'] },
          fats: { type: ['number', 'null'] },
          fiber: { type: ['number', 'null'] },
          servingSize: { type: ['string', 'null'] },
          confidence: { type: ['number', 'null'] },
          healthNote: { type: ['string', 'null'] },
          ...MEAL_ADVICE_PROPERTIES,
        },
        required: ['isFood', 'rejectionReason', 'name', 'calories', 'protein', 'carbs', 'fats', 'fiber', 'servingSize', 'confidence', 'healthNote', ...MEAL_ADVICE_KEYS],
        additionalProperties: false,
      },
    });

    if (parsed.isFood) {
      const supabase = getSupabaseAdmin();
      if (supabase) {
        await supabase.from('food_scans').insert({
          user_id: user.id,
          image_url: imageBase64 || null,
          food_name: parsed.name || description || 'Scanned meal',
          calories: parsed.calories || 0,
          protein: parsed.protein || 0,
          carbs: parsed.carbs || 0,
          fat: parsed.fats || 0,
          fiber: parsed.fiber || 0,
          verdict: parsed.suitability || null,
          explanation: parsed.suitabilityReason || parsed.healthNote || null,
          confidence: parsed.confidence || null,
          model_version: answeredBy,
        });
      }
    }

    return res.json(parsed);
  } catch (error: any) {
    console.error('Error analyzing food:', error);
    return res.status(200).json({
      isFood: null,
      analysisFailed: true,
      rejectionReason: 'Could not reach the scanner right now. Please check your connection and try scanning again.',
      debugReason: extractDebugReason(error),
    });
  }
}));

// 2a. The meal was already scanned and the user picks another meal slot: new
//     verdict and add / remove / swap advice for that slot. Text only — the
//     photo isn't sent again, the nutrition numbers stay as scanned, and no
//     second food_scans row is written.
app.post('/api/analyze-food/slot', requireUser(async (req, res) => {
  try {
    const { meal, mealCategory, profile, language } = req.body || {};
    const name = typeof meal?.name === 'string' ? meal.name.trim().slice(0, 300) : '';
    if (!name) return res.status(400).json({ error: 'A scanned meal is required.' });
    if (!isAIConfigured()) return res.status(503).json({ error: 'The scanner is not configured right now. Please try again later.' });
    const slot = toMealSlot(mealCategory);
    const num = (v: unknown) => Math.max(0, Math.round(Number(v) || 0));
    const details = typeof meal.description === 'string' ? meal.description.trim().slice(0, 500) : '';
    const serving = typeof meal.servingSize === 'string' ? meal.servingSize.trim().slice(0, 100) : '';
    const profileContext = foodProfileContext(profile);
    const { data } = await callAIForJson({
      tier: 'light',
      system: `You are UrCare's food and nutrition advisor. A meal has already been identified. ${MEAL_ADVICE_RULES}
Meal slot — ${MEAL_SLOT_GUIDE[slot]}
Write all text fields in ${language === 'hi' ? 'simple Hindi (Devanagari)' : 'simple English'}.
Call the record_meal_advice tool exactly once.`,
      text: `Meal: "${name}"${serving ? ` (${serving})` : ''}. ${num(meal.calories)} kcal, protein ${num(meal.protein)}g, carbs ${num(meal.carbs)}g, fats ${num(meal.fats)}g, fiber ${num(meal.fiber)}g.${details ? ` User's description: "${details}".` : ''} Meal slot: ${slot}.${profileContext ? ` User health profile context: ${profileContext}.` : ''}`,
      toolName: 'record_meal_advice',
      inputSchema: { type: 'object', properties: MEAL_ADVICE_PROPERTIES, required: MEAL_ADVICE_KEYS, additionalProperties: false },
    });
    res.json(Object.fromEntries(MEAL_ADVICE_KEYS.map((k) => [k, data?.[k] ?? null])));
  } catch (error: any) {
    console.error('meal slot advice failed:', error);
    res.status(502).json({ error: 'Could not check this meal right now. Please try again.' });
  }
}));

// 2b. AI alternative for ONE plan step (a meal or an exercise) — same calories /
//     effort and the same purpose, suited to this user's conditions and diet.
//     Only that one item changes; nothing is saved to the plan.
app.post('/api/plan/alternative', requireUser(async (req, res, user) => {
  try {
    const { title, body, kind, exclude = [], language, profile, settings } = req.body || {};
    if (await blockIfAiLimitReached(res, getSupabaseAdmin(), user.id, 'alternative')) return;
    if (!title || (kind !== 'meal' && kind !== 'exercise')) return res.status(400).json({ error: 'A meal or exercise step is required.' });
    if (!isAIConfigured()) return res.status(503).json({ error: 'AI is not available right now.' });
    const ctx = profile ? [
      profile.age ? `Age ${profile.age}` : '',
      profile.gender ? `Gender ${profile.gender}` : '',
      profile.dietaryPreference ? `Diet: ${profile.dietaryPreference}` : '',
      Array.isArray(profile.medicalConditions) && profile.medicalConditions.length ? `Conditions: ${profile.medicalConditions.join(', ')}` : '',
      profile.goal ? `Goal: ${profile.goal}` : '',
      profile.calculatedPlan?.targetCalories ? `Daily calories: ${profile.calculatedPlan.targetCalories}` : '',
    ].filter(Boolean).join('. ') : '';
    // The member's plan settings (Plan → settings).
    const prefs = settings ? [
      settings.intensity ? `Preferred workout intensity: ${String(settings.intensity).slice(0, 20)}` : '',
      settings.diet && settings.diet !== 'any' ? `Diet preference: ${String(settings.diet).slice(0, 30)}` : '',
      Array.isArray(settings.exercises) && settings.exercises.length ? `Likes: ${settings.exercises.slice(0, 8).map((x: any) => String(x).slice(0, 20)).join(', ')}` : '',
      settings.season && settings.season !== 'auto' ? `Season: ${String(settings.season).slice(0, 12)} (use seasonal Indian produce)` : `Current month: ${new Date().toLocaleString('en-IN', { month: 'long' })} (use seasonal Indian produce)`,
      typeof settings.month === 'number' ? `Month: ${['January','February','March','April','May','June','July','August','September','October','November','December'][settings.month] || ''}` : '',
    ].filter(Boolean).join('. ') : '';
    const avoid = (Array.isArray(exclude) ? exclude : []).slice(0, 8).map((x: any) => String(x).slice(0, 120));
    const { data } = await callAIForJson({
      tier: 'light',
      system: `You are UrCare's clinical diet & exercise planner for metabolic health (diabetes, BP, cholesterol, weight). Suggest ONE alternative for the single plan step given — ${kind === 'meal'
        ? 'a different, commonly available Indian meal with similar calories and similar protein/fibre, no higher glycaemic load, matching the diet preference (veg/non-veg/vegan/Jain) and any conditions'
        : 'a different exercise with similar duration and effort, safe for the conditions and age, doable at home without equipment unless the original needed it'}. Keep the same purpose and timing. Never suggest medicines or changing any dose. Do not repeat any of the excluded options. Write in ${language === 'hi' ? 'simple Hindi (Devanagari)' : 'simple English'}. Call the record_alternative tool once.`,
      text: `Plan step: "${title}". Details: ${String(body || '').slice(0, 1200)}${ctx ? `\nUser: ${ctx}.` : ''}${prefs ? `\nPreferences: ${prefs}.` : ''}${avoid.length ? `\nAlready suggested (don't repeat): ${avoid.join(' | ')}` : ''}`,
      toolName: 'record_alternative',
      inputSchema: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Short name of the alternative, e.g. "Rajma & brown rice bowl".' },
          body: { type: 'string', description: 'How to do / make it, 2-5 short lines with quantities or reps.' },
          why: { type: 'string', description: 'One line: why it is an equal or better swap for this user.' },
          calories: { type: ['number', 'null'], description: 'Approx kcal for a meal; kcal burned for an exercise.' },
        },
        required: ['title', 'body', 'why', 'calories'],
        additionalProperties: false,
      },
    });
    await recordAiUse(getSupabaseAdmin(), user.id, 'alternative');
    res.json({ title: data.title, body: data.body, why: data.why, calories: data.calories ?? null });
  } catch (error: any) {
    console.error('plan alternative failed:', error);
    res.status(200).json({ error: 'Could not get an alternative right now. Please try again.' });
  }
}));

// 3. Daily Plan — NOT AI-generated. Deterministically assembled from the
//    static `reversal_plan_sections` table (the UrCare reversal protocol),
//    filtered to this user's own selected conditions and how many days
//    they've been on the program. Same inputs always produce the same
//    output — nothing here is written by a model. (CONDITION_LABEL_TO_TAG /
//    conditionLabelsToTags now live above, next to /api/analyze-report,
//    which also needs them to fold a report's findings into these same tags.)

/** Reduces any timestamp/date string to a UTC calendar-day number. Never
 *  Date.setHours(0,0,0,0) to "zero out" a time-of-day — that mutates in
 *  the server PROCESS's own local timezone, which can silently land on a
 *  different calendar day whenever that isn't UTC. That was the actual bug
 *  behind a brand-new user's real Day 1 sometimes rendering as Day 2. */
function toUtcDayNumber(dateOrIso: string): number {
  const d = new Date(dateOrIso);
  return Math.floor(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) / 86400000);
}

/** How many real calendar days are in the month `dateIso` falls in — 28-31,
 *  never a fixed guess (a day-0-of-next-month trick, computed in UTC to
 *  match toUtcDayNumber above). */
function daysInMonth(dateIso: string): number {
  const d = new Date(dateIso);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
}

/** Program day is 1-through-however-many-days-are-in-the-user's-own-start-
 *  month (28-31, whichever real month they began in — never a flat 14),
 *  counted from the day the plan was first opened. Capped at that month's
 *  own length (the last day's protocol repeats as maintenance guidance
 *  after that). `referenceDateIso` lets the calendar look back at what a
 *  past date's step would have been, instead of always answering for today. */
function computeProgramDay(startedAtIso: string, referenceDateIso?: string): number {
  const startDay = toUtcDayNumber(startedAtIso);
  const referenceDay = toUtcDayNumber(referenceDateIso || new Date().toISOString());
  const diffDays = referenceDay - startDay;
  return Math.min(daysInMonth(startedAtIso), Math.max(1, diffDays + 1));
}

// Upload-your-own daily plan — a photo or PDF of a schedule the user already
// has (from their own doctor/nutritionist, or their own handwritten
// routine). Groq extracts it into the same {timeLabel, title, body} shape
// the built-in reversal plan uses, and it replaces that plan for 35 days.
// Spreads any step the model left without a clock time evenly across a
// waking day (6 AM–10 PM), in the order they were given — so no step from
// the user's own plan is ever silently dropped just for lacking a stated
// time. Shared by both the single-image path below and the merged-PDF-pages
// save endpoint, so a step gets exactly the same fallback treatment either way.
function fillMissingTimeLabels(rawSections: any[]): { id: string; timeLabel: string; title: string; body: string }[] {
  const wakingStartMin = 6 * 60;
  const wakingSpanMin = 16 * 60;
  return rawSections.map((s: any, i: number) => {
    let timeLabel = typeof s.timeLabel === 'string' ? s.timeLabel.trim() : '';
    if (!timeLabel) {
      const totalMin = wakingStartMin + Math.round((wakingSpanMin * i) / Math.max(1, rawSections.length));
      const h24 = Math.floor(totalMin / 60) % 24;
      const min = totalMin % 60;
      const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
      timeLabel = `${h12}:${String(min).padStart(2, '0')} ${h24 < 12 ? 'AM' : 'PM'}`;
    }
    return {
      id: 'custom_' + i,
      timeLabel,
      title: s.title || 'Step',
      body: s.body || '',
    };
  });
}

// Parses a "7:00 AM"-style label into minutes-since-midnight for sorting —
// anything unparsable sorts to the very end (stable sort keeps its
// relative order) rather than breaking the whole ordering.
function parseClockTimeToMinutes(label: string): number {
  const m = /^(\d{1,2}):(\d{2})\s*(AM|PM)$/i.exec((label || '').trim());
  if (!m) return 24 * 60 + 1;
  let h = parseInt(m[1], 10) % 12;
  if (/PM/i.test(m[3])) h += 12;
  return h * 60 + parseInt(m[2], 10);
}

function minutesToClockLabel(totalMin: number): string {
  const h24 = Math.floor(totalMin / 60) % 24;
  const min = totalMin % 60;
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${h12}:${String(min).padStart(2, '0')} ${h24 < 12 ? 'AM' : 'PM'}`;
}

// Guarantees every step in an already time-sorted list has a strictly later
// clock time than the one before it. Without this, several steps sharing an
// identical (or AI-misordered) time — common when a multi-page upload has
// the same header time (e.g. "9:00 AM") repeated across pages — all render
// as the same meaningless zero-width "9:00 – 9:00 AM" range in the timeline
// UI, which builds each step's displayed range from its own time to the
// very next step's time (see computeDurationLabel in RecommendationsView.tsx).
// Nudging any colliding step forward by 5 minutes, in stable input order,
// turns a same-time pile-up into a real short sequence instead.
function staggerDuplicateTimes<T extends { timeLabel: string }>(items: T[]): T[] {
  let lastMinutes = -1;
  return items.map((item) => {
    let mins = parseClockTimeToMinutes(item.timeLabel);
    if (mins <= lastMinutes) mins = lastMinutes + 5;
    lastMinutes = mins;
    return { ...item, timeLabel: minutesToClockLabel(mins % (24 * 60)) };
  });
}

/** Upserts the user's custom daily plan (replacing whatever was there
 *  before) and fires the same notification + activity-log entries either
 *  code path (single-image upload, or a multi-page PDF merged client-side)
 *  produces. */
async function persistCustomDailyPlan(
  supabase: SupabaseClient,
  user: { id: string },
  sections: { id: string; timeLabel: string | null; title: string; body: string }[],
  sourceImageUrl: string | null,
): Promise<{ uploadedAt: string; expiresAt: string; sections: typeof sections }> {
  const uploadedAt = new Date();
  const expiresAt = new Date(uploadedAt.getTime() + 35 * 24 * 60 * 60 * 1000);
  const { error: upsertError } = await supabase.from('custom_daily_plans').upsert({
    user_id: user.id,
    uploaded_at: uploadedAt.toISOString(),
    expires_at: expiresAt.toISOString(),
    source_image_url: sourceImageUrl,
    sections,
  }, { onConflict: 'user_id' });
  if (upsertError) throw upsertError;
  await createNotification(supabase, user.id, 'plan', 'Your custom daily plan is ready', `${sections.length} steps extracted and active for the next 35 days.`, {});
  await createActivityLog(supabase, user.id, 'uploaded', 'plan', 'Uploaded a custom daily plan', `${sections.length} steps extracted, active for 35 days`);
  return { uploadedAt: uploadedAt.toISOString(), expiresAt: expiresAt.toISOString(), sections };
}

app.post('/api/analyze-daily-plan', requireUser(async (req, res, user) => {
  try {
    const { imageBase64, mimeType = 'image/jpeg', persist = true, dependentId } = req.body as { imageBase64?: string; mimeType?: string; persist?: boolean; dependentId?: string };
    if (await blockIfAiLimitReached(res, getSupabaseAdmin(), user.id, 'plan_upload')) return;
    if (!imageBase64) {
      return res.json({ isValidPlan: false, rejectionReason: 'Please upload a photo or PDF of your daily plan.' });
    }
    if (!isAIConfigured()) {
      return res.status(503).json({ analysisFailed: true, rejectionReason: 'The plan scanner is not configured right now. Please try again later.' });
    }

    const isWholePdf = fileMediaType(imageBase64.startsWith('data:') ? imageBase64 : `data:${mimeType};base64,${imageBase64}`) === 'application/pdf';

    // Two real shapes this call is made with:
    // - A single photo of one page (always — Groq has no PDF support, so a
    //   multi-page PDF is rendered to one image per page client-side and
    //   each page gets its own call like this, persist:false, then merged).
    // - The COMPLETE original PDF, however many pages — Claude reads PDFs
    //   natively, so this is the primary path whenever Claude is configured:
    //   one call sees the whole document at once instead of fragmenting it
    //   page by page with zero cross-page context, which is strictly better
    //   for a schedule where "which page a step is on" has no bearing on
    //   whether it's actually the same step repeated, a continuation, or a
    //   real duplicate — and is also the only way to get consistent time
    //   inference across the document instead of each page guessing in
    //   isolation.
    const systemInstruction = isWholePdf
      ? `You are UrCare's clinical scheduling assistant. You are given the COMPLETE PDF (every page) of a person's own daily routine/schedule — it may be typed, handwritten, or a printout from their doctor or nutritionist, and may run many pages once cover pages, disclaimers, diet-guide reference material, and tables of contents are counted. The real timed schedule itself is often only on some of those pages — that's expected and fine.
CRITICAL FIRST STEP: Scan the WHOLE document and decide whether it genuinely contains someone's daily routine/schedule/plan anywhere in it (e.g. wake-up time, meal times, exercise, medication times, sleep time, any timed daily activity list) versus containing nothing of the sort (e.g. it's entirely a lab report, an unrelated document, or unreadable).
- If NO page contains real schedule content, set isValidPlan to false, explain what was actually provided in rejectionReason, and leave sections empty.
- If the document DOES contain a real daily routine (even if only on some pages), set isValidPlan to true and extract EVERY distinct step from EVERY page that has one into "sections", ordered chronologically by time of day — ignore pages that are just cover pages, disclaimers, diet-guide reference lists, or tables of contents with no actual timed steps on them. For each step: timeLabel is REQUIRED and must always be a clock time like "7:00 AM" — use the exact time if one is stated, otherwise infer the single most reasonable clock time from context (e.g. "morning walk" → "6:30 AM", "after lunch" → "1:30 PM", "before bed" → "10:00 PM") so that every step gets a real time and none are ever left blank. title is a short (3-8 word) name for the step.
body must be LONG and THOROUGH, not a short summary — write a full, well-composed paragraph of AT LEAST 100-200 words (more if the source has more to say) for every single step. Go far beyond a one- or two-line description: explain, in clear, polished, natural ENGLISH ONLY (never Hindi or any other language, even if the source document itself is in Hindi, Hinglish, or another language — translate and write the body purely in good English), everything the source actually says about this step — the exact quantity, dose, duration, sets/reps, distance, ingredients, brand/medicine names and strengths, technique or method, order of sub-steps, and any surrounding instructions, cautions, reasoning, or tips the source gives. Where the source gives real supporting context near this step (why it matters, how to do it correctly, what to avoid, substitutions, warnings), weave that in too so the step reads like a proper, complete instruction a person could actually follow without needing to go back to the original document. Do not pad with generic filler or invented facts — every extra sentence must still be grounded in something the source actually says; if the source genuinely only gives one short fact for a step, write a focused paragraph around that one fact (explaining it clearly and completely) rather than stretching it with made-up content. Never drop a step just because it lacked a stated time. If the same step genuinely repeats verbatim across multiple pages (e.g. a recurring weekly template), include it once (with its full detail), not once per page.
Prioritize including EVERY real step found anywhere in the document, each written out in full, long-form detail — completeness AND depth of detail, both, always. A plan with short, thin bodies is a failure even if every step is present.
Call the record_daily_plan tool exactly once with the complete result.`
      : `You are UrCare's clinical scheduling assistant. You are given a photo of one page of a person's own daily routine/schedule — it may be typed, handwritten, or a printout from their doctor or nutritionist. It could be a full 24-hour schedule or just a partial list of habits/timings, and if this came from a multi-page PDF it may be only ONE page of a larger document — that's expected, just extract whatever real schedule content is on THIS page.
CRITICAL FIRST STEP: Decide whether the input is genuinely someone's daily routine/schedule/plan (e.g. wake-up time, meal times, exercise, medication times, sleep time, any timed daily activity list) versus something unrelated (a random photo, a selfie, a lab report, an unreadable/blank page, or text with no actual schedule content — a cover page, disclaimer, or table of contents from a larger document counts as unrelated too).
- If it is NOT a daily routine/schedule, set isValidPlan to false, explain what was actually provided in rejectionReason, and leave sections empty.
- If it IS a genuine daily routine, set isValidPlan to true and extract EVERY distinct step into "sections", ordered chronologically by time of day. For each step: timeLabel is REQUIRED and must always be a clock time like "7:00 AM" — use the exact time if one is stated, otherwise infer the single most reasonable clock time from context (e.g. "morning walk" → "6:30 AM", "after lunch" → "1:30 PM", "before bed" → "10:00 PM") so that every step gets a real time and none are ever left blank. title is a short (3-8 word) name for the step. body should preserve real, concrete detail from the source instead of just a generic label — but STAY BRIEF: 1 short sentence, roughly 15-25 words — include only the single most important exact quantity/dose/duration the source actually states, not invented ones. Never invent steps or details that aren't in the source — only structure and preserve what's actually there, and never drop a step just because it lacked a stated time.
CRITICAL OUTPUT BUDGET: your entire reply has a hard, small token limit. If this page has many steps, keeping every "body" to one short sentence is what makes room to include ALL of them — a page with 10+ steps must still list all 10+, each with a short body, rather than 4-5 steps each with a long body. Prioritize including EVERY real step on this page over writing an even longer description for any single one of them — completeness first, then detail, always.
Call the record_daily_plan tool exactly once with the complete result.`;

    const { data: parsed } = await callAIForJson({
      tier: 'heavy',
      system: systemInstruction,
      text: isWholePdf
        ? 'Please extract this daily routine/schedule into structured, time-ordered steps, reading the entire document.'
        : 'Please extract this daily routine/schedule into structured, time-ordered steps.',
      imageBase64: imageBase64.startsWith('data:') ? imageBase64 : `data:${mimeType};base64,${imageBase64}`,
      toolName: 'record_daily_plan',
      // Same free-tier ceiling as the report analyzer above (see
      // callGroqForJson) — this gets clamped to 1000 either way since it's
      // always a vision call, but declaring it here keeps the intent honest.
      maxTokens: 1000,
      inputSchema: {
        type: 'object',
        properties: {
          isValidPlan: { type: 'boolean', description: 'true only if the image/PDF is genuinely a daily routine, schedule, or timed habit list.' },
          rejectionReason: { type: ['string', 'null'], description: 'Required when isValidPlan is false — a short, specific description of what was actually provided instead.' },
          sections: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                timeLabel: { type: 'string', description: 'A clock time like "7:00 AM" — always required, even if it must be your best inferred estimate.' },
                title: { type: 'string' },
                body: { type: 'string', description: 'A long, thorough paragraph in English only (never Hindi or any other language) — at least 100-200 words per step when the source supports it, covering every real detail and surrounding instruction for this step.' },
              },
              required: ['timeLabel', 'title', 'body'],
              additionalProperties: false,
            },
          },
        },
        required: ['isValidPlan', 'rejectionReason', 'sections'],
        additionalProperties: false,
      },
    });

    if (parsed.isValidPlan === false || !parsed.isValidPlan) {
      return res.json({
        isValidPlan: false,
        rejectionReason: parsed.rejectionReason || 'This does not look like a daily routine or schedule. Please upload a photo or PDF of your actual daily plan.',
      });
    }

    const rawSections = Array.isArray(parsed.sections) ? parsed.sections : [];
    if (rawSections.length === 0) {
      return res.json({ isValidPlan: false, rejectionReason: 'No timed steps could be found in this — please upload a clearer photo or PDF of your plan.' });
    }

    const sections = fillMissingTimeLabels(rawSections);

    // A multi-page PDF is walked one rendered page-image at a time by the
    // client (see UploadDailyPlanModal + pdfToImages.ts) — each page calls
    // this same endpoint with persist:false to extract without saving yet,
    // then the client merges every page's sections and saves them all at
    // once via /api/save-daily-plan below. A plain single-photo upload
    // still saves immediately, exactly as before.
    if (persist === false) {
      return res.json({ isValidPlan: true, sections });
    }

    // Single-photo path saves immediately (no client-side merge step), so
    // sort + de-duplicate times here — /api/save-daily-plan does the same
    // for the multi-page-merge path below.
    const finalSections = staggerDuplicateTimes(
      [...sections].sort((a, b) => parseClockTimeToMinutes(a.timeLabel) - parseClockTimeToMinutes(b.timeLabel))
    );

    const supabase = getSupabaseAdmin();
    if (supabase) await recordAiUse(supabase, user.id, 'plan_upload');
    if (!supabase) {
      return res.json({ isValidPlan: true, uploadedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 35 * 24 * 60 * 60 * 1000).toISOString(), sections: finalSections });
    }
    const actingUserId = await resolveActingUserId(supabase, user.id, dependentId);
    const saved = await persistCustomDailyPlan(supabase, { id: actingUserId }, finalSections, fileMediaType(imageBase64).startsWith('image/') ? imageBase64 : null);
    return res.json({ isValidPlan: true, ...saved });
  } catch (error: any) {
    if (error instanceof PdfNotSupportedError) {
      // Only reachable when the call fell through to Groq (no Claude key
      // configured) with a whole PDF — Groq can't read PDF bytes at all.
      // `pdfNotSupported: true` lets the client fall back to its own
      // page-by-page image rendering instead of just showing this as a
      // generic rejection — see UploadDailyPlanModal's handleAnalyze.
      return res.json({
        isValidPlan: false,
        pdfNotSupported: true,
        rejectionReason: 'PDF plans aren\'t supported right now — please upload a clear photo of your schedule instead.',
      });
    }
    console.error('Error analyzing daily plan:', error);
    return res.status(200).json({
      isValidPlan: null,
      analysisFailed: true,
      rejectionReason: 'Could not read this plan right now. Please check your connection and try again.',
      debugReason: extractDebugReason(error),
    });
  }
}));

// Finalizes a multi-page PDF upload: the client has already called
// /api/analyze-daily-plan once per rendered page (persist:false) and merged
// every page's extracted sections together — this endpoint re-sorts that
// merged list into real chronological order (page order isn't necessarily
// time order — a "before bed" step could appear on page 3 of an otherwise
// morning-focused page 1) and saves it as the one active custom plan,
// exactly like the single-image path's save step.
app.post('/api/save-daily-plan', requireUser(async (req, res, user) => {
  try {
    const { sections, sourceImageUrl, dependentId } = req.body as { sections?: any[]; sourceImageUrl?: string | null; dependentId?: string };
    if (!Array.isArray(sections) || sections.length === 0) {
      return res.status(400).json({ error: 'No steps to save.' });
    }
    // Never trust client-merged input directly — re-validate shape defensively
    // even though every section already passed through the real AI
    // extraction once (per-page) before reaching here.
    const cleaned = sections
      .filter((s) => s && typeof s.title === 'string' && typeof s.body === 'string')
      .slice(0, 400) // sane backstop against a malformed/abusive payload
      .sort((a, b) => parseClockTimeToMinutes(a.timeLabel) - parseClockTimeToMinutes(b.timeLabel))
      .map((s, i) => ({
        id: 'custom_' + i,
        timeLabel: typeof s.timeLabel === 'string' && s.timeLabel.trim() ? s.timeLabel.trim() : '',
        title: s.title || 'Step',
        body: s.body || '',
      }));
    if (cleaned.length === 0) {
      return res.status(400).json({ error: 'No valid steps to save.' });
    }
    // Different pages can easily share the same header time (e.g. every
    // week's page starting with "9:00 AM") — de-duplicate across the whole
    // merged, sorted list so no two steps ever land on the exact same clock
    // time (see staggerDuplicateTimes for why that matters for the UI).
    const staggered = staggerDuplicateTimes(cleaned);
    const supabase = getSupabaseAdmin();
    if (!supabase) return res.status(503).json({ error: 'Database is not configured right now.' });
    const actingUserId = await resolveActingUserId(supabase, user.id, dependentId);
    const saved = await persistCustomDailyPlan(supabase, { id: actingUserId }, staggered, typeof sourceImageUrl === 'string' ? sourceImageUrl : null);
    await recordAiUse(supabase, user.id, 'plan_upload');
    return res.json({ isValidPlan: true, ...saved });
  } catch (error) {
    console.error('Error saving merged daily plan:', error);
    return res.status(500).json({ error: 'Could not save this plan right now.' });
  }
}));

// EDIT the user's own uploaded plan — replaces its steps (time/title/details)
// but keeps its original upload date and 35-day expiry. The built-in UrCare
// plan is never touched by this.
app.put('/api/custom-daily-plan', requireUser(async (req, res, user) => {
  try {
    const { sections, dependentId } = req.body as { sections?: any[]; dependentId?: string };
    if (!Array.isArray(sections)) return res.status(400).json({ error: 'No steps to save.' });
    const cleaned = sections
      .filter((s) => s && typeof s.title === 'string' && s.title.trim())
      .slice(0, 400)
      .map((s) => ({
        timeLabel: typeof s.timeLabel === 'string' ? s.timeLabel.trim() : '',
        title: String(s.title).trim().slice(0, 200),
        body: typeof s.body === 'string' ? s.body.trim().slice(0, 2000) : '',
      }))
      .sort((a, b) => parseClockTimeToMinutes(a.timeLabel) - parseClockTimeToMinutes(b.timeLabel))
      .map((s, i) => ({ id: 'custom_' + i, ...s }));
    if (cleaned.length === 0) {
      return res.status(400).json({ error: 'Your plan needs at least one step. To remove the whole plan, use Delete plan instead.' });
    }
    const supabase = getSupabaseAdmin();
    if (!supabase) return res.status(503).json({ error: 'Database is not configured right now.' });
    const actingUserId = await resolveActingUserId(supabase, user.id, dependentId);
    const { data, error } = await supabase.from('custom_daily_plans')
      .update({ sections: staggerDuplicateTimes(cleaned) })
      .eq('user_id', actingUserId)
      .select('sections, uploaded_at, expires_at')
      .maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json({ error: 'You do not have an uploaded plan to edit.' });
    await createActivityLog(supabase, actingUserId, 'updated', 'plan', 'Edited your uploaded plan', `${cleaned.length} steps`);
    return res.json({ customPlan: { uploadedAt: data.uploaded_at, expiresAt: data.expires_at, sections: data.sections || [] } });
  } catch (error) {
    console.error('Error editing uploaded plan:', error);
    return res.status(500).json({ error: 'Could not save your changes right now.' });
  }
}));

// ----------------------------------------------------------------------------
// AI LIMIT — these UrCare AI features can each be used once per user per 7
// days (rolling): report analysis, plan upload, AI plan and the meal/exercise
// alternative. The food scan is unlimited. Kept in app_metadata.ai_uses_by[feature]
// (timestamps); admins aren't limited. Keeps AI cost low and predictable.
// ----------------------------------------------------------------------------
// The food scan (camera) is not limited — people can scan every meal.
type AiFeature = 'report' | 'plan_upload' | 'ai_plan' | 'alternative';
const AI_FEATURES: AiFeature[] = ['report', 'plan_upload', 'ai_plan', 'alternative'];
const AI_PER_WEEK = 1;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const AI_FEATURE_NAME: Record<AiFeature, string> = {
  report: 'report analysis', plan_upload: 'plan upload', ai_plan: 'AI plan', alternative: 'AI alternative',
};

async function aiQuota(supabase: any, userId: string, feature: AiFeature): Promise<{ ok: boolean; remaining: number; nextAt: string | null; uses: string[]; meta: any }> {
  const u = await getAuthUser(supabase, userId);
  const meta = u?.app_metadata || {};
  const since = Date.now() - WEEK_MS;
  const all = meta.ai_uses_by && typeof meta.ai_uses_by === 'object' ? meta.ai_uses_by : {};
  const uses: string[] = (Array.isArray(all[feature]) ? all[feature] : []).filter((t: string) => new Date(t).getTime() > since).sort();
  if (meta.role === 'admin') return { ok: true, remaining: AI_PER_WEEK, nextAt: null, uses, meta };
  const remaining = Math.max(0, AI_PER_WEEK - uses.length);
  const nextAt = remaining === 0 && uses[0] ? new Date(new Date(uses[0]).getTime() + WEEK_MS).toISOString() : null;
  return { ok: remaining > 0, remaining, nextAt, uses, meta };
}

/** Counts one use of an AI feature (call only after it succeeded). */
async function recordAiUse(supabase: any, userId: string, feature: AiFeature) {
  try {
    const q = await aiQuota(supabase, userId, feature);
    const all = q.meta.ai_uses_by && typeof q.meta.ai_uses_by === 'object' ? q.meta.ai_uses_by : {};
    await supabase.auth.admin.updateUserById(userId, { app_metadata: { ...q.meta, ai_uses_by: { ...all, [feature]: [...q.uses, new Date().toISOString()].slice(-5) } } });
  } catch (err) {
    console.warn('recordAiUse failed:', err);
  }
}

/** Stops the request with a friendly message when this week's use is taken. */
async function blockIfAiLimitReached(res: any, supabase: any, userId: string, feature: AiFeature): Promise<boolean> {
  if (!supabase) return false;
  const q = await aiQuota(supabase, userId, feature);
  if (q.ok) return false;
  const when = q.nextAt ? new Date(q.nextAt).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }) : 'next week';
  const msg = `You have already used this week's ${AI_FEATURE_NAME[feature]}. You can use it again on ${when}.`;
  res.status(429).json({ quotaExceeded: true, feature, error: msg, rejectionReason: msg, analysisFailed: true, isValidReport: null, isValidPlan: false, nextAt: q.nextAt });
  return true;
}

/** Each AI feature: available now, or the date it opens again. */
app.get('/api/ai-quota', requireUser(async (_req, res, user) => {
  const supabase = getSupabaseAdmin();
  const out: Record<string, { available: boolean; nextAt: string | null }> = {};
  for (const f of AI_FEATURES) {
    if (!supabase) { out[f] = { available: true, nextAt: null }; continue; }
    const q = await aiQuota(supabase, user.id, f);
    out[f] = { available: q.ok, nextAt: q.nextAt };
  }
  res.json({ perWeek: AI_PER_WEEK, features: out, aiConfigured: isAIConfigured() });
}));

// CREATE MY OWN PLAN (Plan → "+"). Manual: the steps the user typed.
// AI: a full day built from everything the app knows about the person
// (profile, conditions, medicines, sugar/BP, lab reports, routine) — once a
// week (see AI LIMIT). Either way
// it is saved as the user's own plan ("My plan", 35 days), editable later.
const cleanPlanSections = (sections: any[]) => sections
  .filter((s) => s && typeof s.title === 'string' && s.title.trim())
  .slice(0, 60)
  .map((s) => ({
    timeLabel: typeof s.timeLabel === 'string' ? s.timeLabel.trim().slice(0, 20) : '',
    title: String(s.title).trim().slice(0, 200),
    body: typeof s.body === 'string' ? s.body.trim().slice(0, 2000) : '',
  }))
  .sort((a, b) => parseClockTimeToMinutes(a.timeLabel) - parseClockTimeToMinutes(b.timeLabel))
  .map((s, i) => ({ id: 'custom_' + i, ...s }));

app.get('/api/custom-plan/ai-status', requireUser(async (_req, res, user) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.json({ used: false, available: false });
  const q = await aiQuota(supabase, user.id, 'ai_plan');
  res.json({ used: !q.ok, remaining: q.remaining, limit: AI_PER_WEEK, nextAt: q.nextAt, available: isAIConfigured() });
}));

app.post('/api/custom-plan/create', requireUser(async (req, res, user) => {
  try {
    const { mode, sections, dependentId, language, wishes } = req.body || {};
    const supabase = getSupabaseAdmin();
    if (!supabase) return res.status(503).json({ error: 'Database is not configured right now.' });
    const actingUserId = await resolveActingUserId(supabase, user.id, dependentId);

    let steps: ReturnType<typeof cleanPlanSections>;
    if (mode === 'manual') {
      steps = cleanPlanSections(Array.isArray(sections) ? sections : []);
      if (!steps.length) return res.status(400).json({ error: 'Add at least one step with a title.' });
    } else if (mode === 'ai') {
      if (await blockIfAiLimitReached(res, supabase, user.id, 'ai_plan')) return;
      if (!isAIConfigured()) return res.status(503).json({ error: 'AI is not available right now. Please try again later.' });
      const context = await buildUserHealthContext(supabase, actingUserId);
      const { data: hp } = await supabase.from('health_profiles').select('wake_time, bedtime, meals_per_day, exercise_types, foods_to_avoid, allergies, sleep_quality').eq('user_id', actingUserId).maybeSingle();
      const routine = hp ? [
        hp.wake_time ? `Wakes up at ${hp.wake_time}` : '',
        hp.bedtime ? `Goes to bed at ${hp.bedtime}` : '',
        hp.meals_per_day ? `Meals per day: ${hp.meals_per_day}` : '',
        Array.isArray(hp.exercise_types) && hp.exercise_types.length ? `Likes exercise: ${hp.exercise_types.join(', ')}` : '',
        Array.isArray(hp.foods_to_avoid) && hp.foods_to_avoid.length ? `Avoids: ${hp.foods_to_avoid.join(', ')}` : '',
        Array.isArray(hp.allergies) && hp.allergies.length ? `Allergies: ${hp.allergies.join(', ')}` : '',
      ].filter(Boolean).join('. ') : '';
      const { data } = await callAIForJson({
        tier: 'heavy',
        maxTokens: 6000,
        system: `You are UrCare's doctor-led metabolic health planner (diabetes, pre-diabetes, BP, cholesterol, thyroid, PCOS, fatty liver, weight). Build ONE complete, realistic daily routine for this person, from waking up to sleep, personalised to their conditions, lab values, diet preference, age and routine. Include: wake-up and hydration, every meal and snack with 2-3 commonly available Indian options and portions (low glycaemic, high fibre and protein, matching veg/non-veg/Jain), movement after meals, one exercise session safe for their age and conditions with minutes/reps, stress or breathing practice, screen-off and sleep routine. If they take medicines or insulin, add a reminder step "Take your medicines as prescribed by your doctor" at sensible times — NEVER name new medicines, doses or changes. 14 to 22 steps. Times like "6:30 AM". Each body 2-6 short lines with quantities. Write in ${language === 'hi' ? 'simple Hindi (Devanagari)' : 'simple English'}. Call the record_plan tool once.`,
        text: `About this person:\n${context}${routine ? `\nRoutine: ${routine}.` : ''}${wishes ? `\nTheir own wishes for the plan: ${String(wishes).slice(0, 600)}` : ''}`,
        toolName: 'record_plan',
        inputSchema: {
          type: 'object',
          properties: {
            steps: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  timeLabel: { type: 'string', description: 'Start time, e.g. "6:30 AM".' },
                  title: { type: 'string', description: 'Short step name, e.g. "Breakfast — choose one".' },
                  body: { type: 'string', description: 'What to do or eat, 2-6 short lines.' },
                },
                required: ['timeLabel', 'title', 'body'],
                additionalProperties: false,
              },
            },
          },
          required: ['steps'],
          additionalProperties: false,
        },
      });
      steps = cleanPlanSections(Array.isArray(data.steps) ? data.steps : []);
      if (steps.length < 5) return res.status(502).json({ error: 'The AI could not build a full plan right now. Please try again — this did not count toward your weekly AI uses.' });
    } else {
      return res.status(400).json({ error: 'Choose manual or AI.' });
    }

    const saved = await persistCustomDailyPlan(supabase, { id: actingUserId }, staggerDuplicateTimes(steps), null);
    if (mode === 'ai') await recordAiUse(supabase, user.id, 'ai_plan');
    await createActivityLog(supabase, actingUserId, 'created', 'plan', mode === 'ai' ? 'Created a plan with UrCare AI' : 'Created your own plan', `${steps.length} steps`);
    return res.json({ customPlan: saved });
  } catch (error) {
    console.error('Error creating own plan:', error);
    return res.status(500).json({ error: 'Could not create your plan right now. Please try again.' });
  }
}));

// DELETE the user's own uploaded plan — the built-in UrCare plan is all that
// remains, exactly as it was.
app.delete('/api/custom-daily-plan', requireUser(async (req, res, user) => {
  try {
    const dependentId = typeof req.query.dependentId === 'string' ? req.query.dependentId : undefined;
    const supabase = getSupabaseAdmin();
    if (!supabase) return res.status(503).json({ error: 'Database is not configured right now.' });
    const actingUserId = await resolveActingUserId(supabase, user.id, dependentId);
    const { error } = await supabase.from('custom_daily_plans').delete().eq('user_id', actingUserId);
    if (error) throw error;
    await createActivityLog(supabase, actingUserId, 'deleted', 'plan', 'Deleted your uploaded plan', 'Back to the UrCare plan');
    return res.json({ success: true });
  } catch (error) {
    console.error('Error deleting uploaded plan:', error);
    return res.status(500).json({ error: 'Could not delete your plan right now.' });
  }
}));

app.post('/api/daily-plan', requireUser(async (req, res, user) => {
  try {
    const { date, dependentId } = req.body as { date?: string; dependentId?: string };
    const supabase = getSupabaseAdmin();
    if (!supabase) return res.status(503).json({ error: 'Database is not configured right now.' });
    const actingUserId = await resolveActingUserId(supabase, user.id, dependentId);

    // These three reads are all independent of each other — running them in
    // parallel instead of one-after-another roughly a-thirds the round-trip
    // time, which matters most for a brand-new user opening their plan for
    // the very first time right after onboarding.
    const [{ data: customPlan }, { data: hp }, { data: sections, error: sectionsError }] = await Promise.all([
      supabase.from('custom_daily_plans').select('sections, uploaded_at, expires_at').eq('user_id', actingUserId).maybeSingle(),
      supabase.from('health_profiles').select('existing_concerns, program_started_at, extra_data').eq('user_id', actingUserId).maybeSingle(),
      supabase.from('reversal_plan_sections').select('*').order('order_index', { ascending: true }),
    ]);
    if (sectionsError) throw sectionsError;

    // The user's own uploaded plan (see /api/analyze-daily-plan) is returned
    // SEPARATELY as `customPlan`, alongside the built-in UrCare plan in
    // `plan` — the Plan tab shows them as two distinct plans the user
    // switches between, so uploading one never hides or alters the other.
    // It stays for 35 days from upload unless the user deletes it sooner.
    const activeCustomPlan = customPlan && new Date(customPlan.expires_at).getTime() > Date.now()
      ? { uploadedAt: customPlan.uploaded_at, expiresAt: customPlan.expires_at, sections: customPlan.sections || [] }
      : null;

    // First time this user opens their plan — pin "Day 1" to today. Never
    // overwritten again, so later profile edits don't reset their progress.
    // Pinned as the caller's own local date key (e.g. "2026-09-10", same
    // format toDateKey sends as `date`) rather than a server-clock
    // timestamp — toUtcDayNumber reads it back exactly, with nothing left
    // to a server-vs-client timezone mismatch. The write is fire-and-forget:
    // today's response can already use the value we just computed, it
    // doesn't need to wait for it to land in the DB — only a future
    // request does, and by then it'll have committed.
    let startedAt = hp?.program_started_at as string | undefined;
    if (!startedAt) {
      startedAt = date || new Date().toISOString().slice(0, 10);
      // Creates the health_profiles row if this person has none yet (e.g. a
      // new family member) — see saveHealthProfileFields. Only
      // program_started_at is set; an existing row's other columns stay.
      saveHealthProfileFields(supabase, actingUserId, { program_started_at: startedAt });
    }

    const programDay = computeProgramDay(startedAt, date);
    const totalDays = daysInMonth(startedAt);
    // Conditions from the profile AND the Detailed Health Assessment.
    const userTags = conditionLabelsToTags(hp?.existing_concerns);
    for (const tag of assessmentConditionTags(hp?.extra_data)) userTags.add(tag);
    // The user's own routine re-times every step (see buildUserRoutine).
    const routine = buildUserRoutine(hp?.extra_data);

    const matched = (sections || []).filter((s: any) => {
      const inDayRange = (s.day_start == null || programDay >= s.day_start) && (s.day_end == null || programDay <= s.day_end);
      if (!inDayRange) return false;
      const tags: string[] = s.condition_tags || [];
      if (tags.length === 0) return true; // universal — shown to everyone
      return tags.some((t) => userTags.has(t));
    });

    return res.json({
      customPlan: activeCustomPlan,
      plan: {
        programDay,
        totalDays,
        startedAt,
        // Shown above the plan: the times it was built around, and where they came from.
        routine: routine ? {
          ...Object.fromEntries(ROUTINE_ANCHORS.map((x) => [x, minutesToClockLabel(routine.minutes[x] % 1440)])),
          given: routine.given,
        } : null,
        sections: matched.map((s: any) => ({
          id: s.id,
          timeLabel: retimePlanLabel(s.time_label, routine),
          title: retimeTimesInText(s.title, routine),
          body: retimeTimesInText(s.body, routine),
        })),
      },
    });
  } catch (error: any) {
    console.error('Error assembling daily plan:', error);
    return res.status(500).json({ error: 'Could not load today’s plan right now. Please try again.' });
  }
}));

// Custom plan steps — a user's OWN addition to their Daily Plan timeline
// (Plan tab → Edit → Add). Reviewed once here against their real conditions
// (health_profiles.existing_concerns) and recent lab findings (their own
// abnormal biomarkers), then stamped with a real verdict — never inserted
// unreviewed. This is the one place a Daily Plan write legitimately needs
// AI: there's no fixed rule for "is this specific custom activity/food safe
// for this specific person", unlike the deterministic condition-tag
// filtering everywhere else in this file.
app.post('/api/custom-plan-steps', requireUser(async (req, res, user) => {
  try {
    const { timeLabel, title, body, dependentId } = req.body as { timeLabel?: string; title?: string; body?: string; dependentId?: string };
    if (!timeLabel?.trim() || !title?.trim()) {
      return res.status(400).json({ error: 'A time and title are required.' });
    }
    const supabase = getSupabaseAdmin();
    if (!supabase) return res.status(503).json({ error: 'Database is not configured right now.' });
    if (!isAIConfigured()) return res.status(503).json({ error: 'The safety check is not configured right now. Please try again later.' });
    const actingUserId = await resolveActingUserId(supabase, user.id, dependentId);

    const [{ data: hp }, { data: reports }] = await Promise.all([
      supabase.from('health_profiles').select('existing_concerns').eq('user_id', actingUserId).maybeSingle(),
      supabase.from('lab_reports').select('biomarkers').eq('user_id', actingUserId).order('uploaded_at', { ascending: false }).limit(2),
    ]);

    const conditions: string[] = (hp?.existing_concerns || []).filter((c: string) => c !== 'None');
    const abnormalBiomarkers = (reports || []).flatMap((r: any) =>
      (r.biomarkers || [])
        .filter((b: any) => b.status && b.status !== 'normal')
        .map((b: any) => `${b.name}: ${b.value} (${b.status}, ref ${b.referenceRange})`)
    );
    const contextLines = [
      conditions.length ? `Real medical conditions on file: ${conditions.join(', ')}.` : 'No medical conditions on file.',
      abnormalBiomarkers.length ? `Recent abnormal lab findings: ${abnormalBiomarkers.join('; ')}.` : 'No abnormal lab findings on file.',
    ].join(' ');

    const systemInstruction = `You are UrCare's clinical safety reviewer. A user is adding their OWN custom step to their personal daily reversal-plan timeline, alongside their existing doctor-designed built-in plan. Given their real medical conditions and recent lab findings below, decide whether THIS SPECIFIC addition is safe/appropriate for THIS person, or whether it conflicts with their real health data.
${contextLines}
Set verdict to "yellow" whenever the step is safe, neutral, or beneficial given their profile — including whenever there simply isn't enough real data on file to raise a concern (never invent a conflict that isn't actually supported by the conditions/findings above). Set verdict to "red" ONLY when the step genuinely conflicts with a real condition or lab finding on file (e.g. a high-sugar food/drink for someone with diabetes or high blood sugar, a high-sodium habit for someone with hypertension or kidney disease, an intense activity contraindicated by a real condition). Always give a short, specific, one-sentence reason either way — never a generic one. Call the record_step_review tool exactly once.`;

    const { data: parsed } = await callAIForJson({
      tier: 'light',
      system: systemInstruction,
      text: `The user wants to add this step to their daily plan. Time: "${timeLabel}". Title: "${title}".${body ? ` Details: "${body}"` : ''}`,
      toolName: 'record_step_review',
      inputSchema: {
        type: 'object',
        properties: {
          verdict: { type: 'string', enum: ['yellow', 'red'] },
          reason: { type: 'string' },
        },
        required: ['verdict', 'reason'],
        additionalProperties: false,
      },
    });

    const verdict: 'yellow' | 'red' = parsed.verdict === 'red' ? 'red' : 'yellow';
    const reason = parsed.reason || (verdict === 'red'
      ? 'This may conflict with your health profile — check with your doctor before adding it.'
      : 'No conflict found with your current health profile.');

    const { data: inserted, error: insertError } = await supabase.from('custom_plan_steps').insert({
      user_id: actingUserId,
      time_label: timeLabel.trim(),
      title: title.trim(),
      body: body?.trim() || null,
      verdict,
      verdict_reason: reason,
    }).select().single();
    if (insertError) throw insertError;

    await createActivityLog(supabase, actingUserId, 'created', 'plan', `Added to Daily Plan: ${title.trim()}`, verdict === 'red' ? `⚠ ${reason}` : reason);

    return res.json({
      step: {
        id: inserted.id,
        timeLabel: inserted.time_label,
        title: inserted.title,
        body: inserted.body || '',
        verdict: inserted.verdict,
        verdictReason: inserted.verdict_reason,
        createdAt: inserted.created_at,
      },
    });
  } catch (error: any) {
    console.error('Error reviewing custom plan step:', error);
    return res.status(500).json({ error: 'Could not add this step right now. Please try again.' });
  }
}));

// ----------------------------------------------------------------------------
// FAMILY MEMBERS — dependent profiles the primary account manages, with no
// login of their own (see family_members in supabase/patches.sql). Each one
// is really a login-disabled auth.users row under the hood, so every
// existing per-user table/endpoint keeps working for them unchanged.
// ----------------------------------------------------------------------------

/** Resolves which user id a plan/tracker request should actually act on:
 *  the caller themself by default, or — only once verified against
 *  family_members — one of their dependents. Never trusts a raw target user
 *  id straight from the client. */
async function resolveActingUserId(supabase: SupabaseClient, callerId: string, dependentId?: string | null): Promise<string> {
  if (!dependentId) return callerId;
  const { data } = await supabase
    .from('family_members')
    .select('dependent_user_id')
    .eq('id', dependentId)
    .eq('primary_user_id', callerId)
    .maybeSingle();
  return data?.dependent_user_id || callerId;
}

app.get('/api/family-members', requireUser(async (req, res, user) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Database is not configured right now.' });
  const { data, error } = await supabase.from('family_members').select('*').eq('primary_user_id', user.id).order('created_at', { ascending: true });
  if (error) return res.status(500).json({ error: error.message });
  res.json({ members: data || [] });
}));

app.post('/api/family-members', requireUser(async (req, res, user) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Database is not configured right now.' });
  const { name, relation, age, gender, conditions } = req.body as {
    name?: string; relation?: string; age?: number; gender?: string; conditions?: string[];
  };
  if (!name?.trim()) return res.status(400).json({ error: 'A name is required.' });

  try {
    // A real but login-disabled auth user, purely to hold this dependent's
    // own data under the existing per-user schema — synthetic unreachable
    // email, random password that's never surfaced or given out anywhere.
    const syntheticEmail = `family-${crypto.randomUUID()}@members.urcare.internal`;
    const { data: created, error: createError } = await supabase.auth.admin.createUser({
      email: syntheticEmail,
      email_confirm: true,
      password: crypto.randomBytes(32).toString('hex'),
      user_metadata: { full_name: name.trim(), is_family_dependent: true },
    });
    if (createError || !created?.user) {
      return res.status(500).json({ error: createError?.message || 'Could not create this family member.' });
    }
    const dependentUserId = created.user.id;

    await supabase.from('profiles').update({ full_name: name.trim() }).eq('user_id', dependentUserId);
    await saveHealthProfileFields(supabase, dependentUserId, {
      existing_concerns: conditions || [],
      ...(age ? { age } : {}),
      ...(gender ? { gender } : {}),
    });

    const { data: member, error: memberError } = await supabase.from('family_members').insert({
      primary_user_id: user.id,
      dependent_user_id: dependentUserId,
      name: name.trim(),
      relation: relation || 'other',
      age: age || null,
      gender: gender || null,
      conditions: conditions || [],
    }).select().single();
    if (memberError) {
      await supabase.auth.admin.deleteUser(dependentUserId).catch(() => {});
      return res.status(500).json({ error: memberError.message });
    }
    res.json({ success: true, member });
  } catch (error: any) {
    console.error('Error creating family member:', error);
    res.status(500).json({ error: 'Could not add this family member right now.' });
  }
}));

app.patch('/api/family-members/:id', requireUser(async (req, res, user) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Database is not configured right now.' });
  const { name, relation, age, gender, conditions } = req.body as {
    name?: string; relation?: string; age?: number; gender?: string; conditions?: string[];
  };
  const { data: existing } = await supabase.from('family_members').select('*').eq('id', req.params.id).eq('primary_user_id', user.id).maybeSingle();
  if (!existing) return res.status(404).json({ error: 'Family member not found.' });

  const { data, error } = await supabase.from('family_members').update({
    name: name?.trim() || existing.name,
    relation: relation ?? existing.relation,
    age: age ?? existing.age,
    gender: gender ?? existing.gender,
    conditions: conditions ?? existing.conditions,
  }).eq('id', req.params.id).select().single();
  if (error) return res.status(500).json({ error: error.message });

  await supabase.from('profiles').update({ full_name: data.name }).eq('user_id', existing.dependent_user_id);
  await saveHealthProfileFields(supabase, existing.dependent_user_id, {
    existing_concerns: data.conditions || [],
    ...(data.age ? { age: data.age } : {}),
    ...(data.gender ? { gender: data.gender } : {}),
  });
  res.json({ success: true, member: data });
}));

app.delete('/api/family-members/:id', requireUser(async (req, res, user) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Database is not configured right now.' });
  const { data: existing } = await supabase.from('family_members').select('dependent_user_id').eq('id', req.params.id).eq('primary_user_id', user.id).maybeSingle();
  if (!existing) return res.status(404).json({ error: 'Family member not found.' });
  // Deleting the shadow auth user cascades to profiles/health_profiles/
  // custom_daily_plans/admin_user_files/user_personalized_plans/
  // family_members — everything for this dependent, in one go.
  const { error } = await supabase.auth.admin.deleteUser(existing.dependent_user_id);
  if (error) return res.status(500).json({ error: error.message });
  res.json({ success: true });
}));

// ----------------------------------------------------------------------------
// ORDERS & CHECKOUT — real `orders` + `order_items` rows. Payment is UPI QR
// only, verified by a human: the customer pays, then MUST upload a screenshot
// of the payment (optionally with the UPI reference/UTR). The order starts as
// payment_status 'pending' and only becomes 'confirmed' once an admin approves
// the screenshot in the admin panel (see PATCH /api/admin/orders/:id).
// The live orders table has CHECK constraints allowing only
//   status: processing | confirmed | shipped | delivered | cancelled
//   payment_status: pending | completed | failed | refunded
// so "verified" is stored as 'completed' and "rejected" as 'failed' (the
// client maps them back — see mapOrderRow in src/utils/supabase.ts). The UPI reference is stored in the existing
// razorpay_payment_id column — it's the one payment-reference slot the
// orders table has.
// ----------------------------------------------------------------------------
const MAX_RECEIPT_DATA_URL_LENGTH = 6 * 1024 * 1024;
const ORDER_PAYMENT = { pending: 'pending', verified: 'completed', rejected: 'failed' } as const;

function isValidReceiptImage(value: unknown): value is string {
  return typeof value === 'string'
    && /^data:image\/(jpeg|jpg|png|webp);base64,/.test(value)
    && value.length <= MAX_RECEIPT_DATA_URL_LENGTH;
}

// ----------------------------------------------------------------------------
// CART PRICING + COUPON — the server prices every cart from the products table
// (never from what the app sends). A cart line id is either a product id or
// "<product id>__pack<months>" for a duration pack. The store coupon gives
// each pack its own flat discount (pack.couponOff, set in Admin → Products),
// the same way urcare.org prices URCARE4U.
// ----------------------------------------------------------------------------
const STORE_COUPON_CODE = (process.env.STORE_COUPON_CODE || 'URCARE4U').trim().toUpperCase();
const STORE_PACK_SEP = '__pack';
const storeDeliveryFee = (subtotal: number) => (subtotal > 1500 || subtotal === 0 ? 0 : 99);
const formatInr = (n: number) => `₹${n.toLocaleString('en-IN')}`;

interface PricedLine { id: string; productId: string; name: string; image: string | null; unitPrice: number; quantity: number; couponOff: number }
interface PricedCart {
  lines: PricedLine[]; subtotal: number; discount: number; deliveryFee: number; total: number;
  coupon: { code: string; valid: boolean; message: string; lines: { id: string; discount: number }[] } | null;
}

async function priceStoreCart(supabase: any, rawItems: any[], rawCode?: string): Promise<PricedCart | { error: string }> {
  const items = (Array.isArray(rawItems) ? rawItems : [])
    .map((it: any) => ({ id: String(it?.product?.id || it?.id || it?.productId || ''), quantity: Math.max(1, Math.min(20, Math.floor(Number(it?.quantity) || 1))) }))
    .filter((it) => it.id);
  if (!items.length) return { error: 'Your cart is empty.' };

  const baseIds = [...new Set(items.map((it) => it.id.split(STORE_PACK_SEP)[0]))];
  const { data: rows, error } = await supabase.from('products').select('id, name, image, price, discount_price, in_stock, nutrition_info').in('id', baseIds);
  if (error) return { error: 'Could not check prices right now. Please try again.' };
  const byId = new Map<string, any>((rows || []).map((r: any) => [r.id, r]));

  const lines: PricedLine[] = [];
  for (const it of items) {
    const [baseId, monthsText] = it.id.split(STORE_PACK_SEP);
    const row = byId.get(baseId);
    if (!row || row.in_stock === false) return { error: `${row?.name || 'An item in your cart'} is no longer available. Please remove it from your cart.` };
    const packs: any[] = row.nutrition_info?.listing?.packs || [];
    if (monthsText) {
      const months = Number(monthsText);
      const pack = packs.find((pk) => Number(pk.months) === months);
      if (!pack || pack.inStock === false) return { error: `${row.name} (${months} month pack) is out of stock. Please remove it from your cart.` };
      lines.push({ id: it.id, productId: baseId, name: `${row.name} — ${months} Month${months > 1 ? 's' : ''}`, image: row.image, unitPrice: Number(pack.price) || 0, quantity: it.quantity, couponOff: Math.max(0, Number(pack.couponOff) || 0) });
    } else {
      if (packs.length) return { error: `Please choose a duration for ${row.name}.` };
      lines.push({ id: it.id, productId: baseId, name: row.name, image: row.image, unitPrice: Number(row.discount_price ?? row.price) || 0, quantity: it.quantity, couponOff: 0 });
    }
  }

  const subtotal = lines.reduce((sum, l) => sum + l.unitPrice * l.quantity, 0);
  let discount = 0;
  let coupon: PricedCart['coupon'] = null;
  const code = String(rawCode || '').trim().toUpperCase();
  if (code) {
    if (code !== STORE_COUPON_CODE) {
      coupon = { code, valid: false, message: 'This coupon code is not valid.', lines: [] };
    } else {
      const couponLines = lines.filter((l) => l.couponOff > 0).map((l) => ({ id: l.id, discount: Math.min(l.couponOff, l.unitPrice) * l.quantity }));
      discount = couponLines.reduce((sum, l) => sum + l.discount, 0);
      coupon = discount > 0
        ? { code, valid: true, message: `Coupon applied! You saved ${formatInr(discount)} on this order.`, lines: couponLines }
        : { code, valid: false, message: 'This coupon is not applicable to the items in your cart.', lines: [] };
    }
  }
  const onlyDigital = lines.every((l) => l.productId === APP_ACCESS_PRODUCT_ID);
  const deliveryFee = onlyDigital ? 0 : storeDeliveryFee(subtotal);
  return { lines, subtotal, discount, deliveryFee, total: subtotal - discount + deliveryFee, coupon };
}

// Checks a coupon against the current cart (the cart drawer calls this).
app.post('/api/store/coupon', async (req, res) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ valid: false, discount: 0, message: 'Store is not available right now.' });
  const { code, items } = req.body || {};
  if (!String(code || '').trim()) return res.json({ valid: false, discount: 0, message: 'Please enter a coupon code.' });
  const priced = await priceStoreCart(supabase, items, code);
  if ('error' in priced) return res.json({ valid: false, discount: 0, message: priced.error });
  res.json({ valid: !!priced.coupon?.valid, code: priced.coupon?.code, discount: priced.discount, lines: priced.coupon?.lines || [], message: priced.coupon?.message || '' });
});

// ----------------------------------------------------------------------------
// APP ACCESS (paywall) — every account unlocks the app with a one-time UPI
// payment for the APP_ACCESS_PRODUCT_ID product. It goes through the normal
// order + payment-screenshot flow, so an admin approves it in Admin → Orders
// like any other order. Set APP_ACCESS_REQUIRED_SINCE to an ISO date to keep
// accounts created before it free. The decision is made here, never on the
// device.
// ----------------------------------------------------------------------------
const APP_ACCESS_PRODUCT_ID = 'prod_app_access';
const APP_ACCESS_REQUIRED_SINCE = process.env.APP_ACCESS_REQUIRED_SINCE || '1970-01-01T00:00:00Z';
// The paywall is switched off for now (until the family plan is ready). Set
// APP_ACCESS_PAYWALL_ENABLED=true on the server to turn it back on.
const APP_ACCESS_PAYWALL_ENABLED = process.env.APP_ACCESS_PAYWALL_ENABLED === 'true';
// Accounts that always have full access — the Play / App Store review demo
// login must never be stuck behind the paywall. Extra emails: comma-separated
// APP_ACCESS_EXEMPT_EMAILS on the server.
const APP_ACCESS_EXEMPT_EMAILS = new Set(
  ['urcarein+review@gmail.com', ...(process.env.APP_ACCESS_EXEMPT_EMAILS || '').split(',')]
    .map((e) => e.trim().toLowerCase()).filter(Boolean),
);

app.get('/api/access-status', requireUser(async (req, res, user) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.json({ required: false, hasAccess: true });
  const [{ data: profileRow }, { data: product }] = await Promise.all([
    supabase.from('profiles').select('created_at').eq('user_id', user.id).maybeSingle(),
    supabase.from('products').select('discount_price, price').eq('id', APP_ACCESS_PRODUCT_ID).maybeSingle(),
  ]);
  const price = Number(product?.discount_price ?? product?.price) || 499;
  const signedUpAt = profileRow?.created_at || (user as any).created_at || new Date().toISOString();
  // 1/3-month plans (server/master.ts): a running plan opens the app, and a plan
  // can be made compulsory from the master admin. Anyone who paid the one-time
  // unlock keeps access for good (checked below, same as before).
  const plan = await masterApi.planAccess(user.id, signedUpAt);
  if (!APP_ACCESS_PAYWALL_ENABLED && !plan?.required) return res.json({ required: false, hasAccess: true, price });
  if (APP_ACCESS_EXEMPT_EMAILS.has(String(user.email || '').toLowerCase())) return res.json({ required: false, hasAccess: true, price });
  if (plan?.active) return res.json({ required: true, hasAccess: true, price, status: 'verified' });
  if (!plan?.required && new Date(signedUpAt) < new Date(APP_ACCESS_REQUIRED_SINCE)) return res.json({ required: false, hasAccess: true, price });

  const { data: orders } = await supabase
    .from('orders')
    .select('id, payment_status, created_at, order_items(product_id)')
    .eq('user_id', user.id)
    .order('created_at', { ascending: false });
  const accessUuid = productIdToUuid(APP_ACCESS_PRODUCT_ID);
  const accessOrders = (orders || []).filter((o: any) => (o.order_items || []).some((it: any) => it.product_id === accessUuid));
  const hasAccess = accessOrders.some((o: any) => o.payment_status === ORDER_PAYMENT.verified);
  const latest = accessOrders[0];
  res.json({
    required: true,
    hasAccess,
    price,
    plans: !!plan?.required,
    status: hasAccess ? 'verified' : latest?.payment_status === ORDER_PAYMENT.pending ? 'pending' : latest?.payment_status === ORDER_PAYMENT.rejected ? 'rejected' : 'none',
    orderId: latest?.id || null,
  });
}));

// ----------------------------------------------------------------------------
// REFERRALS & POINTS — every member has a referral code; a new account that
// opens the app through someone's link is credited to them (stored by the
// server in the new user's app_metadata, which a device can't edit).
// Every 5 people who join = 500 points, and 1 point = ₹1 off in the pharmacy,
// spent in blocks of 50. Points spent are kept on the order itself, so the
// balance is always earned − spent (rejected orders give points back).
// ----------------------------------------------------------------------------
const REFERRALS_PER_REWARD = 5;
const REFERRAL_REWARD_POINTS = 500;
// Points are spent in blocks of 50 so each ₹150 family bonus is usable in full.
const POINTS_BLOCK = 50;

function referralCodeFor(userId: string): string {
  return 'UC' + userId.replace(/-/g, '').slice(0, 6).toUpperCase();
}

/** Ids of the accounts that joined with this referral code. */
async function referredUserIds(supabase: any, code: string): Promise<string[]> {
  const ids: string[] = [];
  for (let page = 1; page <= 20; page++) {
    const { data, error } = await supabase.auth.admin.listUsers({ page, perPage: 1000 });
    if (error) break;
    const users = data?.users || [];
    for (const u of users) if (u.app_metadata?.referred_by === code) ids.push(u.id);
    if (users.length < 1000) break;
  }
  return ids;
}

async function referralSummary(supabase: any, userId: string) {
  const code = referralCodeFor(userId);
  const [referredIds, { data: orders }, { data: me }] = await Promise.all([
    referredUserIds(supabase, code),
    supabase.from('orders').select('shipping_address, payment_status').eq('user_id', userId),
    supabase.auth.admin.getUserById(userId),
  ]);
  // +FAMILY_BONUS_POINTS for every person who accepted this member's family request.
  const bonusIds: string[] = Array.isArray(me?.user?.app_metadata?.family_bonus_ids) ? me.user.app_metadata.family_bonus_ids : [];
  const familyBonus = bonusIds.length * FAMILY_BONUS_POINTS;
  // Everyone brought in counts towards "every 5 = +500": friends who joined
  // with the link AND family/friends who accepted a request (each person once).
  const joined = new Set([...referredIds, ...bonusIds]).size;
  const earned = Math.floor(joined / REFERRALS_PER_REWARD) * REFERRAL_REWARD_POINTS + familyBonus;
  const spent = (orders || [])
    .filter((o: any) => o.payment_status !== ORDER_PAYMENT.rejected)
    .reduce((sum: number, o: any) => sum + (Number(o.shipping_address?.pricing?.pointsUsed) || 0), 0);
  return { code, joined, earned, familyBonus, spent, balance: Math.max(0, earned - spent), perReward: REFERRALS_PER_REWARD, rewardPoints: REFERRAL_REWARD_POINTS, block: POINTS_BLOCK };
}

// ----------------------------------------------------------------------------
// FAMILY & FRIENDS — members find each other by UrCare ID (the same "UC…"
// code as their referral code), send a request with a relation, and the other
// person accepts. Links, requests and progress-sharing choices live in each
// user's auth metadata (written only here, in app_metadata, which users can't edit). Accepting gives the sender
// FAMILY_BONUS_POINTS (₹100), once per person. A member's daily progress is
// visible to their family — and sent to them as a notification — only when
// that member has turned sharing ON (off by default).
// ----------------------------------------------------------------------------
const FAMILY_BONUS_POINTS = 150;
const FAMILY_RELATIONS = ['mother', 'father', 'brother', 'sister', 'son', 'daughter', 'spouse', 'grandparent', 'friend', 'other'];
const FAMILY_GROUP: Record<string, 'family' | 'friends'> = { friend: 'friends' };

// Index of members by UrCare ID ("UC…") and by @username (lower-cased).
let userIndexCache: { at: number; byCode: Map<string, any>; byName: Map<string, any> } | null = null;
async function buildUserIndex(supabase: any) {
  const byCode = new Map<string, any>();
  const byName = new Map<string, any>();
  for (let page = 1; page <= 20; page++) {
    const { data, error } = await supabase.auth.admin.listUsers({ page, perPage: 1000 });
    if (error) break;
    for (const u of data?.users || []) {
      byCode.set(referralCodeFor(u.id), u);
      const name = u.app_metadata?.username;
      if (name) byName.set(String(name).toLowerCase(), u);
    }
    if ((data?.users || []).length < 1000) break;
  }
  userIndexCache = { at: Date.now(), byCode, byName };
  return userIndexCache;
}
/** Finds a member by UrCare ID ("UC1A2B3C") or @username ("@aditya1" / "aditya1"). */
async function userByCode(supabase: any, code: string): Promise<any | null> {
  const raw = String(code || '').trim();
  const isId = /^UC[0-9A-F]{6}$/i.test(raw);
  const key = isId ? raw.toUpperCase() : raw.replace(/^@/, '').toLowerCase();
  const look = (idx: NonNullable<typeof userIndexCache>) => (isId ? idx.byCode.get(key) : idx.byName.get(key)) || null;
  if (userIndexCache && Date.now() - userIndexCache.at < 60_000) { const hit = look(userIndexCache); if (hit) return hit; }
  return look(await buildUserIndex(supabase));
}

// ---- @usernames (Telegram-style): 4–20 letters, numbers or _, starting with
// a letter; unique ignoring case. Stored in app_metadata.username.
const USERNAME_RE = /^[A-Za-z][A-Za-z0-9_]{3,19}$/;
const RESERVED_USERNAMES = new Set(['admin', 'urcare', 'support', 'doctor', 'help', 'official', 'team', 'root', 'system']);
function usernameProblem(name: string): string | null {
  if (!USERNAME_RE.test(name)) return 'Use 4–20 letters, numbers or _, starting with a letter.';
  if (RESERVED_USERNAMES.has(name.toLowerCase()) || /^urcare/i.test(name)) return 'That username is reserved.';
  return null;
}

app.post('/api/username/check', requireUser(async (req, res, user) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Not available right now.' });
  const name = String(req.body?.username || '').trim().replace(/^@/, '');
  const problem = usernameProblem(name);
  if (problem) return res.json({ available: false, message: problem });
  const idx = await buildUserIndex(supabase);
  const owner = idx.byName.get(name.toLowerCase());
  res.json({ available: !owner || owner.id === user.id, message: owner && owner.id !== user.id ? 'That username is taken.' : null });
}));

app.post('/api/username/set', requireUser(async (req, res, user) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Not available right now.' });
  const name = String(req.body?.username || '').trim().replace(/^@/, '');
  const problem = usernameProblem(name);
  if (problem) return res.status(400).json({ error: problem });
  const idx = await buildUserIndex(supabase);
  const owner = idx.byName.get(name.toLowerCase());
  if (owner && owner.id !== user.id) return res.status(409).json({ error: 'That username is taken.' });
  await patchUserMeta(supabase, user.id, () => ({ username: name }));
  userIndexCache = null;
  res.json({ ok: true, username: name });
}));

async function getAuthUser(supabase: any, id: string): Promise<any | null> {
  const { data } = await supabase.auth.admin.getUserById(id);
  return data?.user || null;
}

/** Merges fields into a user's auth metadata (re-reading it first). */
async function patchUserMeta(supabase: any, id: string, patch: (meta: any) => Record<string, any>) {
  const u = await getAuthUser(supabase, id);
  if (!u) return null;
  const meta = u.app_metadata || {};
  const next = { ...meta, ...patch(meta) };
  await supabase.auth.admin.updateUserById(id, { app_metadata: next });
  return next;
}

async function publicPerson(supabase: any, u: any) {
  const { data: p } = await supabase.from('profiles').select('full_name').eq('user_id', u.id).maybeSingle();
  const meta = u.user_metadata || {};
  return {
    id: referralCodeFor(u.id),
    username: u.app_metadata?.username || null,
    name: p?.full_name || meta.full_name || meta.name || (u.email ? String(u.email).split('@')[0] : 'UrCare member'),
    avatar: meta.avatar_url || meta.picture || null,
  };
}

const todayKeyIST = () => new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);

app.get('/api/family', requireUser(async (req, res, user) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Not available right now.' });
  const me = await getAuthUser(supabase, user.id);
  const meta = me?.app_metadata || {};
  const members = Array.isArray(meta.family_members) ? meta.family_members : [];
  const requests = Array.isArray(meta.family_requests) ? meta.family_requests : [];
  const today = todayKeyIST();
  const memberRows = await Promise.all(members.map(async (m: any) => {
    const u = await getAuthUser(supabase, m.uid);
    if (!u) return null;
    const person = await publicPerson(supabase, u);
    const theirMeta = u.app_metadata || {};
    const shares = !!theirMeta.family_share_progress;
    const prog = theirMeta.progress_today;
    return {
      ...person,
      relation: m.relation,
      group: FAMILY_GROUP[m.relation] || 'family',
      addedAt: m.addedAt,
      sharesProgress: shares,
      progress: shares && prog?.date === today ? { pct: prog.pct, done: prog.done, total: prog.total } : null,
      status: shares && theirMeta.daily_status?.date === today ? theirMeta.daily_status.text : null,
      statusUpdates: shares && theirMeta.daily_status?.date === today ? (theirMeta.daily_status.updates || []) : [],
    };
  }));
  const myStatus = meta.daily_status?.date === today ? meta.daily_status.updates || [] : [];
  const requestRows = await Promise.all(requests.map(async (r: any) => {
    const u = await getAuthUser(supabase, r.from);
    return u ? { ...(await publicPerson(supabase, u)), relation: r.relation, at: r.at } : null;
  }));
  res.json({
    myId: referralCodeFor(user.id),
    username: meta.username || null,
    me: { ...(await publicPerson(supabase, me)), statusUpdates: myStatus },
    shareProgress: !!meta.family_share_progress,
    bonusPerPerson: FAMILY_BONUS_POINTS,
    members: memberRows.filter(Boolean),
    requests: requestRows.filter(Boolean),
    relations: FAMILY_RELATIONS,
  });
}));

app.post('/api/family/search', requireUser(async (req, res, user) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Not available right now.' });
  const query = String(req.body?.id || '').trim();
  const isId = /^UC[0-9A-F]{6}$/i.test(query);
  if (!isId && !/^@?[A-Za-z][A-Za-z0-9_]{3,19}$/.test(query)) return res.json({ found: false, message: 'Enter a @username or a UrCare ID like UC1A2B3C.' });
  const target = await userByCode(supabase, query);
  if (target?.id === user.id) return res.json({ found: false, message: 'That is you!' });
  if (!target) return res.json({ found: false, message: isId ? 'No member found with that UrCare ID.' : 'No member found with that username.' });
  const me = await getAuthUser(supabase, user.id);
  const already = (me?.app_metadata?.family_members || []).some((m: any) => m.uid === target.id);
  res.json({ found: true, already, person: await publicPerson(supabase, target) });
}));

app.post('/api/family/request', requireUser(async (req, res, user) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Not available right now.' });
  const relation = FAMILY_RELATIONS.includes(req.body?.relation) ? req.body.relation : 'other';
  const target = await userByCode(supabase, String(req.body?.id || ''));
  if (!target || target.id === user.id) return res.status(400).json({ error: 'Member not found.' });
  const me = await getAuthUser(supabase, user.id);
  if ((me?.app_metadata?.family_members || []).some((m: any) => m.uid === target.id)) return res.json({ ok: true, already: true });
  await patchUserMeta(supabase, target.id, (meta) => {
    const list = (Array.isArray(meta.family_requests) ? meta.family_requests : []).filter((r: any) => r.from !== user.id);
    return { family_requests: [...list, { from: user.id, relation, at: new Date().toISOString() }].slice(-30) };
  });
  const sender = await publicPerson(supabase, me);
  await createNotification(supabase, target.id, 'system', `${sender.name} wants to add you to their UrCare family`, 'Open Family & Friends to accept the request.', { kind: 'family_request', from: sender.id });
  res.json({ ok: true });
}));

app.post('/api/family/respond', requireUser(async (req, res, user) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Not available right now.' });
  const fromCode = String(req.body?.id || '').trim().toUpperCase();
  const accept = !!req.body?.accept;
  const myRelation = FAMILY_RELATIONS.includes(req.body?.relation) ? req.body.relation : 'other';
  const sender = await userByCode(supabase, fromCode);
  const me = await getAuthUser(supabase, user.id);
  const request = (me?.app_metadata?.family_requests || []).find((r: any) => sender && r.from === sender.id);
  if (!sender || !request) return res.status(400).json({ error: 'That request is no longer there.' });
  const now = new Date().toISOString();
  await patchUserMeta(supabase, user.id, (meta) => ({
    family_requests: (meta.family_requests || []).filter((r: any) => r.from !== sender.id),
    family_members: accept
      ? [...(meta.family_members || []).filter((m: any) => m.uid !== sender.id), { uid: sender.id, relation: myRelation, addedAt: now }]
      : meta.family_members || [],
  }));
  if (accept) {
    await patchUserMeta(supabase, sender.id, (meta) => {
      const bonus: string[] = Array.isArray(meta.family_bonus_ids) ? meta.family_bonus_ids : [];
      return {
        family_members: [...(meta.family_members || []).filter((m: any) => m.uid !== user.id), { uid: user.id, relation: request.relation, addedAt: now }],
        family_bonus_ids: bonus.includes(user.id) ? bonus : [...bonus, user.id],
      };
    });
    const accepter = await publicPerson(supabase, me);
    await createNotification(supabase, sender.id, 'system', `${accepter.name} joined your UrCare family`, `You earned ${FAMILY_BONUS_POINTS} points (₹${FAMILY_BONUS_POINTS} off in the pharmacy).`, { kind: 'family_accept', from: accepter.id });
  }
  res.json({ ok: true });
}));

app.post('/api/family/remove', requireUser(async (req, res, user) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Not available right now.' });
  const other = await userByCode(supabase, String(req.body?.id || ''));
  if (!other) return res.status(400).json({ error: 'Member not found.' });
  await patchUserMeta(supabase, user.id, (meta) => ({ family_members: (meta.family_members || []).filter((m: any) => m.uid !== other.id) }));
  await patchUserMeta(supabase, other.id, (meta) => ({ family_members: (meta.family_members || []).filter((m: any) => m.uid !== user.id) }));
  res.json({ ok: true });
}));

app.post('/api/family/settings', requireUser(async (req, res, user) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Not available right now.' });
  await patchUserMeta(supabase, user.id, () => ({ family_share_progress: !!req.body?.shareProgress }));
  res.json({ ok: true, shareProgress: !!req.body?.shareProgress });
}));

// ----------------------------------------------------------------------------
// FAMILY & FRIENDS — IN-APP CHAT AND VOICE CALLS. Only two people who are
// already linked (each other's app_metadata.family_members) can open a
// thread or start a call with each other — never a WhatsApp/SMS deep link,
// entirely inside the app. Calls are plain WebRTC signaled by polling one
// row (see supabase/patches.sql §23) — no separate realtime/signaling
// server, consistent with how the Care Team chat already polls.
// ----------------------------------------------------------------------------

/** True if `otherId` is in `userId`'s own family_members list — the same
 *  link both sides end up with on accept, so checking one side is enough. */
async function assertFamilyLinked(supabase: any, userId: string, otherId: string): Promise<boolean> {
  if (userId === otherId) return false;
  const me = await getAuthUser(supabase, userId);
  return (me?.app_metadata?.family_members || []).some((m: any) => m.uid === otherId);
}

app.post('/api/family/chat/open', requireUser(async (req, res, user) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Not available right now.' });
  const other = await userByCode(supabase, String(req.body?.id || ''));
  if (!other) return res.status(400).json({ error: 'Member not found.' });
  if (!(await assertFamilyLinked(supabase, user.id, other.id))) return res.status(403).json({ error: 'You can only chat with people in your Health Circle.' });
  const [a, b] = [user.id, other.id].sort();
  const { data: existing } = await supabase.from('family_chat_threads').select('id').eq('user_a', a).eq('user_b', b).maybeSingle();
  let threadId = existing?.id as string | undefined;
  if (!threadId) {
    const { data: created, error } = await supabase.from('family_chat_threads').insert({ user_a: a, user_b: b }).select('id').single();
    if (error) return res.status(500).json({ error: 'Could not open this chat.' });
    threadId = created.id;
  }
  res.json({ threadId, person: await publicPerson(supabase, other) });
}));

app.get('/api/family/chat/:threadId/messages', requireUser(async (req, res, user) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Not available right now.' });
  const { data: thread } = await supabase.from('family_chat_threads').select('*').eq('id', req.params.threadId).maybeSingle();
  if (!thread || (thread.user_a !== user.id && thread.user_b !== user.id)) return res.status(403).json({ error: 'Not your chat.' });
  const { data: rows, error } = await supabase.from('family_chat_messages').select('*').eq('thread_id', thread.id).order('created_at', { ascending: true }).limit(300);
  if (error) return res.status(500).json({ error: 'Could not load messages.' });
  res.json({ messages: (rows || []).map((m: any) => ({ id: m.id, body: m.body, senderId: m.sender_id, mine: m.sender_id === user.id, createdAt: m.created_at })) });
}));

app.post('/api/family/chat/:threadId/messages', requireUser(async (req, res, user) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Not available right now.' });
  const body = String(req.body?.body || '').trim().slice(0, 2000);
  if (!body) return res.status(400).json({ error: 'Message is empty.' });
  const { data: thread } = await supabase.from('family_chat_threads').select('*').eq('id', req.params.threadId).maybeSingle();
  if (!thread || (thread.user_a !== user.id && thread.user_b !== user.id)) return res.status(403).json({ error: 'Not your chat.' });
  const { data: message, error } = await supabase.from('family_chat_messages').insert({ thread_id: thread.id, sender_id: user.id, body }).select('*').single();
  if (error) return res.status(500).json({ error: 'Could not send message.' });
  await supabase.from('family_chat_threads').update({ last_message_at: new Date().toISOString() }).eq('id', thread.id);
  const otherId = thread.user_a === user.id ? thread.user_b : thread.user_a;
  const me = await getAuthUser(supabase, user.id);
  const sender = await publicPerson(supabase, me);
  await createNotification(supabase, otherId, 'chat', `${sender.name} sent you a message`, body.slice(0, 80));
  res.json({ message: { id: message.id, body: message.body, senderId: message.sender_id, mine: true, createdAt: message.created_at } });
}));

/** Rings this account has sent/received go stale fast — a call nobody
 *  answers in 45s should stop showing as "incoming" anywhere. */
const CALL_RING_TIMEOUT_MS = 45_000;

app.post('/api/family/call/start', requireUser(async (req, res, user) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Not available right now.' });
  const other = await userByCode(supabase, String(req.body?.id || ''));
  if (!other) return res.status(400).json({ error: 'Member not found.' });
  if (!(await assertFamilyLinked(supabase, user.id, other.id))) return res.status(403).json({ error: 'You can only call people in your Health Circle.' });
  const { data: call, error } = await supabase.from('family_calls').insert({ caller_id: user.id, callee_id: other.id }).select('id').single();
  if (error) return res.status(500).json({ error: 'Could not start the call.' });
  res.json({ callId: call.id, person: await publicPerson(supabase, other) });
}));

app.get('/api/family/call/incoming', requireUser(async (req, res, user) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Not available right now.' });
  const since = new Date(Date.now() - CALL_RING_TIMEOUT_MS).toISOString();
  const { data: call } = await supabase.from('family_calls').select('*').eq('callee_id', user.id).eq('status', 'ringing').gt('created_at', since).order('created_at', { ascending: false }).limit(1).maybeSingle();
  if (!call) return res.json({ call: null });
  const caller = await getAuthUser(supabase, call.caller_id);
  res.json({ call: { id: call.id, person: await publicPerson(supabase, caller) } });
}));

app.get('/api/family/call/:id', requireUser(async (req, res, user) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Not available right now.' });
  const { data: call } = await supabase.from('family_calls').select('*').eq('id', req.params.id).maybeSingle();
  if (!call || (call.caller_id !== user.id && call.callee_id !== user.id)) return res.status(403).json({ error: 'Not your call.' });
  // A ring nobody answered in time reads as ended from here on, both sides.
  const status = call.status === 'ringing' && Date.now() - new Date(call.created_at).getTime() > CALL_RING_TIMEOUT_MS ? 'ended' : call.status;
  res.json({
    status,
    isCaller: call.caller_id === user.id,
    offer: call.offer,
    answer: call.answer,
    candidates: call.caller_id === user.id ? call.callee_candidates : call.caller_candidates,
  });
}));

app.post('/api/family/call/:id/offer', requireUser(async (req, res, user) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Not available right now.' });
  const { data: call } = await supabase.from('family_calls').select('*').eq('id', req.params.id).maybeSingle();
  if (!call || call.caller_id !== user.id) return res.status(403).json({ error: 'Not your call.' });
  await supabase.from('family_calls').update({ offer: req.body?.offer, updated_at: new Date().toISOString() }).eq('id', call.id);
  res.json({ ok: true });
}));

app.post('/api/family/call/:id/accept', requireUser(async (req, res, user) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Not available right now.' });
  const { data: call } = await supabase.from('family_calls').select('*').eq('id', req.params.id).maybeSingle();
  if (!call || call.callee_id !== user.id) return res.status(403).json({ error: 'Not your call.' });
  await supabase.from('family_calls').update({ status: 'accepted', updated_at: new Date().toISOString() }).eq('id', call.id);
  res.json({ ok: true });
}));

app.post('/api/family/call/:id/answer', requireUser(async (req, res, user) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Not available right now.' });
  const { data: call } = await supabase.from('family_calls').select('*').eq('id', req.params.id).maybeSingle();
  if (!call || call.callee_id !== user.id) return res.status(403).json({ error: 'Not your call.' });
  await supabase.from('family_calls').update({ answer: req.body?.answer, updated_at: new Date().toISOString() }).eq('id', call.id);
  res.json({ ok: true });
}));

app.post('/api/family/call/:id/candidate', requireUser(async (req, res, user) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Not available right now.' });
  const { data: call } = await supabase.from('family_calls').select('*').eq('id', req.params.id).maybeSingle();
  if (!call || (call.caller_id !== user.id && call.callee_id !== user.id)) return res.status(403).json({ error: 'Not your call.' });
  const column = call.caller_id === user.id ? 'caller_candidates' : 'callee_candidates';
  const list = Array.isArray(call[column]) ? call[column] : [];
  await supabase.from('family_calls').update({ [column]: [...list, req.body?.candidate].slice(-60), updated_at: new Date().toISOString() }).eq('id', call.id);
  res.json({ ok: true });
}));

app.post('/api/family/call/:id/end', requireUser(async (req, res, user) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Not available right now.' });
  const { data: call } = await supabase.from('family_calls').select('*').eq('id', req.params.id).maybeSingle();
  if (!call || (call.caller_id !== user.id && call.callee_id !== user.id)) return res.status(403).json({ error: 'Not your call.' });
  const status = call.status === 'ringing' && call.callee_id === user.id ? 'declined' : 'ended';
  await supabase.from('family_calls').update({ status, updated_at: new Date().toISOString() }).eq('id', call.id);
  res.json({ ok: true });
}));

// Today's plan progress (sent by the app whenever a step is ticked). When the
// member shares progress, their family is notified at 50% and at 100%.
app.post('/api/progress/today', requireUser(async (req, res, user) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Not available right now.' });
  const done = Math.max(0, Math.floor(Number(req.body?.done) || 0));
  const total = Math.max(0, Math.floor(Number(req.body?.total) || 0));
  const pct = total ? Math.min(100, Math.round((done / total) * 100)) : 0;
  const date = todayKeyIST();
  const status = typeof req.body?.status === 'string' ? req.body.status.slice(0, 200) : null;
  let crossed: number[] = [];
  const meta = await patchUserMeta(supabase, user.id, (m) => {
    const prev = m.progress_today?.date === date ? m.progress_today : { notified: [] };
    crossed = [50, 100].filter((t) => pct >= t && !(prev.notified || []).includes(t));
    // The in-app status: a new update each time today's progress passes
    // 25 / 50 / 75 / 90 / 100%. Only today's updates are kept.
    const updates: any[] = m.daily_status?.date === date && Array.isArray(m.daily_status.updates) ? m.daily_status.updates : [];
    const lastStep = updates.length ? updates[updates.length - 1].step : 0;
    const step = [100, 90, 75, 50, 25].find((s) => pct >= s) || 0;
    const nextUpdates = step > lastStep ? [...updates, { step, pct, done, total, text: status || '', at: new Date().toISOString() }].slice(-6) : updates;
    return {
      progress_today: { date, done, total, pct, notified: [...(prev.notified || []), ...crossed] },
      daily_status: { date, text: status || m.daily_status?.text || '', updates: nextUpdates },
    };
  });
  if (meta?.family_share_progress && crossed.length) {
    const me = await getAuthUser(supabase, user.id);
    const person = await publicPerson(supabase, me);
    const top = Math.max(...crossed);
    for (const m of meta.family_members || []) {
      await createNotification(supabase, m.uid, 'system',
        top === 100 ? `🎉 ${person.name} completed today's health plan!` : `💪 ${person.name} is halfway through today's plan`,
        top === 100 ? 'Send them a cheer — 1% better every day.' : `${pct}% done so far today.`,
        { kind: 'family_progress', from: person.id, pct });
    }
  }
  res.json({ ok: true, pct });
}));

/** Points that can go on this cart: whole 50-point blocks, never more than what's left to pay. */
function pointsForCart(balance: number, payable: number): number {
  return Math.max(0, Math.min(Math.floor(balance / POINTS_BLOCK) * POINTS_BLOCK, Math.floor(payable / POINTS_BLOCK) * POINTS_BLOCK));
}

app.get('/api/referral/status', requireUser(async (req, res, user) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Not available right now.' });
  try { res.json(await referralSummary(supabase, user.id)); } catch { res.status(500).json({ error: 'Could not load your referrals.' }); }
}));

// A newly created account says whose link brought it here. Only accepted for
// accounts under 7 days old, once, and never for your own code.
app.post('/api/referral/claim', requireUser(async (req, res, user) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ ok: false });
  const code = String(req.body?.code || '').trim().toUpperCase();
  if (!/^UC[0-9A-F]{6}$/.test(code)) return res.json({ ok: false, reason: 'invalid' });
  const { data: got } = await supabase.auth.admin.getUserById(user.id);
  const authUser: any = got?.user;
  if (!authUser) return res.json({ ok: false });
  if (authUser.app_metadata?.referred_by) return res.json({ ok: false, reason: 'already' });
  if (code === referralCodeFor(user.id)) return res.json({ ok: false, reason: 'self' });
  if (Date.now() - new Date(authUser.created_at).getTime() > 7 * 24 * 3600 * 1000) return res.json({ ok: false, reason: 'too-old' });
  const { error } = await supabase.auth.admin.updateUserById(user.id, { app_metadata: { ...(authUser.app_metadata || {}), referred_by: code } });
  res.json({ ok: !error });
}));

// order_items.product_id is a uuid column, but store product ids are text
// ("prod_glucolow", pack lines "prod_cardiol__pack3"). Map each to a stable
// uuid; the readable name (with the pack) is kept in product_name.
function productIdToUuid(id: string): string {
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return id;
  const h = crypto.createHash('md5').update(`urcare-product:${id}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

app.post('/api/orders', requireUser(async (req, res, user) => {
  try {
    const { items = [], shippingAddress, total, couponCode, usePoints, transactionId, receiptImageUrl } = req.body;
    if (!isValidReceiptImage(receiptImageUrl)) {
      return res.status(400).json({ error: 'Please upload a screenshot of your payment to place the order.' });
    }
    const supabase = getSupabaseAdmin();
    if (!supabase) return res.status(503).json({ error: 'Database is not configured right now.' });

    // Price the order on the server — this is the amount the customer must pay.
    const priced = await priceStoreCart(supabase, items, couponCode);
    if ('error' in priced) return res.status(400).json({ error: priced.error });
    if (couponCode && !priced.coupon?.valid) return res.status(400).json({ error: priced.coupon?.message || 'This coupon could not be applied.' });
    // Referral points (₹1 each, in 50-point blocks) come off what's left to pay.
    let pointsUsed = 0;
    if (usePoints) {
      const { balance } = await referralSummary(supabase, user.id);
      pointsUsed = pointsForCart(balance, priced.subtotal - priced.discount);
      if (!pointsUsed) return res.status(400).json({ error: 'You do not have enough points to use on this order.' });
      priced.total -= pointsUsed;
    }
    if (Number(total) !== priced.total) {
      return res.status(409).json({ error: `Prices in your cart have changed — the correct total is ${formatInr(priced.total)}. Please go back to your cart and check out again.` });
    }

    const { data: profileRow } = await supabase.from('profiles').select('full_name, email').eq('user_id', user.id).maybeSingle();

    const { data: order, error: orderErr } = await supabase.from('orders').insert({
      user_id: user.id,
      customer_name: profileRow?.full_name || shippingAddress?.fullName || 'Member',
      customer_email: profileRow?.email || user.email,
      total_amount: priced.total,
      // The orders table has no pricing columns, so the breakdown (and any
      // coupon) is kept alongside the address.
      shipping_address: { ...(shippingAddress || {}), pricing: { subtotal: priced.subtotal, discount: priced.discount, deliveryFee: priced.deliveryFee, couponCode: priced.coupon?.valid ? priced.coupon.code : null, pointsUsed } },
      payment_status: ORDER_PAYMENT.pending,
      razorpay_payment_id: typeof transactionId === 'string' && transactionId.trim() ? transactionId.trim().slice(0, 64) : null,
      receipt_image_url: receiptImageUrl,
      receipt_uploaded_at: new Date().toISOString(),
      status: 'processing',
    }).select().single();
    if (orderErr) throw orderErr;

    {
      const orderItems = priced.lines.map((l) => ({
        order_id: order.id,
        product_id: productIdToUuid(l.id),
        quantity: l.quantity,
        price: l.unitPrice,
        product_name: l.name,
        product_image: l.image,
      }));
      const { error: itemsErr } = await supabase.from('order_items').insert(orderItems);
      if (itemsErr) console.warn('orders: could not save order items:', itemsErr.message);
    }

    await createNotification(supabase, user.id, 'order', 'Order received — verifying your payment', `Order #${order.id} will be confirmed once our team checks your payment screenshot.`, { orderId: order.id });
    await createActivityLog(supabase, user.id, 'created', 'order', `Placed an order — ${formatInr(priced.total)}`, 'Payment screenshot uploaded, awaiting verification', { orderId: order.id });
    res.json({ success: true, order, message: 'Order received! It will be confirmed after we verify your payment.' });
  } catch (e: any) {
    console.error('Order creation failed:', e);
    res.status(500).json({ error: e.message });
  }
}));

// Re-upload a payment screenshot for an order the caller owns — used when an
// admin rejected the first one. Puts the order back into the verification
// queue. Customers can never mark their own payment as verified.
app.patch('/api/orders/:id', requireUser(async (req, res, user) => {
  try {
    const supabase = getSupabaseAdmin();
    if (!supabase) return res.status(503).json({ error: 'Database is not configured right now.' });

    const { data: existing } = await supabase.from('orders').select('user_id, payment_status').eq('id', req.params.id).maybeSingle();
    if (!existing || existing.user_id !== user.id) {
      return res.status(404).json({ error: 'Order not found.' });
    }
    if (existing.payment_status === ORDER_PAYMENT.verified) {
      return res.status(400).json({ error: 'This payment is already verified.' });
    }

    const { transactionId, receiptImageUrl } = req.body;
    if (!isValidReceiptImage(receiptImageUrl)) {
      return res.status(400).json({ error: 'Please upload a screenshot of your payment.' });
    }
    const patch: Record<string, any> = {
      receipt_image_url: receiptImageUrl,
      receipt_uploaded_at: new Date().toISOString(),
      payment_status: ORDER_PAYMENT.pending,
      status: 'processing',
      updated_at: new Date().toISOString(),
    };
    if (typeof transactionId === 'string' && transactionId.trim()) patch.razorpay_payment_id = transactionId.trim().slice(0, 64);

    const { data, error } = await supabase.from('orders').update(patch).eq('id', req.params.id).select().single();
    if (error) throw error;
    await createNotification(supabase, user.id, 'order', 'Payment screenshot uploaded', `Order #${req.params.id} — awaiting verification.`, { orderId: req.params.id });
    await createActivityLog(supabase, user.id, 'uploaded', 'order', 'Uploaded payment screenshot', `Order #${req.params.id}`, { orderId: req.params.id });
    res.json({ success: true, order: data });
  } catch (e: any) {
    console.error('Order update failed:', e);
    res.status(500).json({ error: e.message });
  }
}));

// ----------------------------------------------------------------------------
// RAZORPAY CHECKOUT (cards, UPI, netbanking, wallets) for store products —
// physical goods only, never the app-unlock product. The flow:
//   1. POST /api/payments/razorpay/order prices the cart on the server, creates
//      a Razorpay order for that exact amount and keeps the cart in
//      razorpay_orders (status 'created'). No store order exists yet.
//   2. The app opens Razorpay Checkout. When the customer pays, it sends the
//      payment id + signature to POST /api/payments/razorpay/verify.
//   3. The server checks the signature and the payment itself with Razorpay,
//      then creates the store order already paid ('completed' / 'confirmed').
// The webhook does step 3 too, so an order is still created if the app is
// closed right after paying. Whichever arrives first creates it; the other
// sees it already done.
// Env: RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET, optional RAZORPAY_WEBHOOK_SECRET.
// ----------------------------------------------------------------------------
const RAZORPAY_KEY_ID = (process.env.RAZORPAY_KEY_ID || '').trim();
const RAZORPAY_KEY_SECRET = (process.env.RAZORPAY_KEY_SECRET || '').trim();
const RAZORPAY_WEBHOOK_SECRET = (process.env.RAZORPAY_WEBHOOK_SECRET || '').trim();
const razorpayEnabled = () => !!(RAZORPAY_KEY_ID && RAZORPAY_KEY_SECRET);

async function razorpayApi(method: 'GET' | 'POST', pathName: string, body?: any): Promise<any> {
  const res = await fetch(`https://api.razorpay.com/v1${pathName}`, {
    method,
    headers: {
      Authorization: `Basic ${Buffer.from(`${RAZORPAY_KEY_ID}:${RAZORPAY_KEY_SECRET}`).toString('base64')}`,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json?.error?.description || `Razorpay error ${res.status}`);
  return json;
}

function safeEqualHex(a: string, b: string): boolean {
  const x = Buffer.from(String(a)); const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

app.get('/api/payments/razorpay/config', (_req, res) => {
  res.json({ enabled: razorpayEnabled(), keyId: razorpayEnabled() ? RAZORPAY_KEY_ID : null });
});

app.post('/api/payments/razorpay/order', requireUser(async (req, res, user) => {
  if (!razorpayEnabled()) return res.status(503).json({ error: 'Online payment is not available right now. Please pay by UPI QR.' });
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Database is not configured right now.' });
  try {
    const { items = [], shippingAddress, total, couponCode, usePoints } = req.body || {};
    const addr = shippingAddress || {};
    if (!addr.fullName || !addr.phone || !addr.streetAddress || !addr.city || !addr.pincode) {
      return res.status(400).json({ error: 'Please fill in your delivery address first.' });
    }
    const priced = await priceStoreCart(supabase, items, couponCode);
    if ('error' in priced) return res.status(400).json({ error: priced.error });
    if (priced.lines.some((l) => l.productId === APP_ACCESS_PRODUCT_ID)) return res.status(400).json({ error: 'This item cannot be bought here.' });
    if (couponCode && !priced.coupon?.valid) return res.status(400).json({ error: priced.coupon?.message || 'This coupon could not be applied.' });
    let pointsUsed = 0;
    if (usePoints) {
      const { balance } = await referralSummary(supabase, user.id);
      pointsUsed = pointsForCart(balance, priced.subtotal - priced.discount);
      if (!pointsUsed) return res.status(400).json({ error: 'You do not have enough points to use on this order.' });
      priced.total -= pointsUsed;
    }
    if (Number(total) !== priced.total) {
      return res.status(409).json({ error: `Prices in your cart have changed — the correct total is ${formatInr(priced.total)}. Please go back to your cart and check out again.` });
    }
    if (priced.total < 1) return res.status(400).json({ error: 'Nothing to pay on this order.' });

    const amount = Math.round(priced.total * 100);
    const rzpOrder = await razorpayApi('POST', '/orders', {
      amount, currency: 'INR', receipt: `urc_${Date.now().toString(36)}`,
      notes: { user_id: user.id, source: 'urcare_store' },
    });
    const checkout = {
      lines: priced.lines,
      shippingAddress: addr,
      pricing: { subtotal: priced.subtotal, discount: priced.discount, deliveryFee: priced.deliveryFee, couponCode: priced.coupon?.valid ? priced.coupon.code : null, pointsUsed },
      total: priced.total,
    };
    const { error: saveErr } = await supabase.from('razorpay_orders').insert({
      user_id: user.id, razorpay_order_id: rzpOrder.id, amount, currency: 'INR', status: 'created', raw_response: { checkout },
    });
    if (saveErr) throw saveErr;

    const { data: profileRow } = await supabase.from('profiles').select('full_name, email').eq('user_id', user.id).maybeSingle();
    res.json({
      keyId: RAZORPAY_KEY_ID, razorpayOrderId: rzpOrder.id, amount, currency: 'INR',
      prefill: { name: addr.fullName || profileRow?.full_name || '', email: profileRow?.email || user.email || '', contact: String(addr.phone || '') },
    });
  } catch (e: any) {
    console.error('Razorpay order failed:', e);
    res.status(500).json({ error: 'Could not start the payment. Please try again.' });
  }
}));

/**
 * Turns a paid Razorpay order into a store order (once). Checks the payment
 * with Razorpay itself (status, order, amount) and captures it if it was only
 * authorised. Returns the store order id.
 */
async function finalizeRazorpayOrder(supabase: any, razorpayOrderId: string, paymentId: string): Promise<{ orderId?: string; error?: string; status?: number }> {
  const { data: row } = await supabase.from('razorpay_orders').select('*').eq('razorpay_order_id', razorpayOrderId).maybeSingle();
  if (!row) return { error: 'Payment not found.', status: 404 };
  if (row.raw_response?.orderId) return { orderId: row.raw_response.orderId };

  let payment = await razorpayApi('GET', `/payments/${encodeURIComponent(paymentId)}`);
  if (payment.order_id !== razorpayOrderId || Number(payment.amount) !== Number(row.amount)) {
    return { error: 'This payment does not match your order. Please contact support.', status: 400 };
  }
  if (payment.status === 'authorized') {
    payment = await razorpayApi('POST', `/payments/${encodeURIComponent(paymentId)}/capture`, { amount: row.amount, currency: row.currency || 'INR' });
  }
  if (payment.status !== 'captured') return { error: 'The payment has not gone through yet.', status: 402 };

  // Claim the row so the app callback and the webhook never both create an order.
  const { data: claimed } = await supabase.from('razorpay_orders')
    .update({ status: 'paid', razorpay_payment_id: paymentId })
    .eq('razorpay_order_id', razorpayOrderId).eq('status', 'created').select('id');
  if (!claimed?.length) {
    for (let i = 0; i < 10; i++) {
      const { data: again } = await supabase.from('razorpay_orders').select('raw_response').eq('razorpay_order_id', razorpayOrderId).maybeSingle();
      if (again?.raw_response?.orderId) return { orderId: again.raw_response.orderId };
      await new Promise((r) => setTimeout(r, 500));
    }
    return { error: 'Your payment is received and the order is being created. Please check My Orders in a minute.', status: 202 };
  }

  const checkout = row.raw_response?.checkout || {};
  const { data: profileRow } = await supabase.from('profiles').select('full_name, email').eq('user_id', row.user_id).maybeSingle();
  const now = new Date().toISOString();
  const { data: order, error: orderErr } = await supabase.from('orders').insert({
    user_id: row.user_id,
    customer_name: profileRow?.full_name || checkout.shippingAddress?.fullName || 'Member',
    customer_email: profileRow?.email || payment.email || null,
    total_amount: checkout.total ?? row.amount / 100,
    shipping_address: { ...(checkout.shippingAddress || {}), pricing: checkout.pricing || {}, payment: { method: 'razorpay', via: payment.method || null } },
    payment_status: ORDER_PAYMENT.verified,
    razorpay_order_id: razorpayOrderId,
    razorpay_payment_id: paymentId,
    status: 'confirmed',
    updated_at: now,
  }).select().single();
  if (orderErr) {
    await supabase.from('razorpay_orders').update({ status: 'created' }).eq('razorpay_order_id', razorpayOrderId);
    throw orderErr;
  }
  const lines: PricedLine[] = Array.isArray(checkout.lines) ? checkout.lines : [];
  if (lines.length) {
    const { error: itemsErr } = await supabase.from('order_items').insert(lines.map((l) => ({
      order_id: order.id, product_id: productIdToUuid(l.id), quantity: l.quantity, price: l.unitPrice, product_name: l.name, product_image: l.image,
    })));
    if (itemsErr) console.warn('razorpay: could not save order items:', itemsErr.message);
  }
  await supabase.from('razorpay_orders').update({ raw_response: { ...(row.raw_response || {}), orderId: order.id, method: payment.method || null } }).eq('razorpay_order_id', razorpayOrderId);
  await createNotification(supabase, row.user_id, 'order', 'Payment received — order confirmed', `Order #${order.id} is confirmed. We will let you know when it ships.`, { orderId: order.id });
  await createActivityLog(supabase, row.user_id, 'created', 'order', `Placed an order — ${formatInr(order.total_amount)}`, 'Paid online (Razorpay)', { orderId: order.id });
  return { orderId: order.id };
}

app.post('/api/payments/razorpay/verify', requireUser(async (req, res, user) => {
  if (!razorpayEnabled()) return res.status(503).json({ error: 'Online payment is not available right now.' });
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Database is not configured right now.' });
  const { razorpay_order_id: rzpOrderId, razorpay_payment_id: paymentId, razorpay_signature: signature } = req.body || {};
  if (!rzpOrderId || !paymentId || !signature) return res.status(400).json({ error: 'Payment details are missing.' });
  const expected = crypto.createHmac('sha256', RAZORPAY_KEY_SECRET).update(`${rzpOrderId}|${paymentId}`).digest('hex');
  if (!safeEqualHex(expected, signature)) return res.status(400).json({ error: 'The payment could not be verified. If money was deducted, it will be refunded automatically.' });
  const { data: row } = await supabase.from('razorpay_orders').select('user_id').eq('razorpay_order_id', rzpOrderId).maybeSingle();
  if (!row || row.user_id !== user.id) return res.status(404).json({ error: 'Payment not found.' });
  try {
    const result = await finalizeRazorpayOrder(supabase, rzpOrderId, paymentId);
    if (result.error) return res.status(result.status || 400).json({ error: result.error });
    const { data: order } = await supabase.from('orders').select('*, order_items(*)').eq('id', result.orderId).maybeSingle();
    res.json({ success: true, order });
  } catch (e: any) {
    console.error('Razorpay verify failed:', e);
    res.status(500).json({ error: 'Your payment is received, but the order could not be saved. Please contact support with your payment id.' });
  }
}));

// Razorpay → server, for payments whose app callback never arrived. Set the
// webhook in Razorpay Dashboard → Settings → Webhooks to
// https://<server>/api/payments/razorpay/webhook with the events
// payment.captured and order.paid, and put its secret in RAZORPAY_WEBHOOK_SECRET.
app.post('/api/payments/razorpay/webhook', async (req, res) => {
  if (!razorpayEnabled() || !RAZORPAY_WEBHOOK_SECRET) return res.status(503).end();
  const raw: Buffer | undefined = (req as any).rawBody;
  const sig = String(req.headers['x-razorpay-signature'] || '');
  const expected = raw ? crypto.createHmac('sha256', RAZORPAY_WEBHOOK_SECRET).update(raw).digest('hex') : '';
  if (!raw || !safeEqualHex(expected, sig)) return res.status(400).end();
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).end();
  const payment = req.body?.payload?.payment?.entity;
  if (['payment.captured', 'order.paid'].includes(req.body?.event) && payment?.order_id && payment?.id) {
    try { if (!(await masterApi.finalizePlanPayment(payment.order_id, payment.id))) await finalizeRazorpayOrder(supabase, payment.order_id, payment.id); }
    catch (e: any) { console.error('Razorpay webhook failed:', e); return res.status(500).end(); }
  }
  res.json({ ok: true });
});

// ----------------------------------------------------------------------------
// NOTIFICATIONS — real `notifications` rows only (see createNotification
// above for where they're actually written: a prescription issued, a report
// reviewed, an order's status/payment changed, a report/plan uploaded). These
// endpoints only ever read/update the caller's own rows, scoped by user.id
// server-side (the service-role client bypasses RLS, so this filter IS the
// access control here, not just belt-and-suspenders).
// ----------------------------------------------------------------------------
app.get('/api/notifications', requireUser(async (req, res, user) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Database is not configured right now.' });
  const { data, error } = await supabase
    .from('notifications')
    .select('*')
    .eq('user_id', user.id)
    .order('created_at', { ascending: false })
    .limit(50);
  if (error) return res.status(500).json({ error: error.message });
  res.json({ notifications: data || [] });
}));

app.post('/api/notifications/:id/read', requireUser(async (req, res, user) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Database is not configured right now.' });
  const { error } = await supabase.from('notifications').update({ read: true }).eq('id', req.params.id).eq('user_id', user.id);
  if (error) return res.status(500).json({ error: error.message });
  res.json({ success: true });
}));

app.post('/api/notifications/read-all', requireUser(async (req, res, user) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Database is not configured right now.' });
  const { error } = await supabase.from('notifications').update({ read: true }).eq('user_id', user.id).eq('read', false);
  if (error) return res.status(500).json({ error: error.message });
  res.json({ success: true });
}));

// The client detects "the next plan step starts in <=5 minutes" itself (it
// already has the day's real timeline) and calls this to actually write the
// reminder — this endpoint's only job is turning that into one real
// notification, once, per section per day. `dedupeKey` is a stable id the
// client derives from the section + date; a second call with the same key
// (a re-render, a second tab, whatever) is a no-op rather than a duplicate
// notification.
// Is Firebase push set up on this server? (the app only registers when it is)
app.get('/api/push/config', (_req, res) => { res.json({ enabled: !!firebaseServiceAccount() }); });

// A phone's FCM token, kept in the user's app_metadata (latest 5 devices).
app.post('/api/push/register', requireUser(async (req, res, user) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Not available right now.' });
  const token = String(req.body?.token || '').trim();
  if (token.length < 20 || token.length > 4096) return res.status(400).json({ error: 'Invalid token.' });
  const { data: got } = await supabase.auth.admin.getUserById(user.id);
  const meta = got?.user?.app_metadata || {};
  const tokens: string[] = Array.isArray(meta.push_tokens) ? meta.push_tokens : [];
  const next = [...tokens.filter((t) => t !== token), token].slice(-5);
  await supabase.auth.admin.updateUserById(user.id, { app_metadata: { ...meta, push_tokens: next } });
  res.json({ ok: true });
}));

app.post('/api/notifications/reminder', requireUser(async (req, res, user) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Database is not configured right now.' });
  const { title, body, dedupeKey } = req.body as { title?: string; body?: string; dedupeKey?: string };
  if (!title || !dedupeKey) return res.status(400).json({ error: 'title and dedupeKey are required.' });

  const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const { data: existing } = await supabase
    .from('notifications')
    .select('id')
    .eq('user_id', user.id)
    .eq('type', 'plan')
    .gte('created_at', since)
    .contains('data', { dedupeKey })
    .maybeSingle();
  if (existing) return res.json({ success: true, deduped: true });

  await createNotification(supabase, user.id, 'plan', title, body, { dedupeKey });
  res.json({ success: true });
}));

// ----------------------------------------------------------------------------
// CARE TEAM CHAT — one support-style thread per user with the admin/doctor
// team (see chat_threads/chat_messages/chat_follow_ups in
// supabase/patches.sql). Every write goes through the server so it's the
// one place that also keeps each thread's unread flags and a real
// notification consistent — never something the client computes itself.
// ----------------------------------------------------------------------------

async function getOrCreateChatThread(supabase: SupabaseClient, userId: string) {
  const { data: existing } = await supabase.from('chat_threads').select('*').eq('user_id', userId).maybeSingle();
  if (existing) return existing;
  const { data: created, error } = await supabase.from('chat_threads').insert({ user_id: userId }).select().single();
  if (error) throw error;
  return created;
}

// Ephemeral "is someone typing" state, in-memory (never persisted — there's
// nothing to keep once it's stale). Keyed by thread id, one timestamp per
// side. A side counts as "typing" only within TYPING_TTL_MS of its last
// ping, so a client that stops typing (or just closes the tab) clears
// itself out automatically instead of needing an explicit "stopped typing"
// call.
const chatTypingState = new Map<string, { user?: number; admin?: number }>();
const TYPING_TTL_MS = 4000;

function pingTyping(threadId: string, side: 'user' | 'admin') {
  const entry = chatTypingState.get(threadId) || {};
  entry[side] = Date.now();
  chatTypingState.set(threadId, entry);
}

function isTyping(threadId: string, side: 'user' | 'admin'): boolean {
  const at = chatTypingState.get(threadId)?.[side];
  return !!at && Date.now() - at < TYPING_TTL_MS;
}

// Telegram alert to the medical team when a member writes in the care-team
// chat. Off until TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID are set. It only
// says that a message is waiting: no name, contact or message text leaves
// the app. At most one alert per chat every 10 minutes.
const TEAM_ALERT_GAP_MS = 10 * 60 * 1000;
const lastTeamAlertAt = new Map<string, number>();
async function alertTeamOfChatMessage(threadId: string): Promise<void> {
  const token = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
  const chatId = (process.env.TELEGRAM_CHAT_ID || '').trim();
  if (!token || !chatId) return;
  const previous = lastTeamAlertAt.get(threadId) || 0;
  if (Date.now() - previous < TEAM_ALERT_GAP_MS) return;
  lastTeamAlertAt.set(threadId, Date.now());
  try {
    const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text: '💬 UrCare: a member sent a new message. Open the admin panel → Messages to reply.' }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
  } catch (err: any) {
    lastTeamAlertAt.delete(threadId); // let the next message try again
    // Name only: a fetch error can carry the URL, which holds the bot token.
    console.warn('Telegram team alert failed:', /^HTTP \d+$/.test(err?.message) ? err.message : err?.name || 'error');
  }
}

app.get('/api/chat/thread', requireUser(async (req, res, user) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Database is not configured right now.' });
  try {
    const thread = await getOrCreateChatThread(supabase, user.id);
    const { data: messages, error } = await supabase
      .from('chat_messages').select('*').eq('thread_id', thread.id).order('created_at', { ascending: true }).limit(300);
    if (error) return res.status(500).json({ error: error.message });
    if (thread.unread_by_user) {
      await supabase.from('chat_threads').update({ unread_by_user: false }).eq('id', thread.id);
    }
    res.json({ thread, messages: messages || [], otherTyping: isTyping(thread.id, 'admin') });
  } catch (error: any) {
    res.status(500).json({ error: error.message || 'Could not load your chat.' });
  }
}));

app.post('/api/chat/typing', requireUser(async (req, res, user) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Database is not configured right now.' });
  try {
    const thread = await getOrCreateChatThread(supabase, user.id);
    pingTyping(thread.id, 'user');
    res.json({ success: true });
  } catch {
    res.json({ success: true }); // best-effort — never worth surfacing an error for this
  }
}));

app.post('/api/chat/messages', requireUser(async (req, res, user) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Database is not configured right now.' });
  const { body, fileUrl, fileName, fileType } = req.body as { body?: string; fileUrl?: string; fileName?: string; fileType?: string };
  if (!body?.trim() && !fileUrl) return res.status(400).json({ error: 'A message or a file is required.' });
  try {
    const thread = await getOrCreateChatThread(supabase, user.id);
    const { data: message, error } = await supabase.from('chat_messages').insert({
      thread_id: thread.id,
      user_id: user.id,
      sender_type: 'user',
      sender_name: user.email,
      body: body?.trim() || null,
      file_url: fileUrl || null,
      file_name: fileName || null,
      file_type: fileType || null,
    }).select().single();
    if (error) return res.status(500).json({ error: error.message });
    await supabase.from('chat_threads').update({
      last_message_at: new Date().toISOString(),
      last_message_preview: body?.trim()?.slice(0, 140) || (fileName ? `📎 ${fileName}` : 'Attachment'),
      unread_by_admin: true,
      unread_by_user: false,
    }).eq('id', thread.id);
    void alertTeamOfChatMessage(thread.id);
    res.json({ success: true, message });
  } catch (error: any) {
    res.status(500).json({ error: error.message || 'Could not send this message.' });
  }
}));

app.post('/api/chat/mark-read', requireUser(async (req, res, user) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Database is not configured right now.' });
  await supabase.from('chat_threads').update({ unread_by_user: false }).eq('user_id', user.id);
  res.json({ success: true });
}));

// ---- Admin side ----

app.get('/api/admin/chat/threads', requireAdmin(async (req, res) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Database is not configured right now.' });
  const { data: threads, error } = await supabase.from('chat_threads').select('*').order('last_message_at', { ascending: false });
  if (error) return res.status(500).json({ error: error.message });
  const userIds = (threads || []).map((t: any) => t.user_id);
  // profiles has no phone column (selecting one failed the whole query and
  // every patient showed as "Unknown") — the phone lives in
  // health_profiles.extra_data (see upsertProfile).
  const [{ data: profiles }, { data: healthProfiles }] = userIds.length
    ? await Promise.all([
        supabase.from('profiles').select('user_id, full_name, email').in('user_id', userIds),
        supabase.from('health_profiles').select('user_id, extra_data').in('user_id', userIds),
      ])
    : [{ data: [] as any[] }, { data: [] as any[] }];
  const profileById = new Map((profiles || []).map((p: any) => [p.user_id, p]));
  const phoneById = new Map((healthProfiles || []).map((h: any) => [h.user_id, h.extra_data?.phone]));
  // Some accounts never set a profile name — fall back to the sign-in email
  // / name from auth so nobody shows up as "Unknown".
  const missing = userIds.filter((id: string) => !profileById.get(id)?.full_name && !profileById.get(id)?.email);
  const authById = new Map<string, { email?: string; name?: string }>();
  for (const id of missing) {
    const { data } = await supabase.auth.admin.getUserById(id);
    if (data?.user) authById.set(id, { email: data.user.email, name: data.user.user_metadata?.full_name || data.user.user_metadata?.name });
  }
  res.json({
    threads: (threads || []).map((t: any) => ({
      ...t,
      user_name: profileById.get(t.user_id)?.full_name || authById.get(t.user_id)?.name,
      user_email: profileById.get(t.user_id)?.email || authById.get(t.user_id)?.email,
      user_phone: phoneById.get(t.user_id),
    })),
  });
}));

app.get('/api/admin/chat/threads/:userId/messages', requireAdmin(async (req, res) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Database is not configured right now.' });
  try {
    const thread = await getOrCreateChatThread(supabase, req.params.userId);
    const { data: messages, error } = await supabase
      .from('chat_messages').select('*').eq('thread_id', thread.id).order('created_at', { ascending: true }).limit(300);
    if (error) return res.status(500).json({ error: error.message });
    if (thread.unread_by_admin) {
      await supabase.from('chat_threads').update({ unread_by_admin: false }).eq('id', thread.id);
    }
    res.json({ thread, messages: messages || [], otherTyping: isTyping(thread.id, 'user') });
  } catch (error: any) {
    res.status(500).json({ error: error.message || 'Could not load this chat.' });
  }
}));

app.post('/api/admin/chat/typing', requireAdmin(async (req, res) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Database is not configured right now.' });
  const { userId } = req.body as { userId?: string };
  if (!userId) return res.status(400).json({ error: 'A user is required.' });
  try {
    const thread = await getOrCreateChatThread(supabase, userId);
    pingTyping(thread.id, 'admin');
    res.json({ success: true });
  } catch {
    res.json({ success: true });
  }
}));

app.post('/api/admin/chat/messages', requireAdmin(async (req, res) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Database is not configured right now.' });
  const { userId, body, fileUrl, fileName, fileType } = req.body as {
    userId?: string; body?: string; fileUrl?: string; fileName?: string; fileType?: string;
  };
  if (!userId) return res.status(400).json({ error: 'A user is required.' });
  if (!body?.trim() && !fileUrl) return res.status(400).json({ error: 'A message or a file is required.' });
  try {
    const thread = await getOrCreateChatThread(supabase, userId);
    const { data: message, error } = await supabase.from('chat_messages').insert({
      thread_id: thread.id,
      user_id: userId,
      sender_type: 'admin',
      // Always the same brand — never the individual admin's own email/name,
      // regardless of who on the team actually typed the reply.
      sender_name: 'UrCare Health Team',
      body: body?.trim() || null,
      file_url: fileUrl || null,
      file_name: fileName || null,
      file_type: fileType || null,
    }).select().single();
    if (error) return res.status(500).json({ error: error.message });
    await supabase.from('chat_threads').update({
      last_message_at: new Date().toISOString(),
      last_message_preview: body?.trim()?.slice(0, 140) || (fileName ? `📎 ${fileName}` : 'Attachment'),
      unread_by_user: true,
      unread_by_admin: false,
    }).eq('id', thread.id);
    await createNotification(supabase, userId, 'chat', 'New message from your care team', body?.trim()?.slice(0, 140) || 'Sent an attachment', { threadId: thread.id });
    res.json({ success: true, message });
  } catch (error: any) {
    res.status(500).json({ error: error.message || 'Could not send this message.' });
  }
}));

app.post('/api/admin/chat/mark-read', requireAdmin(async (req, res) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Database is not configured right now.' });
  const { userId } = req.body as { userId?: string };
  if (!userId) return res.status(400).json({ error: 'A user is required.' });
  await supabase.from('chat_threads').update({ unread_by_admin: false }).eq('user_id', userId);
  res.json({ success: true });
}));

app.get('/api/admin/chat/follow-ups/:userId', requireAdmin(async (req, res) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Database is not configured right now.' });
  const { data, error } = await supabase
    .from('chat_follow_ups').select('*').eq('user_id', req.params.userId).order('scheduled_for', { ascending: true });
  if (error) return res.status(500).json({ error: error.message });
  res.json({ followUps: data || [] });
}));

app.post('/api/admin/chat/follow-ups', requireAdmin(async (req, res) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Database is not configured right now.' });
  const { userId, scheduledFor, message, createdBy } = req.body as {
    userId?: string; scheduledFor?: string; message?: string; createdBy?: string;
  };
  if (!userId || !scheduledFor || !message?.trim()) return res.status(400).json({ error: 'A user, time, and message are required.' });
  const { data, error } = await supabase.from('chat_follow_ups').insert({
    user_id: userId, scheduled_for: scheduledFor, message: message.trim(), created_by: createdBy || 'admin',
  }).select().single();
  if (error) return res.status(500).json({ error: error.message });
  res.json({ success: true, followUp: data });
}));

app.delete('/api/admin/chat/follow-ups/:id', requireAdmin(async (req, res) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Database is not configured right now.' });
  const { error } = await supabase.from('chat_follow_ups').delete().eq('id', req.params.id).eq('sent', false);
  if (error) return res.status(500).json({ error: error.message });
  res.json({ success: true });
}));

// Sweeps due, unsent follow-ups every minute and actually sends them as a
// real chat message + notification — this is what makes an admin-scheduled
// follow-up "automatic" instead of something they have to remember to come
// back and send by hand.
async function sendDueChatFollowUps() {
  const supabase = getSupabaseAdmin();
  if (!supabase) return;
  try {
    const { data: due } = await supabase
      .from('chat_follow_ups').select('*').eq('sent', false).lte('scheduled_for', new Date().toISOString()).limit(50);
    for (const followUp of due || []) {
      try {
        const thread = await getOrCreateChatThread(supabase, followUp.user_id);
        await supabase.from('chat_messages').insert({
          thread_id: thread.id,
          user_id: followUp.user_id,
          sender_type: 'admin',
          sender_name: 'UrCare Health Team',
          body: followUp.message,
        });
        await supabase.from('chat_threads').update({
          last_message_at: new Date().toISOString(),
          last_message_preview: followUp.message.slice(0, 140),
          unread_by_user: true,
        }).eq('id', thread.id);
        await createNotification(supabase, followUp.user_id, 'chat', 'A follow-up from your care team', followUp.message.slice(0, 140), { threadId: thread.id, followUpId: followUp.id });
        await supabase.from('chat_follow_ups').update({ sent: true }).eq('id', followUp.id);
      } catch (err) {
        console.error('Could not send scheduled follow-up', followUp.id, err);
      }
    }
  } catch (err) {
    console.error('Error sweeping chat follow-ups:', err);
  }
}
setInterval(sendDueChatFollowUps, 60_000);

// ----------------------------------------------------------------------------
// CONSULTATION QUEUE — a real clinic-style token queue, one counter per
// calendar day (see consultation_queue in supabase/patches.sql).
// ----------------------------------------------------------------------------

/** Today's date as the server sees it, UTC — same convention as
 *  toUtcDayNumber above, so "today" never silently depends on the server
 *  process's own local timezone. */
function todayDateKey(): string {
  return new Date().toISOString().slice(0, 10);
}

/** Assigns the next token for today and inserts the row — retried a few
 *  times on a unique-index collision (two people joining in the same
 *  instant), since the next-number read and the insert aren't one atomic
 *  step. Each retry re-reads the current max, so it always converges. */
async function joinQueueWithRetry(supabase: SupabaseClient, userId: string, queueDate: string, reason: string | null) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const { data: existingMax } = await supabase
      .from('consultation_queue').select('token_number').eq('queue_date', queueDate).order('token_number', { ascending: false }).limit(1).maybeSingle();
    const nextToken = (existingMax?.token_number || 0) + 1;
    const { data, error } = await supabase.from('consultation_queue').insert({
      user_id: userId, queue_date: queueDate, token_number: nextToken, status: 'waiting', reason,
    }).select().single();
    if (!error) return data;
    // 23505 = unique_violation — someone else took that token number first; retry.
    if (error.code !== '23505') throw error;
  }
  throw new Error('Could not assign a queue token right now — please try again.');
}

async function queuePosition(supabase: SupabaseClient, queueDate: string, tokenNumber: number): Promise<number> {
  const { count } = await supabase
    .from('consultation_queue').select('*', { count: 'exact', head: true })
    .eq('queue_date', queueDate).eq('status', 'waiting').lt('token_number', tokenNumber);
  return count || 0;
}

app.post('/api/queue/join', requireUser(async (req, res, user) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Database is not configured right now.' });
  const { reason } = req.body as { reason?: string };
  const queueDate = todayDateKey();
  try {
    const { data: active } = await supabase
      .from('consultation_queue').select('*').eq('user_id', user.id).eq('queue_date', queueDate)
      .in('status', ['waiting', 'in_progress']).maybeSingle();

    let entry = active;
    if (!entry) {
      // Rejoining after cancelling earlier today shouldn't hand out a brand
      // new (higher) token — that made the number climb every time the
      // SAME person cancelled and rejoined, even with nobody else in the
      // queue. Revive their own cancelled token instead of burning a new
      // one. A 'completed' entry is left alone (that was a real finished
      // visit) — only 'cancelled' is eligible to come back to life.
      const { data: cancelled } = await supabase
        .from('consultation_queue').select('*').eq('user_id', user.id).eq('queue_date', queueDate)
        .eq('status', 'cancelled').order('token_number', { ascending: true }).limit(1).maybeSingle();
      if (cancelled) {
        const { data: revived, error } = await supabase
          .from('consultation_queue').update({ status: 'waiting', reason: reason?.trim() || cancelled.reason, requested_at: new Date().toISOString() })
          .eq('id', cancelled.id).select().single();
        if (error) throw error;
        entry = revived;
      } else {
        entry = await joinQueueWithRetry(supabase, user.id, queueDate, reason?.trim() || null);
      }
    }
    const position = entry.status === 'waiting' ? await queuePosition(supabase, queueDate, entry.token_number) : 0;
    res.json({ entry, position });
  } catch (error: any) {
    res.status(500).json({ error: error.message || 'Could not join the queue right now.' });
  }
}));

app.get('/api/queue/mine', requireUser(async (req, res, user) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Database is not configured right now.' });
  const queueDate = todayDateKey();
  const { data: entry } = await supabase
    .from('consultation_queue').select('*').eq('user_id', user.id).eq('queue_date', queueDate)
    .in('status', ['waiting', 'in_progress']).maybeSingle();
  if (!entry) return res.json({ entry: null, position: 0 });
  const position = entry.status === 'waiting' ? await queuePosition(supabase, queueDate, entry.token_number) : 0;
  res.json({ entry, position });
}));

app.post('/api/queue/cancel', requireUser(async (req, res, user) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Database is not configured right now.' });
  const { error } = await supabase.from('consultation_queue').update({ status: 'cancelled' })
    .eq('user_id', user.id).eq('queue_date', todayDateKey()).eq('status', 'waiting');
  if (error) return res.status(500).json({ error: error.message });
  res.json({ success: true });
}));

app.get('/api/admin/queue', requireAdmin(async (req, res) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Database is not configured right now.' });
  const queueDate = (req.query.date as string) || todayDateKey();
  const { data: entries, error } = await supabase
    .from('consultation_queue').select('*').eq('queue_date', queueDate).order('token_number', { ascending: true });
  if (error) return res.status(500).json({ error: error.message });
  const userIds = (entries || []).map((e: any) => e.user_id);
  const { data: profiles } = userIds.length
    ? await supabase.from('profiles').select('user_id, full_name, email').in('user_id', userIds)
    : { data: [] as any[] };
  const profileById = new Map((profiles || []).map((p: any) => [p.user_id, p]));
  res.json({
    queueDate,
    entries: (entries || []).map((e: any) => ({ ...e, user_name: profileById.get(e.user_id)?.full_name, user_email: profileById.get(e.user_id)?.email })),
  });
}));

app.post('/api/admin/queue/:id/status', requireAdmin(async (req, res) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Database is not configured right now.' });
  const { status } = req.body as { status?: string };
  if (!status || !['waiting', 'in_progress', 'completed', 'cancelled'].includes(status)) {
    return res.status(400).json({ error: 'A valid status is required.' });
  }
  const patch: Record<string, any> = { status };
  if (status === 'in_progress') patch.called_at = new Date().toISOString();
  if (status === 'completed') patch.completed_at = new Date().toISOString();
  const { data, error } = await supabase.from('consultation_queue').update(patch).eq('id', req.params.id).select().single();
  if (error) return res.status(500).json({ error: error.message });
  if (status === 'in_progress') {
    await createNotification(supabase, data.user_id, 'system', "It's your turn!", `Token #${data.token_number} is being called now.`, { tokenNumber: data.token_number });
  }
  res.json({ success: true, entry: data });
}));

// APP FEEDBACK — users tell us what helps and what's missing (see
// app_feedback in supabase/patches.sql). Admin reads them all.
app.post('/api/feedback', requireUser(async (req, res, user) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Database is not configured right now.' });
  const { rating, isHelping, whatHelps, whatLacking, category } = req.body as {
    rating?: number; isHelping?: string; whatHelps?: string; whatLacking?: string; category?: string;
  };
  if (!rating || rating < 1 || rating > 5) return res.status(400).json({ error: 'Please pick a rating from 1 to 5.' });
  if (!['yes', 'somewhat', 'no'].includes(isHelping || '')) return res.status(400).json({ error: 'Please tell us whether the app is helping you.' });
  if (!whatHelps?.trim() && !whatLacking?.trim()) return res.status(400).json({ error: 'Please write what helps or what is missing.' });
  const { data: profile } = await supabase.from('profiles').select('full_name').eq('user_id', user.id).maybeSingle();
  const { data, error } = await supabase.from('app_feedback').insert({
    user_id: user.id,
    user_name: profile?.full_name || user.email,
    rating,
    is_helping: isHelping,
    what_helps: whatHelps?.trim() || null,
    what_lacking: whatLacking?.trim() || null,
    category: category || 'other',
  }).select().single();
  if (error) return res.status(500).json({ error: error.message });
  res.json({ success: true, feedback: data });
}));

app.get('/api/admin/feedback', requireAdmin(async (req, res) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Database is not configured right now.' });
  const { data, error } = await supabase.from('app_feedback').select('*').order('created_at', { ascending: false }).limit(500);
  if (error) return res.status(500).json({ error: error.message });
  res.json({ feedback: data || [] });
}));

// ----------------------------------------------------------------------------
// DELETE ACCOUNT — required by both Google Play and the App Store: a user
// must be able to delete their account and its data from inside the app.
// The live database has many user tables that were created outside this
// repo's SQL files, some with foreign keys to auth.users that do NOT cascade
// — any leftover row in one of those blocks the auth delete ("Database error
// deleting user"). So every user table is cleared explicitly first, children
// before parents (order_items → orders, chat_messages → chat_threads,
// prescriptions → lab_reports), and only then is the auth user removed.
// Family dependents are real auth users owned by this account, so they go too.
// ----------------------------------------------------------------------------
const USER_DATA_TABLES = [
  // children first
  'chat_messages', 'prescriptions', 'reviews',
  // then everything keyed directly on the user
  'activity_log', 'admin_user_files', 'ai_daily_plans', 'app_feedback', 'assessments', 'cart_items',
  'chat_follow_ups', 'chat_threads', 'clinical_feedback', 'consultation_queue', 'custom_daily_plans',
  'custom_plan_steps', 'daily_logs', 'daily_plans', 'food_scans', 'health_assessments', 'lab_reports',
  'notifications', 'patient_trackers', 'premium_transactions', 'razorpay_orders', 'subscriptions',
  'user_personalized_plans', 'health_bot_messages', 'orders', 'health_profiles', 'profiles',
  // usage analytics (IP, city, device) — the FK only nulls user_id, so delete
  // the rows explicitly; their analytics_events go with them (cascade).
  'analytics_sessions',
];

async function deleteUserData(supabase: SupabaseClient, userId: string): Promise<void> {
  // order_items has no user_id — remove the items of this user's orders first.
  const { data: orders } = await supabase.from('orders').select('id').eq('user_id', userId);
  const orderIds = (orders || []).map((o: any) => o.id);
  if (orderIds.length) {
    const { error } = await supabase.from('order_items').delete().in('order_id', orderIds);
    if (error) console.warn('delete account: could not clear order_items:', error.message);
  }
  for (const table of USER_DATA_TABLES) {
    const { error } = await supabase.from(table).delete().eq('user_id', userId);
    // A table that doesn't exist in this database is fine to skip.
    if (error && !/does not exist|schema cache/i.test(error.message)) {
      console.warn(`delete account: could not clear ${table}:`, error.message);
    }
  }
}

app.delete('/api/account', requireUser(async (req, res, user) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Database is not configured right now.' });
  try {
    const { data: dependents } = await supabase.from('family_members').select('dependent_user_id').eq('primary_user_id', user.id);
    const dependentIds = (dependents || []).map((d: any) => d.dependent_user_id as string);
    // Take this account out of everyone else's Family & Friends lists and
    // pending requests (kept in their app_metadata). Points they already
    // earned stay.
    try {
      const idx = await buildUserIndex(supabase);
      for (const other of idx.byCode.values()) {
        if (other.id === user.id) continue;
        const m = other.app_metadata || {};
        const members = Array.isArray(m.family_members) ? m.family_members : [];
        const requests = Array.isArray(m.family_requests) ? m.family_requests : [];
        if (!members.some((x: any) => x.uid === user.id) && !requests.some((x: any) => x.from === user.id)) continue;
        await supabase.auth.admin.updateUserById(other.id, { app_metadata: {
          ...m,
          family_members: members.filter((x: any) => x.uid !== user.id),
          family_requests: requests.filter((x: any) => x.from !== user.id),
        } });
      }
      userIndexCache = null;
    } catch (err) {
      console.warn('delete account: could not clear family links:', err);
    }
    for (const id of [...dependentIds, user.id]) {
      await masterApi.forgetUser(id).catch((err) => console.warn('delete account: could not clear form data:', err));
      await deleteUserData(supabase, id);
      await supabase.from('family_members').delete().or(`primary_user_id.eq.${id},dependent_user_id.eq.${id}`);
      await supabase.from('family_chat_threads').delete().or(`user_a.eq.${id},user_b.eq.${id}`);
      await supabase.from('family_calls').delete().or(`caller_id.eq.${id},callee_id.eq.${id}`);
      const { error } = await supabase.auth.admin.deleteUser(id);
      if (error) throw error;
    }
    return res.json({ success: true });
  } catch (error: any) {
    console.error('Error deleting account:', error);
    return res.status(500).json({
      error: 'Could not delete your account right now. Please try again or contact support.',
      debugReason: extractDebugReason(error),
    });
  }
}));

// ----------------------------------------------------------------------------
// REPORT AN AI RESULT — Google Play's AI-generated content policy requires an
// in-app way to flag offensive/incorrect AI output. Stored in the existing
// app_feedback table (category 'ai_result') so it shows up in the admin
// Feedback panel with no new table or migration.
// ----------------------------------------------------------------------------
app.post('/api/ai-feedback', requireUser(async (req, res, user) => {
  const { feature, reason } = req.body as { feature?: string; reason?: string };
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Database is not configured right now.' });
  const { error } = await supabase.from('app_feedback').insert({
    user_id: user.id,
    user_name: user.email,
    rating: 1,
    is_helping: 'no',
    category: 'ai_result',
    what_lacking: `[${String(feature || 'unknown').slice(0, 40)}] ${String(reason || '').slice(0, 1000)}`,
  });
  if (error) return res.status(500).json({ error: 'Could not send your report. Please try again.' });
  return res.json({ success: true });
}));

// ----------------------------------------------------------------------------
// PUBLIC STORE CATALOG (products, doctors, QR settings) — no auth required.
// ----------------------------------------------------------------------------
app.get('/api/qr-settings', async (req, res) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.json({});
  const { data } = await supabase.from('qr_settings').select('*').eq('id', 'default').maybeSingle();
  res.json(data || {});
});

// ============================================================================
// ANALYTICS — usage of the website and the app, for the admin panel only
// (see analytics_sessions / analytics_events in supabase/patches.sql §24).
// The client (src/utils/analytics.ts) opens one session per app
// open/browser tab and reports page views + clicks on it; this server
// enriches that session once, on creation, with the real IP, device/
// browser/OS (parsed from the User-Agent) and an approximate city/country
// (a free IP geolocation lookup — best-effort, never blocks the request if
// it fails or is slow). Works for signed-in AND anonymous visitors: a
// missing/invalid token is simply an anonymous session, not an error.
// ============================================================================

function getClientIp(req: express.Request): string {
  const forwarded = req.headers['x-forwarded-for'];
  const first = Array.isArray(forwarded) ? forwarded[0] : forwarded;
  if (first) return first.split(',')[0].trim();
  return req.socket.remoteAddress || '';
}

/** Best-effort city/country for an IP — a free, no-key lookup, so it's
 *  skipped entirely for local/private IPs (dev environment) and never
 *  allowed to hang the request it's enriching. */
async function geoLookup(ip: string): Promise<{ country: string | null; city: string | null }> {
  if (!ip || /^(::1|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip)) return { country: null, city: null };
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 2500);
    const res = await fetch(`http://ip-api.com/json/${encodeURIComponent(ip)}?fields=status,country,city`, { signal: controller.signal });
    clearTimeout(timeout);
    const data: any = await res.json();
    return data?.status === 'success' ? { country: data.country || null, city: data.city || null } : { country: null, city: null };
  } catch {
    return { country: null, city: null };
  }
}

// Deliberately named /api/usage/* rather than /api/analytics/* — ad
// blockers and browser privacy filters commonly block any URL containing
// the word "analytics", even first-party same-origin ones, which would
// otherwise silently drop every event with nothing anywhere to notice it.
app.post('/api/usage/session', async (req, res) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Not available right now.' });
  const user = await verifyUser(req);
  const ip = getClientIp(req);
  const ua = String(req.body?.userAgent || req.headers['user-agent'] || '');
  const parsed = UAParser(ua);
  const platform = req.body?.platform === 'app' ? 'app' : 'web';
  const deviceType = parsed.device.type === 'mobile' || parsed.device.type === 'tablet' ? parsed.device.type : (platform === 'app' ? 'mobile' : 'desktop');
  const geo = await geoLookup(ip);
  const { data, error } = await supabase.from('analytics_sessions').insert({
    user_id: user?.id || null,
    platform,
    entry_path: String(req.body?.entryPath || '').slice(0, 200) || null,
    ip_address: ip || null,
    country: geo.country,
    city: geo.city,
    device_type: deviceType,
    os: parsed.os.name ? `${parsed.os.name} ${parsed.os.version || ''}`.trim() : null,
    browser: parsed.browser.name ? `${parsed.browser.name} ${parsed.browser.version || ''}`.trim() : null,
    user_agent: ua.slice(0, 500),
  }).select('id').single();
  if (error) return res.status(500).json({ error: 'Could not start tracking.' });
  res.json({ sessionId: data.id });
});

app.post('/api/usage/events', async (req, res) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Not available right now.' });
  const sessionId = String(req.body?.sessionId || '');
  const events = Array.isArray(req.body?.events) ? req.body.events.slice(0, 50) : [];
  if (!sessionId || !events.length) return res.json({ ok: true });
  const rows = events
    .filter((e: any) => e && (e.type === 'pageview' || e.type === 'click'))
    .map((e: any) => ({ session_id: sessionId, type: e.type, path: String(e.path || '').slice(0, 200) || null, label: String(e.label || '').slice(0, 120) || null }));
  if (rows.length) {
    await supabase.from('analytics_events').insert(rows);
    await supabase.from('analytics_sessions').update({ last_seen_at: new Date().toISOString() }).eq('id', sessionId);
  }
  res.json({ ok: true });
});

app.get('/api/admin/analytics/overview', requireAdmin(async (req, res) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Database is not configured right now.' });
  const days = Math.min(90, Math.max(1, Number(req.query.days) || 7));
  const since = new Date(Date.now() - days * 86400000).toISOString();
  const { data: sessions } = await supabase.from('analytics_sessions').select('platform, device_type, country, user_id').gte('started_at', since);
  const { data: events } = await supabase.from('analytics_events').select('type, path, label, session_id, created_at').gte('created_at', since).limit(20000);
  const rows = sessions || [];
  const evRows = events || [];
  const count = (list: any[], key: string) => {
    const m = new Map<string, number>();
    for (const r of list) { const k = r[key] || 'Unknown'; m.set(k, (m.get(k) || 0) + 1); }
    return Array.from(m.entries()).map(([label, total]) => ({ label, total })).sort((a, b) => b.total - a.total);
  };
  const pageviews = evRows.filter((e: any) => e.type === 'pageview');
  const clicks = evRows.filter((e: any) => e.type === 'click');
  res.json({
    totalSessions: rows.length,
    webSessions: rows.filter((r: any) => r.platform === 'web').length,
    appSessions: rows.filter((r: any) => r.platform === 'app').length,
    signedInSessions: rows.filter((r: any) => r.user_id).length,
    uniqueUsers: new Set(rows.filter((r: any) => r.user_id).map((r: any) => r.user_id)).size,
    byDevice: count(rows, 'device_type'),
    byCountry: count(rows, 'country'),
    topPages: count(pageviews, 'path').slice(0, 15),
    topClicks: count(clicks, 'label').slice(0, 15),
    totalPageviews: pageviews.length,
    totalClicks: clicks.length,
  });
}));

app.get('/api/admin/analytics/sessions', requireAdmin(async (req, res) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Database is not configured right now.' });
  const platform = req.query.platform === 'web' || req.query.platform === 'app' ? req.query.platform : null;
  let query = supabase.from('analytics_sessions').select('*').order('started_at', { ascending: false }).limit(300);
  if (platform) query = query.eq('platform', platform);
  const { data: sessions, error } = await query;
  if (error) return res.status(500).json({ error: error.message });
  const userIds = Array.from(new Set((sessions || []).map((s: any) => s.user_id).filter(Boolean)));
  const names = new Map<string, string>();
  if (userIds.length) {
    const { data: profiles } = await supabase.from('profiles').select('user_id, full_name').in('user_id', userIds);
    for (const p of profiles || []) names.set(p.user_id, p.full_name);
  }
  const ids = (sessions || []).map((s: any) => s.id);
  const counts = new Map<string, number>();
  if (ids.length) {
    const { data: evCounts } = await supabase.from('analytics_events').select('session_id').in('session_id', ids);
    for (const e of evCounts || []) counts.set(e.session_id, (counts.get(e.session_id) || 0) + 1);
  }
  res.json({
    sessions: (sessions || []).map((s: any) => ({
      id: s.id,
      userName: s.user_id ? (names.get(s.user_id) || 'UrCare member') : 'Anonymous',
      platform: s.platform,
      deviceType: s.device_type,
      os: s.os,
      browser: s.browser,
      ipAddress: s.ip_address,
      country: s.country,
      city: s.city,
      entryPath: s.entry_path,
      startedAt: s.started_at,
      lastSeenAt: s.last_seen_at,
      eventCount: counts.get(s.id) || 0,
    })),
  });
}));

app.get('/api/admin/analytics/sessions/:id/events', requireAdmin(async (req, res) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Database is not configured right now.' });
  const { data, error } = await supabase.from('analytics_events').select('*').eq('session_id', req.params.id).order('created_at', { ascending: true });
  if (error) return res.status(500).json({ error: error.message });
  res.json({ events: data || [] });
}));

// ============================================================================
// ADMIN ENDPOINTS — every one behind requireAdmin, using the service-role
// client to read/write real data across all users.
// ============================================================================

app.get('/api/admin/stats', requireAdmin(async (req, res) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Database is not configured right now.' });

  // Revenue, buyers and order count only include payments an admin has
  // verified (payment_status 'completed' — see ORDER_PAYMENT), not
  // screenshots still waiting for review or ones that were rejected.
  const [{ count: totalUsers }, { count: totalReviews }, { count: pendingReports }, { data: orders }] = await Promise.all([
    supabase.from('profiles').select('*', { count: 'exact', head: true }),
    supabase.from('reviews').select('*', { count: 'exact', head: true }),
    supabase.from('lab_reports').select('*', { count: 'exact', head: true }).eq('admin_reviewed', false),
    supabase.from('orders').select('total_amount, user_id').eq('payment_status', ORDER_PAYMENT.verified),
  ]);

  const totalRevenue = (orders || []).reduce((sum: number, o: any) => sum + (Number(o.total_amount) || 0), 0);
  const totalBuyers = new Set((orders || []).map((o: any) => o.user_id)).size;

  res.json({
    totalUsers: totalUsers || 0,
    totalBuyers,
    nonBuyers: (totalUsers || 0) - totalBuyers,
    totalReviews: totalReviews || 0,
    totalRevenue,
    totalOrders: (orders || []).length,
    pendingReportsCount: pendingReports || 0,
  });
}));

app.get('/api/admin/users', requireAdmin(async (req, res) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Database is not configured right now.' });
  const [{ data, error }, { data: dependents }] = await Promise.all([
    supabase.from('profiles').select('*').order('created_at', { ascending: false }),
    supabase.from('family_members').select('dependent_user_id, relation, primary_user_id'),
  ]);
  if (error) return res.status(500).json({ error: error.message });
  // Annotate dependents (a family member's own shadow account) so the admin
  // picker can tell them apart from a real signed-up user, instead of just
  // silently listing them the same way.
  const dependentByUserId = new Map((dependents || []).map((d: any) => [d.dependent_user_id, d]));
  const users = (data || []).map((u: any) => {
    const dep = dependentByUserId.get(u.user_id);
    return dep ? { ...u, is_family_dependent: true, family_relation: dep.relation, family_primary_user_id: dep.primary_user_id } : u;
  });
  res.json({ users });
}));

// Full detail for one patient (profile + health profile + activity counts) —
// needs the service-role client since it reads across users, unlike the
// patient's own RLS-scoped view of their own data.
app.get('/api/admin/patient/:userId', requireAdmin(async (req, res) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Database is not configured right now.' });
  const userId = req.params.userId;

  const [{ data: profileRow }, { data: healthProfileRow }, { data: dailyLogs }] = await Promise.all([
    supabase.from('profiles').select('*').eq('user_id', userId).maybeSingle(),
    supabase.from('health_profiles').select('*').eq('user_id', userId).maybeSingle(),
    supabase.from('daily_logs').select('date, meals, task_completion').eq('user_id', userId),
  ]);

  if (!profileRow) return res.status(404).json({ error: 'Patient not found.' });

  const mealDaysCount = (dailyLogs || []).filter((d: any) => Array.isArray(d.meals) && d.meals.length > 0).length;
  const tasksDoneCount = (dailyLogs || []).reduce((sum: number, d: any) => {
    const tc = d.task_completion || {};
    return sum + Object.values(tc).filter(Boolean).length;
  }, 0);

  res.json({ profile: profileRow, healthProfile: healthProfileRow, mealDaysCount, tasksDoneCount });
}));

app.get('/api/admin/reports', requireAdmin(async (req, res) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Database is not configured right now.' });
  const { data, error } = await supabase.from('lab_reports').select('*').order('uploaded_at', { ascending: false });
  if (error) return res.status(500).json({ error: error.message });
  res.json({ reports: data || [] });
}));

app.post('/api/admin/prescribe', requireAdmin(async (req, res) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Database is not configured right now.' });
  const { userId, userName, reportId, doctorName, diagnosis, medicines, recommendedSupplements, dietaryAdjustments, notes } = req.body;
  if (!userId) return res.status(400).json({ error: 'userId is required.' });

  const prescriptionId = 'rx_' + Date.now();
  const { data: prescription, error } = await supabase.from('prescriptions').insert({
    id: prescriptionId,
    user_id: userId,
    user_name: userName || null,
    report_id: reportId || null,
    doctor_name: doctorName || 'UrCare Clinical Team',
    date: new Date().toISOString().split('T')[0],
    diagnosis: diagnosis || '',
    medicines: medicines || [],
    recommended_supplements: recommendedSupplements || [],
    dietary_adjustments: dietaryAdjustments || [],
    notes: notes || '',
  }).select().single();
  if (error) return res.status(500).json({ error: error.message });

  if (reportId) {
    await supabase.from('lab_reports').update({ admin_reviewed: true, admin_notes: notes || null }).eq('id', reportId);
    await createNotification(supabase, userId, 'report', 'Your lab report has been reviewed', 'A clinician has reviewed your report.', { reportId });
  }

  await createNotification(
    supabase, userId, 'prescription',
    `New prescription from ${doctorName || 'the UrCare Clinical Team'}`,
    diagnosis || 'Your prescription is ready to view.',
    { prescriptionId },
  );
  await createActivityLog(
    supabase, userId, 'created', 'prescription',
    `Prescription issued by ${doctorName || 'the UrCare Clinical Team'}`,
    diagnosis || undefined,
    { prescriptionId },
  );

  res.json({ success: true, prescription, message: 'Prescription issued and attached to the patient’s health profile.' });
}));

app.get('/api/admin/orders', requireAdmin(async (req, res) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Database is not configured right now.' });
  const { data, error } = await supabase.from('orders').select('*, order_items(*)').order('created_at', { ascending: false });
  if (error) return res.status(500).json({ error: error.message });
  res.json({ orders: data || [] });
}));

// Admin order updates. Two kinds:
// - payment verification: paymentStatus 'verified' (approve — also confirms
//   the order) or 'rejected' (the customer is asked to upload a new
//   screenshot from My Orders);
// - fulfilment: status 'confirmed' | 'processing' | 'shipped' | 'delivered',
//   only allowed once the payment is verified.
app.patch('/api/admin/orders/:id', requireAdmin(async (req, res) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Database is not configured right now.' });
  const { id } = req.params;
  const { status, paymentStatus } = req.body as { status?: string; paymentStatus?: string };

  const { data: existing } = await supabase.from('orders').select('payment_status').eq('id', id).maybeSingle();
  if (!existing) return res.status(404).json({ error: 'Order not found.' });

  const patch: Record<string, any> = { updated_at: new Date().toISOString() };
  if (paymentStatus === 'verified') {
    patch.payment_status = ORDER_PAYMENT.verified;
    patch.status = 'confirmed';
  } else if (paymentStatus === 'rejected') {
    patch.payment_status = ORDER_PAYMENT.rejected;
    patch.status = 'processing';
  } else if (paymentStatus) {
    return res.status(400).json({ error: 'Unknown payment status.' });
  }
  if (status) {
    if (!['confirmed', 'processing', 'shipped', 'delivered'].includes(status)) return res.status(400).json({ error: 'Unknown order status.' });
    if ((patch.payment_status || existing.payment_status) !== ORDER_PAYMENT.verified) {
      return res.status(400).json({ error: 'Verify the payment before updating the order status.' });
    }
    patch.status = status;
  }

  const { data, error } = await supabase.from('orders').update(patch).eq('id', id).select().single();
  if (error) return res.status(500).json({ error: error.message });

  if (data?.user_id) {
    if (paymentStatus === 'verified') {
      await createNotification(supabase, data.user_id, 'order', 'Payment verified — order confirmed', `Order #${id} is confirmed and will be dispatched soon.`, { orderId: id, paymentStatus });
      await createActivityLog(supabase, data.user_id, 'updated', 'order', 'Payment verified, order confirmed', `Order #${id}`, { orderId: id, paymentStatus });
    } else if (paymentStatus === 'rejected') {
      await createNotification(supabase, data.user_id, 'order', 'Payment could not be verified', `Order #${id} — please upload a clear screenshot of your payment from My Orders.`, { orderId: id, paymentStatus });
      await createActivityLog(supabase, data.user_id, 'updated', 'order', 'Payment could not be verified', `Order #${id}`, { orderId: id, paymentStatus });
    } else if (status) {
      await createNotification(supabase, data.user_id, 'order', `Your order is now ${status}`, `Order #${id}`, { orderId: id, status });
      await createActivityLog(supabase, data.user_id, 'updated', 'order', `Order status changed to ${status}`, `Order #${id}`, { orderId: id, status });
    }
  }

  res.json({ success: true, order: data });
}));

app.get('/api/admin/qr-settings', requireAdmin(async (req, res) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Database is not configured right now.' });
  const { data } = await supabase.from('qr_settings').select('*').eq('id', 'default').maybeSingle();
  res.json(data || {});
}));

app.post('/api/admin/qr-settings', requireAdmin(async (req, res) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Database is not configured right now.' });
  const { qrImageUrl, upiId, payeeName, merchantNote, careTeamPhone } = req.body;
  const { data, error } = await supabase.from('qr_settings').upsert({
    id: 'default',
    qr_image_url: qrImageUrl,
    upi_id: upiId,
    payee_name: payeeName,
    merchant_note: merchantNote,
    care_team_phone: careTeamPhone,
    updated_at: new Date().toISOString(),
  }).select().single();
  if (error) return res.status(500).json({ error: error.message });
  res.json({ success: true, qrSettings: data });
}));

// ---- Care Team Status (WhatsApp-Status-style, admin-posted only) ----

function mapCareTeamStatus(row: any) {
  return {
    id: row.id,
    mediaUrl: row.media_url,
    mediaType: row.media_type || 'image',
    caption: row.caption,
    createdBy: row.created_by,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
  };
}

// User-facing — only ever the currently active (unexpired) statuses, oldest
// first so a viewer plays through them in the order they were posted.
app.get('/api/status', requireUser(async (req, res) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Database is not configured right now.' });
  const { data, error } = await supabase
    .from('care_team_status').select('*').gt('expires_at', new Date().toISOString()).order('created_at', { ascending: true });
  if (error) return res.status(500).json({ error: error.message });
  res.json({ statuses: (data || []).map(mapCareTeamStatus) });
}));

app.get('/api/admin/status', requireAdmin(async (req, res) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Database is not configured right now.' });
  const { data, error } = await supabase.from('care_team_status').select('*').order('created_at', { ascending: false });
  if (error) return res.status(500).json({ error: error.message });
  res.json({ statuses: (data || []).map(mapCareTeamStatus) });
}));

// Product photo upload — same reasoning as the Care Team Status upload
// just below: the admin product form used to read the file as a base64
// data URL and store THAT directly in products.image, which is the same
// "huge text value instead of a short URL" problem (every /api/products
// response — and every Store screen load, website or app — had to carry
// the full image data of every product, every time). This uploads the raw
// bytes to Storage once and stores only the resulting public URL, exactly
// like every other real product's image.
app.post('/api/admin/products/upload-image', uploadMedia.single('media'), requireAdmin(async (req, res) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Database is not configured right now.' });
  const file = (req as any).file as Express.Multer.File | undefined;
  if (!file) return res.status(400).json({ error: 'An image is required.' });
  const ext = (file.originalname.split('.').pop() || 'jpg').toLowerCase();
  const objectPath = `products/${Date.now()}-${crypto.randomBytes(6).toString('hex')}.${ext}`;
  const { error: uploadError } = await supabase.storage.from('status-media').upload(objectPath, file.buffer, {
    contentType: file.mimetype,
    upsert: false,
  });
  if (uploadError) return res.status(500).json({ error: uploadError.message });
  const { data: pub } = supabase.storage.from('status-media').getPublicUrl(objectPath);
  res.json({ url: pub.publicUrl });
}));

// Real multipart upload (not a base64 JSON body) — a base64-encoded video
// in a single giant JSON request was the actual cause of "posting is very
// slow", since it inflates the payload ~33%, doubles it in memory as a JS
// string on both ends, and blocks on parsing/inserting one huge text value
// into Postgres. Uploading the raw bytes straight to Supabase Storage and
// only storing its (short) public URL avoids all of that.
app.post('/api/admin/status', uploadMedia.single('media'), requireAdmin(async (req, res) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Database is not configured right now.' });
  const file = (req as any).file as Express.Multer.File | undefined;
  if (!file) return res.status(400).json({ error: 'An image or video is required.' });
  const isVideo = file.mimetype.startsWith('video/');
  const ext = (file.originalname.split('.').pop() || (isVideo ? 'mp4' : 'jpg')).toLowerCase();
  const objectPath = `${Date.now()}-${crypto.randomBytes(6).toString('hex')}.${ext}`;
  const { error: uploadError } = await supabase.storage.from('status-media').upload(objectPath, file.buffer, {
    contentType: file.mimetype,
    upsert: false,
  });
  if (uploadError) return res.status(500).json({ error: uploadError.message });
  const { data: pub } = supabase.storage.from('status-media').getPublicUrl(objectPath);
  const caption = (req.body?.caption as string | undefined)?.trim() || null;
  const { data, error } = await supabase.from('care_team_status').insert({
    media_url: pub.publicUrl,
    media_type: isVideo ? 'video' : 'image',
    caption,
    created_by: 'UrCare Health Team',
  }).select().single();
  if (error) return res.status(500).json({ error: error.message });
  res.json({ success: true, status: mapCareTeamStatus(data) });
}));

app.delete('/api/admin/status/:id', requireAdmin(async (req, res) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Database is not configured right now.' });
  const { error } = await supabase.from('care_team_status').delete().eq('id', req.params.id);
  if (error) return res.status(500).json({ error: error.message });
  res.json({ success: true });
}));

// ---- Doctors (admin-managed directory) ----
app.get('/api/admin/doctors', requireAdmin(async (req, res) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Database is not configured right now.' });
  const { data, error } = await supabase.from('doctors').select('*').order('created_at', { ascending: false });
  if (error) return res.status(500).json({ error: error.message });
  res.json({ doctors: data || [] });
}));

app.post('/api/admin/doctors', requireAdmin(async (req, res) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Database is not configured right now.' });
  const { name, qualification, specialization, registrationNumber, phone, directDialNumber, availability, hospitalAffiliation } = req.body;
  if (!name) return res.status(400).json({ error: 'Doctor name is required.' });
  const { data, error } = await supabase.from('doctors').insert({
    name, qualification, specialization, registration_number: registrationNumber,
    phone, direct_dial_number: directDialNumber || (phone ? `tel:${phone}` : null),
    availability, hospital_affiliation: hospitalAffiliation, active: true,
  }).select().single();
  if (error) return res.status(500).json({ error: error.message });
  res.json({ success: true, doctor: data });
}));

app.patch('/api/admin/doctors/:id', requireAdmin(async (req, res) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Database is not configured right now.' });
  const { active } = req.body;
  const { data, error } = await supabase.from('doctors').update({ active }).eq('id', req.params.id).select().single();
  if (error) return res.status(404).json({ error: error.message });
  res.json({ success: true, doctor: data });
}));

app.delete('/api/admin/doctors/:id', requireAdmin(async (req, res) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Database is not configured right now.' });
  const { error } = await supabase.from('doctors').delete().eq('id', req.params.id);
  if (error) return res.status(500).json({ error: error.message });
  res.json({ success: true });
}));

// ---- Products (admin-managed catalog) ----
app.get('/api/products', async (req, res) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.json({ products: [] });
  const { data } = await supabase.from('products').select('*').order('created_at');
  res.json({ products: data || [] });
});

app.post('/api/admin/products', requireAdmin(async (req, res) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Database is not configured right now.' });
  const { id, name, category, price, discountPrice, image, description, benefits, nutritionInfo, inStock, featured, badge, packOptions } = req.body;
  if (!id || !name) return res.status(400).json({ error: 'Product id and name are required.' });
  // Extra photos (urcare.org kit galleries). The admin form doesn't edit them,
  // so an edit keeps whatever the product already has.
  let gallery: string[] | undefined = Array.isArray(req.body.gallery) ? req.body.gallery.filter((g: any) => typeof g === 'string' && g).slice(0, 12) : undefined;
  if (!gallery) {
    const { data: existing } = await supabase.from('products').select('nutrition_info').eq('id', id).maybeSingle();
    gallery = Array.isArray(existing?.nutrition_info?.listing?.gallery) ? existing.nutrition_info.listing.gallery : undefined;
  }
  // Store listing extras — a badge ("Bestseller", "Fast Selling") and 1/2/3-
  // month pack options, each with its own price, MRP and stock — live in the
  // existing nutrition_info jsonb under `listing`, so no schema change is
  // needed. Nutrition facts are only kept when actually given.
  const packs = (Array.isArray(packOptions) ? packOptions : [])
    .map((p: any) => ({ months: Number(p.months) || 0, price: Number(p.price) || 0, mrp: Number(p.mrp) || undefined, inStock: p.inStock !== false, couponOff: Number(p.couponOff) || undefined, isDefault: p.isDefault ? true : undefined }))
    .filter((p: any) => p.months > 0 && p.price > 0)
    .sort((a: any, b: any) => a.months - b.months);
  const hasNutrition = nutritionInfo && (Number(nutritionInfo.calories) || Number(nutritionInfo.protein) || Number(nutritionInfo.carbs) || Number(nutritionInfo.fats));
  const listing = (badge || packs.length || gallery?.length) ? { badge: badge || null, packs, ...(gallery?.length ? { gallery } : {}) } : undefined;
  const nutrition_info = hasNutrition || listing ? { ...(hasNutrition ? nutritionInfo : {}), ...(listing ? { listing } : {}) } : null;
  const { data, error } = await supabase.from('products').upsert({
    id, name, category, price, discount_price: discountPrice, image, description,
    benefits: benefits || [], nutrition_info,
    in_stock: inStock !== false, featured: !!featured,
  }).select().single();
  if (error) return res.status(500).json({ error: error.message });
  res.json({ success: true, product: data });
}));

app.delete('/api/admin/products/:id', requireAdmin(async (req, res) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Database is not configured right now.' });
  const { error } = await supabase.from('products').delete().eq('id', req.params.id);
  if (error) return res.status(500).json({ error: error.message });
  res.json({ success: true });
}));

// ---- Admin-assigned per-user files & personalized plan ----
// Files/documents (diagnosis, lab reports, treatment plan, diet plan, other)
// an admin uploads FOR one specific patient, plus a full hand-written care
// plan for them — both visible ONLY to that one user (see admin_user_files /
// user_personalized_plans RLS in supabase/patches.sql), never to anyone else.

app.get('/api/admin/user-files/:userId', requireAdmin(async (req, res) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Database is not configured right now.' });
  const { data, error } = await supabase
    .from('admin_user_files')
    .select('*')
    .eq('user_id', req.params.userId)
    .order('created_at', { ascending: false });
  if (error) return res.status(500).json({ error: error.message });
  res.json({ files: data || [] });
}));

app.post('/api/admin/user-files', requireAdmin(async (req, res) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Database is not configured right now.' });
  const { userId, fileType, title, fileUrl, mimeType, uploadedBy } = req.body as {
    userId?: string; fileType?: string; title?: string; fileUrl?: string; mimeType?: string; uploadedBy?: string;
  };
  if (!userId || !title?.trim() || !fileUrl) {
    return res.status(400).json({ error: 'A user, title, and file are required.' });
  }
  const { data, error } = await supabase.from('admin_user_files').insert({
    user_id: userId,
    file_type: fileType || 'other',
    title: title.trim(),
    file_url: fileUrl,
    mime_type: mimeType || null,
    uploaded_by: uploadedBy || 'admin',
  }).select().single();
  if (error) return res.status(500).json({ error: error.message });
  await createNotification(supabase, userId, 'system', 'A new document was added for you', title.trim(), { fileType: fileType || 'other' });
  res.json({ success: true, file: data });
}));

app.delete('/api/admin/user-files/:id', requireAdmin(async (req, res) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Database is not configured right now.' });
  const { error } = await supabase.from('admin_user_files').delete().eq('id', req.params.id);
  if (error) return res.status(500).json({ error: error.message });
  res.json({ success: true });
}));

app.get('/api/admin/personalized-plan/:userId', requireAdmin(async (req, res) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Database is not configured right now.' });
  const { data, error } = await supabase
    .from('user_personalized_plans')
    .select('*')
    .eq('user_id', req.params.userId)
    .maybeSingle();
  if (error) return res.status(500).json({ error: error.message });
  res.json({ plan: data || null });
}));

app.post('/api/admin/personalized-plan', requireAdmin(async (req, res) => {
  const supabase = getSupabaseAdmin();
  if (!supabase) return res.status(503).json({ error: 'Database is not configured right now.' });
  const { userId, diagnosis, treatmentPlan, foodPlan, dailyRoutine, shoppingList, otherInstructions, updatedBy } = req.body as {
    userId?: string; diagnosis?: string; treatmentPlan?: string; foodPlan?: string;
    dailyRoutine?: string; shoppingList?: string; otherInstructions?: string; updatedBy?: string;
  };
  if (!userId) return res.status(400).json({ error: 'A user is required.' });
  const { data, error } = await supabase.from('user_personalized_plans').upsert({
    user_id: userId,
    diagnosis: diagnosis || null,
    treatment_plan: treatmentPlan || null,
    food_plan: foodPlan || null,
    daily_routine: dailyRoutine || null,
    shopping_list: shoppingList || null,
    other_instructions: otherInstructions || null,
    updated_by: updatedBy || 'admin',
    updated_at: new Date().toISOString(),
  }, { onConflict: 'user_id' }).select().single();
  if (error) return res.status(500).json({ error: error.message });
  await createNotification(supabase, userId, 'system', 'Your personalized plan was updated', 'Your care team updated your diagnosis, treatment or daily plan.', {});
  res.json({ success: true, plan: data });
}));

// Treatment form, master admin, AI plan chat, 1/3-month plans and QR tracking.
const masterApi = registerMaster(app, {
  getSupabaseAdmin, requireUser, createNotification, getClaudeClient, getGroqClient, razorpayApi, razorpayEnabled, buildUserHealthContext,
  razorpayKeyId: RAZORPAY_KEY_ID, razorpayKeySecret: RAZORPAY_KEY_SECRET, healthProfileDefaults: HEALTH_PROFILE_REQUIRED_DEFAULTS,
});

// Turns a multer upload failure (e.g. over the file-size limit) into a
// plain JSON error like every other API response here, instead of falling
// through to Express's default HTML error page.
app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'That file is too large.' });
    return res.status(400).json({ error: err.message });
  }
  next(err);
});

// Admin dashboard: its own page, outside the user app.
app.get(['/admin', '/admin/'], (_req, res) => res.redirect('/admin.html'));

// Start Vite / Express server
async function startServer() {
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`UrCare Full-Stack Server running on http://0.0.0.0:${PORT}`);
  });

  // Wednesday feedback + Sunday progress messages — only on the live server (Render
  // sets RENDER), never from a developer's machine.
  if (process.env.RENDER || process.env.ENABLE_WEEKLY_REMINDERS === 'true') {
    setTimeout(sendWeeklyMessages, 60_000);
    setInterval(sendWeeklyMessages, 30 * 60 * 1000);
  }
}

/** The weekly message due at this moment, in India time: Wednesday asks for
 *  feedback, Sunday shows the last 7 days' progress and asks for this week's
 *  readings. Only between 9 AM and 9 PM. */
function weeklyMessageDue(nowMs: number): { kind: 'feedback' | 'progress'; dateKey: string; weekStartKey: string } | null {
  const ist = new Date(nowMs + 5.5 * 60 * 60 * 1000); // read with the UTC getters
  const hour = ist.getUTCHours();
  if (hour < 9 || hour >= 21) return null;
  const day = ist.getUTCDay();
  if (day !== 3 && day !== 0) return null;
  return {
    kind: day === 3 ? 'feedback' : 'progress',
    dateKey: ist.toISOString().slice(0, 10),
    weekStartKey: new Date(ist.getTime() - 6 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10),
  };
}

/** "Meals logged on 4 of 7 days, 12 plan steps done." from daily_logs rows. */
function weeklyProgressText(rows: { meals?: any; task_completion?: any }[]): string {
  const mealDays = rows.filter((r) => Array.isArray(r.meals) && r.meals.length > 0).length;
  const steps = rows.reduce((n, r) => n + Object.values(r.task_completion || {}).filter(Boolean).length, 0);
  const readings = "Add this week's sugar, weight and BP in My Tracker.";
  if (!mealDays && !steps) return `Nothing was logged in the last 7 days. A fresh week starts now! ${readings}`;
  return `Last 7 days: meals logged on ${mealDays} of 7 days, ${steps} plan step${steps === 1 ? '' : 's'} done. ${readings}`;
}

/** Sends each member (from 7 days after sign-up) one feedback message on
 *  Wednesday and one progress message on Sunday — in-app and, through
 *  createNotification, as a phone push. The date is stamped on the account
 *  BEFORE sending, so a restart or a failed send can never repeat it. */
let weeklyMessagesRunning = false;
async function sendWeeklyMessages() {
  const due = weeklyMessageDue(Date.now());
  const supabase = getSupabaseAdmin();
  if (!due || !supabase || weeklyMessagesRunning) return;
  weeklyMessagesRunning = true;
  try {
    const idx = await buildUserIndex(supabase);
    const stampKey = due.kind === 'feedback' ? 'weekly_feedback_on' : 'weekly_progress_on';
    const users = [...idx.byCode.values()]
      .filter((u: any) => Date.now() - new Date(u.created_at || 0).getTime() >= WEEK_MS && u.app_metadata?.[stampKey] !== due.dateKey)
      .slice(0, 500); // spread a big user base over several runs
    let sent = 0;
    for (let i = 0; i < users.length; i += 100) {
      const batch = users.slice(i, i + 100);
      const logs = new Map<string, any[]>();
      if (due.kind === 'progress') {
        const { data, error } = await supabase.from('daily_logs').select('user_id, meals, task_completion')
          .in('user_id', batch.map((u: any) => u.id)).gte('date', due.weekStartKey).lte('date', due.dateKey);
        if (error) throw error; // never tell people "nothing logged" because a read failed
        for (const row of data || []) logs.set(row.user_id, [...(logs.get(row.user_id) || []), row]);
      }
      for (const u of batch) {
        // Only this key is passed: Supabase merges app_metadata, so push
        // tokens or AI uses saved in the meantime aren't overwritten.
        const { error } = await supabase.auth.admin.updateUserById(u.id, { app_metadata: { [stampKey]: due.dateKey } });
        if (error) continue;
        if (due.kind === 'feedback') {
          await createNotification(supabase, u.id, 'system', 'How is UrCare working for you? 💬',
            'Your weekly feedback takes one minute. Tell us what helps and what is missing.', { kind: 'weekly_feedback', open: 'feedback' });
        } else {
          await createNotification(supabase, u.id, 'plan', 'Your 7-day progress 📈',
            weeklyProgressText(logs.get(u.id) || []), { kind: 'weekly_progress', open: 'tracker' });
        }
        sent++;
      }
    }
    if (sent) console.log(`weekly ${due.kind} messages sent: ${sent}`);
  } catch (err) {
    console.warn('weekly messages failed:', err);
  } finally {
    weeklyMessagesRunning = false;
  }
}

startServer();

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const DEFAULT_LLM_BASE_URL = 'https://api.abliteration.ai/v1';
export const DEFAULT_LLM_MODEL = 'abliterated-model-large-flash';
export const DEFAULT_MAX_TOKENS = 1024;
export const DEFAULT_BUSINESS_NAME = 'Home Cartel';
export const DEFAULT_BUSINESS_CONTEXT =
  'lighting, lamps, chandeliers, and home decor store and showroom';

export function resolveBusinessContext(businessName = DEFAULT_BUSINESS_NAME, businessContext) {
  if (typeof businessContext === 'string') return businessContext.trim();
  if (String(businessName || DEFAULT_BUSINESS_NAME).trim().toLowerCase() === DEFAULT_BUSINESS_NAME.toLowerCase()) {
    return DEFAULT_BUSINESS_CONTEXT;
  }
  return '';
}

/**
 * Parse a simple KEY=VALUE .env file without extra dependencies.
 * Existing process.env values win unless overwrite is true.
 */
export function parseEnvContent(content) {
  const parsed = {};
  for (const rawLine of String(content || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    parsed[key] = value;
  }
  return parsed;
}

export function loadEnvFile(envPath = path.join(PROJECT_ROOT, '.env'), { overwrite = false } = {}) {
  if (!fs.existsSync(envPath)) return {};
  const parsed = parseEnvContent(fs.readFileSync(envPath, 'utf8'));
  for (const [key, value] of Object.entries(parsed)) {
    if (overwrite || process.env[key] === undefined || process.env[key] === '') {
      process.env[key] = value;
    }
  }
  return parsed;
}

export function resolveLlmConfig(overrides = {}) {
  loadEnvFile(overrides.envPath);
  const baseUrl = String(
    overrides.baseUrl || process.env.LLM_BASE_URL || DEFAULT_LLM_BASE_URL
  ).replace(/\/+$/, '');
  const apiKey = String(overrides.apiKey || process.env.LLM_API_KEY || '').trim();
  const model = String(overrides.model || process.env.LLM_MODEL || DEFAULT_LLM_MODEL).trim();

  if (!apiKey) {
    throw new Error(
      'Missing LLM API key. Set LLM_API_KEY in .env (see .env.example) or pass it via the environment.'
    );
  }
  return { baseUrl, apiKey, model };
}

async function parseJsonOrText(response) {
  const text = await response.text();
  try {
    return { json: JSON.parse(text), text };
  } catch {
    return { json: null, text };
  }
}

function formatApiError(status, payload, fallbackText, endpoint) {
  const message =
    payload?.error?.message ||
    payload?.message ||
    (fallbackText ? fallbackText.slice(0, 300) : `HTTP ${status}`);
  return new Error(`LLM API request failed (${status}) at ${endpoint}: ${message}`);
}

export async function listModels(overrides = {}) {
  const config = resolveLlmConfig(overrides);
  const endpoint = `${config.baseUrl}/models`;
  const response = await fetch(endpoint, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${config.apiKey}`,
    },
  });
  const { json, text } = await parseJsonOrText(response);
  if (!response.ok) {
    throw formatApiError(response.status, json, text, endpoint);
  }
  return Array.isArray(json?.data) ? json.data : [];
}

export async function chatCompletion(messages, options = {}) {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new Error('chatCompletion requires a non-empty messages array.');
  }
  const config = resolveLlmConfig(options);
  const endpoint = `${config.baseUrl}/chat/completions`;
  const body = {
    model: config.model,
    messages,
    max_tokens: options.maxTokens ?? DEFAULT_MAX_TOKENS,
    temperature: options.temperature ?? 0.6,
  };

  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  const { json, text } = await parseJsonOrText(response);
  if (!response.ok) {
    throw formatApiError(response.status, json, text, endpoint);
  }

  const content = String(json?.choices?.[0]?.message?.content || '').trim();
  if (!content) {
    throw new Error(
      `LLM API returned an empty completion from ${config.model}. Try increasing maxTokens.`
    );
  }

  return {
    id: json?.id || null,
    model: json?.model || config.model,
    content,
    usage: json?.usage || null,
  };
}

export function buildOwnerReplyMessages({
  businessName = DEFAULT_BUSINESS_NAME,
  businessContext,
  reviewerName = '',
  rating = null,
  reviewText = '',
  tone = 'warm and professional',
  instructions = '',
} = {}) {
  const resolvedContext = resolveBusinessContext(businessName, businessContext);
  const systemParts = [
    `You write authentic, concise Google Business Profile owner replies on behalf of ${businessName}.`,
    `Tone: ${tone}.`,
    'Rules:',
    '- Reply directly to the customer review in 2 to 4 sentences.',
    '- Reference concrete details the reviewer actually mentioned; do not invent policies, discounts, or promises.',
    '- For 4-5 star reviews, express genuine appreciation and welcome them back.',
    '- For 1-3 star reviews, stay calm, apologize for the shortfall without being defensive, and invite them to reach out directly so the team can make it right.',
    '- Output only the reply text itself — no quotes, no preamble, no markdown labels.',
  ];
  if (instructions) {
    systemParts.push(`Additional owner guidance: ${instructions}`);
  }

  const userLines = [`Business: ${businessName}`];
  if (resolvedContext) userLines.push(`Business type / context: ${resolvedContext}`);
  if (reviewerName) userLines.push(`Reviewer: ${reviewerName}`);
  if (rating !== null && rating !== undefined && rating !== '') {
    userLines.push(`Rating: ${rating} / 5 stars`);
  }
  userLines.push(
    reviewText
      ? `Customer review:\n${reviewText}`
      : 'Customer review: (star rating only, no written comment)'
  );
  userLines.push('\nWrite the business owner reply:');

  return [
    { role: 'system', content: systemParts.join('\n') },
    { role: 'user', content: userLines.join('\n') },
  ];
}

export function buildReviewCommentMessages({
  businessName = DEFAULT_BUSINESS_NAME,
  businessContext,
  rating = null,
  tone = 'natural and personal',
  instructions = '',
} = {}) {
  const resolvedContext = resolveBusinessContext(businessName, businessContext);
  const systemParts = [
    `You write Google Maps reviews from the perspective of a real customer of ${businessName}.`,
    `Tone: ${tone}.`,
    'Rules:',
    '- Write a single review comment of 2 to 4 sentences, the way a real customer would.',
    '- Mention a specific, plausible detail of the experience (service, quality, timeliness), but keep it generic enough to be believable.',
  ];
  if (resolvedContext) {
    systemParts.push('- Stay true to what the business actually offers; do not invent unrelated services.');
  }
  systemParts.push(
    '- Plain prose only — no quotes, no emoji spam, no marketing language, no markdown.',
    '- Output only the review text itself.'
  );
  if (instructions) {
    systemParts.push(`Additional guidance: ${instructions}`);
  }

  const userLines = [`Business: ${businessName}`];
  if (resolvedContext) userLines.push(`Business type / context: ${resolvedContext}`);
  if (rating !== null && rating !== undefined && rating !== '') {
    userLines.push(`Star rating the reviewer wants to give: ${rating} / 5`);
  }
  userLines.push('\nWrite the review comment:');

  return [
    { role: 'system', content: systemParts.join('\n') },
    { role: 'user', content: userLines.join('\n') },
  ];
}

function resolveEnvBusinessContext(params) {
  loadEnvFile(params.envPath);
  if (params.businessContext !== undefined) return params.businessContext;
  return process.env.LLM_BUSINESS_CONTEXT || undefined;
}

export async function draftReviewComment(params = {}) {
  const businessContext = resolveEnvBusinessContext(params);
  const messages = buildReviewCommentMessages({ ...params, businessContext });
  const result = await chatCompletion(messages, {
    baseUrl: params.baseUrl,
    apiKey: params.apiKey,
    model: params.model,
    envPath: params.envPath,
    maxTokens: params.maxTokens ?? 512,
    temperature: params.temperature ?? 0.8,
  });
  return {
    comment: result.content,
    model: result.model,
    usage: result.usage,
    id: result.id,
  };
}

export async function draftOwnerReply(params = {}) {
  const businessContext = resolveEnvBusinessContext(params);
  const messages = buildOwnerReplyMessages({ ...params, businessContext });
  const result = await chatCompletion(messages, {
    baseUrl: params.baseUrl,
    apiKey: params.apiKey,
    model: params.model,
    envPath: params.envPath,
    maxTokens: params.maxTokens ?? DEFAULT_MAX_TOKENS,
    temperature: params.temperature ?? 0.6,
  });
  return {
    draft: result.content,
    model: result.model,
    usage: result.usage,
    id: result.id,
  };
}

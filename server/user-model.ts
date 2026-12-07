import { isModelVendor } from '../src/lib/model-vendors';
import type { ApiConfig } from '../src/types';
import { field, RequestError } from './http';

export function userModel(body: Record<string, unknown>): ApiConfig {
  const vendor = body.vendor;
  if (!isModelVendor(vendor)) throw new RequestError(400, 'invalid_input');
  const apiKey = field(body.apiKey, 1024);
  const model = field(body.model, 100);
  if (/\s/.test(apiKey) || !/^[a-z0-9][a-z0-9._-]+$/i.test(model) ||
      (vendor === 'deepseek' ? !model.startsWith('deepseek-') : !model.startsWith('gemini-'))) {
    throw new RequestError(400, 'invalid_model_config');
  }
  return {
    apiKey, model, provider: vendor === 'deepseek' ? 'openai' : 'gemini',
    baseUrl: vendor === 'deepseek' ? 'https://api.deepseek.com' : 'https://generativelanguage.googleapis.com/v1beta',
    maxTokens: 8192, temperature: vendor === 'deepseek' ? 0.7 : 1, persistKey: false,
    ...(vendor === 'deepseek' ? { deepseekThinking: 'disabled' as const } : {}),
    ...(vendor === 'gemini' && /^gemini-4-/.test(model) ? { geminiThinkingLevel: 'LOW' as const } : {}),
  };
}

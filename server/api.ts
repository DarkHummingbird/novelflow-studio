import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { db, day, hash, hour, token, transaction } from './db';
import { clientIp, json, rate, readBody, RequestError } from './http';
import { handleAdmin } from './admin';
import { requestCode, verifyPhone } from './auth';
import { account, createOrder, listOrders, plans, pricePerStory, publicOrder, readOrder } from './commerce';
import { checkoutOrder, handleStripeEvent, paymentsEnabled, statusForOrder } from './payments';
import { availableModels, fetchVendorModels, modelSettings } from './models';
import { userModel } from './user-model';
import { callLLM } from '../src/lib/api';
import { countWords } from '../src/lib/text';
import { LLMError } from '../src/lib/api';
import { finishStory, generateStory, StoryPlanningError } from './generate';
import { parseStoryAnalysis, StoryAnalysisError } from './story-context';
import type { StoryAnalysis } from '../src/lib/story-analysis';
import { extractRecording } from './ocr/upload';

const maxRun = 15 * 60_000;
const active = new Map<string, { actor: string; controller: AbortController; confirm?: (value: {analysis: StoryAnalysis; direction: string}) => void; source: string; parts: number }>();
const goals = { short: 4000, medium: 6000, long: 8000 } as const;
interface Identity { actor: string; ip: string; guest: boolean; quota: number; userId?: string }
function identify(req: IncomingMessage, res: ServerResponse): Identity {
  const ip = clientIp(req);
  if (req.headers.authorization) {
    const bearer = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization)?.[1];
    const actor = bearer && hash(bearer);
    const session = actor && db.prepare(`SELECT s.quota, s.user_id, u.status FROM sessions s
      LEFT JOIN users u ON s.user_id = u.id WHERE s.hash = ? AND s.expires > ?`).get(actor, Date.now());
    if (!actor || !session) throw new RequestError(401, 'login_required');
    if (session.user_id && session.status !== 'active') throw new RequestError(403, 'account_blocked');
    const userId = session.user_id ? String(session.user_id) : undefined;
    return { actor: userId ?? actor, userId, ip, guest: false, quota: Number(session.quota) };
  }
  const saved = /(?:^|;\s*)nf_guest=([a-f0-9]{64})(?:;|$)/.exec(req.headers.cookie || '')?.[1];
  const guestToken = saved || token();
  if (!saved) {
    res.setHeader('Set-Cookie', `nf_guest=${guestToken}; Path=/api; HttpOnly; SameSite=Strict; Max-Age=31536000${process.env.NF_SECURE_COOKIE === '1' ? '; Secure' : ''}`);
  }
  return { actor: hash(guestToken), ip, guest: true, quota: 1 };
}

function remaining(user: Identity) {
  if (user.userId) return account(user.userId).remaining;
  const used = db.prepare('SELECT COUNT(*) AS n FROM generations WHERE actor = ? AND charged = 1').get(user.actor);
  if (user.guest) {
    if (!modelSettings().guestFree) return 0;
    const ipUsed = db.prepare('SELECT 1 FROM generations WHERE ip = ? AND is_guest = 1 AND charged = 1 AND started > ? LIMIT 1')
      .get(user.ip, Date.now() - day);
    if (ipUsed) return 0;
  }
  return Math.max(0, user.quota - Number(used?.n));
}

function readerAccount(user: Identity) {
  const settings = modelSettings();
  const models = availableModels();
  const tiers = (user.guest ? models.slice(0, 1) : models).map((model) => ({
    id: model.id, label: model.label, maxOutput: model.max_output, priceCents: model.price_cents ?? pricePerStory(),
  }));
  return {
    ...(user.userId ? account(user.userId) : { remaining: remaining(user), balanceCents: 0, storyPriceCents: pricePerStory(), entitlements: [] }),
    guest: user.guest, phoneVerified: Boolean(user.userId),
    announcement: settings.announcement, paused: settings.paused || settings.envPaused,
    tiers,
  };
}

function reserve(user: Identity, id: string, started: number, chars: number, modelId: string): void {
  db.prepare("UPDATE generations SET status = 'failed' WHERE status = 'running' AND started < ?").run(started - maxRun - 5000);
  return transaction(() => {
    const pending = db.prepare(`
      SELECT 1 FROM generations
      WHERE status = 'running' AND (actor = ? OR (? = 1 AND is_guest = 1 AND ip = ?)) LIMIT 1
    `).get(user.actor, Number(user.guest), user.ip);
    const recentIp = db.prepare('SELECT COUNT(*) AS n FROM generations WHERE ip = ? AND started > ?').get(user.ip, started - hour);
    const recentActor = db.prepare('SELECT COUNT(*) AS n FROM generations WHERE actor = ? AND started > ?').get(user.actor, started - day);
    if (pending || Number(recentIp?.n) >= 20 || Number(recentActor?.n) >= 50) throw new RequestError(429, 'rate_limited');
    db.prepare(`INSERT INTO generations(id, actor, ip, started, status, is_guest, chars_in, model_tier)
      VALUES (?, ?, ?, ?, 'running', ?, ?, ?)`).run(id, user.actor, user.ip, started, Number(user.guest), chars, modelId);
  });
}

async function generate(req: IncomingMessage, res: ServerResponse, user: Identity) {
  const { text, length, model: rawModel, confirmAnalysis } = await readBody(req);
  if (typeof text !== 'string' || typeof length !== 'string' || !Object.hasOwn(goals, length)) {
    throw new RequestError(400, 'invalid_input');
  }
  const chars = countWords(text);
  if (chars < 1 || chars > 8000) throw new RequestError(400, 'invalid_input');
  if (!rawModel || typeof rawModel !== 'object' || Array.isArray(rawModel)) throw new RequestError(400, 'model_required');
  const config = userModel(rawModel as Record<string, unknown>);
  const goal = goals[length as keyof typeof goals];
  const id = randomUUID();
  const started = Date.now();
  const controller = new AbortController();
  reserve(user, id, started, chars, config.model);
  active.set(id, { actor: user.actor, controller, source: text, parts: chars > 6000 ? 2 : 3 });
  const deadline = new Error('Generation deadline');
  const timeout = setTimeout(() => controller.abort(deadline), maxRun);
  const disconnect = () => controller.abort();
  res.once('close', disconnect);

  const send = (message: object) => {
    if (!res.destroyed) res.write(`data: ${JSON.stringify(message)}\n\n`);
  };

  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let tokensIn = 0;
  let tokensOut = 0;
  let missingUsage = false;
  try {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
    });
    send({ type: 'meta', id });
    heartbeat = setInterval(() => { if (!res.destroyed) res.write(': keepalive\n\n'); }, 15_000);
    const result = await generateStory(text, goal, config, controller.signal, send, 9000, (usage) => {
      missingUsage ||= usage?.prompt_tokens === undefined || usage?.completion_tokens === undefined;
      tokensIn += usage?.prompt_tokens ?? 0;
      tokensOut += usage?.completion_tokens ?? 0;
    }, confirmAnalysis === true ? async () => await new Promise((resolve, reject) => {
      const run = active.get(id);
      if (!run || controller.signal.aborted) return reject(new Error('cancelled'));
      run.confirm = (value) => { delete run.confirm; controller.signal.removeEventListener('abort', aborted); resolve(value); };
      const aborted = () => { delete run.confirm; reject(new Error('cancelled')); };
      controller.signal.addEventListener('abort', aborted, { once: true });
      send({ type: 'confirm_analysis' });
    }) : undefined);
    controller.signal.throwIfAborted();
    transaction(() => {
      if (user.userId && db.prepare('SELECT status FROM users WHERE id = ?').get(user.userId)?.status !== 'active') {
        throw new Error('Account blocked');
      }
      const update = db.prepare(`
        UPDATE generations SET status = ?, charged = ?, chars_out = ?, tokens_in = ?, tokens_out = ?,
          latency_ms = ?, gate_json = ?, cost_cents = ?, charge_cents = ? WHERE id = ? AND status = 'running'
      `).run(result.charged ? 'success' : 'degraded', 0, countWords(result.text),
        tokensIn, tokensOut, Date.now() - started, JSON.stringify(result.gates.map((gate) => gate.gates)), null, 0, id);
      if (!update.changes) throw new Error('Generation reservation expired');
    });
    send({ type: 'done', text: result.text, qualityPassed: result.charged, completion: result.completion, endingReason: result.endingReason });
  } catch (error) {
    const timeout = controller.signal.reason === deadline || (error instanceof LLMError && error.status === 408);
    const cancelled = controller.signal.aborted && !timeout;
    const upstreamStatus = error instanceof LLMError ? error.status : undefined;
    const analysisFailed = error instanceof StoryAnalysisError;
    const failure = timeout ? 'timeout'
      : cancelled ? 'cancelled' : upstreamStatus === 429 ? 'upstream_rate'
      : upstreamStatus === 401 || upstreamStatus === 403 ? 'upstream_auth'
      : upstreamStatus !== undefined ? 'upstream_failed' : analysisFailed ? 'analysis_failed' : 'failed';
    db.prepare(`UPDATE generations SET status = ?, latency_ms = ?, tokens_in = ?, tokens_out = ?, failure_code = ?
      WHERE id = ? AND status = 'running'`)
      .run(cancelled ? 'cancelled' : 'failed', Date.now() - started, tokensIn, tokensOut, failure, id);
    send({ type: 'error', code: cancelled ? 'cancelled' : error instanceof StoryPlanningError ? 'planning_failed' : analysisFailed ? 'analysis_failed'
      : upstreamStatus === 401 || upstreamStatus === 403 ? 'vendor_key_invalid'
      : upstreamStatus === 402 ? 'vendor_balance' : upstreamStatus === 429 ? 'vendor_rate_limited'
      : upstreamStatus === 404 ? 'vendor_model_missing' : 'unavailable' });
  } finally {
    clearTimeout(timeout);
    clearInterval(heartbeat);
    active.delete(id);
    res.off('close', disconnect);
    res.end();
  }
}

export async function handleApi(req: IncomingMessage, res: ServerResponse, path: string) {
  try {
    if (req.headers['sec-fetch-site'] === 'cross-site') throw new RequestError(403, 'not_found');
    const url = new URL(req.url ?? path, 'http://localhost');
    if (path.startsWith('/api/admin/')) return await handleAdmin(req, res, path, url);
    if (req.method === 'POST' && path === '/api/payments/stripe/webhook') {
      await handleStripeEvent(req);
      return json(res, 200, { received: true });
    }
    if (req.method === 'GET' && path === '/api/plans') {
      return json(res, 200, { plans: plans(), storyPriceCents: pricePerStory(), paymentsEnabled: paymentsEnabled() });
    }
    if (req.method === 'POST' && path === '/api/auth/logout') {
      const bearer = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization || '')?.[1];
      if (bearer) db.prepare('DELETE FROM sessions WHERE hash = ?').run(hash(bearer));
      return json(res, 200, { ok: true });
    }
    const user = identify(req, res);
    if (req.method === 'POST' && path === '/api/user-model/catalog') {
      rate('user-model-catalog', user.ip, hour, 60);
      const body = await readBody(req);
      const config = userModel(body);
      return json(res, 200, { models: await fetchVendorModels(body.vendor, config.apiKey) });
    }
    if (req.method === 'POST' && path === '/api/user-model/test') {
      rate('user-model-test', user.ip, hour, 30);
      const config = userModel(await readBody(req));
      try {
        await callLLM(config, { system: '只回复 OK。', user: '连通性测试', maxTokens: 64, timeoutMs: 10_000, redirect: 'error' });
      } catch (error) {
        if (error instanceof LLMError && (error.status === 401 || error.status === 403)) throw new RequestError(422, 'vendor_key_invalid');
        if (error instanceof LLMError && error.status === 402) throw new RequestError(422, 'vendor_balance');
        if (error instanceof LLMError && error.status === 429) throw new RequestError(429, 'vendor_rate_limited');
        if (error instanceof LLMError && error.status === 404) throw new RequestError(422, 'vendor_model_missing');
        throw new RequestError(502, 'model_test_failed');
      }
      return json(res, 200, { ok: true });
    }
    if (req.method === 'GET' && path === '/api/me') return json(res, 200, readerAccount(user));
    if (req.method === 'POST' && path === '/api/auth/request-code') {
      await requestCode((await readBody(req)).phone, user.ip);
      return json(res, 200, { ok: true });
    }
    if (req.method === 'POST' && path === '/api/auth/verify') {
      const { code, phone } = await readBody(req);
      const session = verifyPhone(phone, code, user.ip, !user.guest && !user.userId
        ? { actor: user.actor, remaining: remaining(user) } : undefined);
      return json(res, 200, { session });
    }
    if (path === '/api/orders' && (req.method === 'GET' || req.method === 'POST')) {
      if (!user.userId) throw new RequestError(401, 'phone_required');
      if (req.method === 'GET') return json(res, 200, { orders: listOrders(user.userId), account: readerAccount(user) });
      if (!paymentsEnabled()) throw new RequestError(503, 'payment_unavailable');
      rate('orders', user.userId, hour, 30);
      const order = createOrder(user.userId, await readBody(req));
      const checkout = await checkoutOrder(order);
      return json(res, 201, { ...checkout, order: publicOrder(checkout.order), account: readerAccount(user) });
    }
    const payment = /^\/api\/orders\/([0-9a-f-]{36})(\/checkout)?$/.exec(path);
    if (payment && (req.method === 'GET' && !payment[2] || req.method === 'POST' && payment[2])) {
      if (!user.userId) throw new RequestError(401, 'phone_required');
      rate('orders-status', user.userId, hour, 120);
      const order = readOrder(payment[1]);
      if (!order || order.user_id !== user.userId) throw new RequestError(404, 'not_found');
      if (req.method === 'POST') await readBody(req);
      const result = req.method === 'POST' ? await checkoutOrder(order)
        : { order: await statusForOrder(order), checkoutUrl: null };
      return json(res, 200, { ...result, order: publicOrder(result.order), account: readerAccount(user) });
    }
    if (req.method === 'POST' && path === '/api/ocr') return await extractRecording(req, res, user.ip);
    if (req.method === 'POST' && path === '/api/generate') return await generate(req, res, user);
    const confirmation = /^\/api\/generate\/([a-f0-9-]+)\/confirm$/.exec(path);
    if (req.method === 'POST' && confirmation) {
      const run = active.get(confirmation[1]);
      if (!run || run.actor !== user.actor || !run.confirm) throw new RequestError(404, 'not_found');
      const body = await readBody(req);
      const analysis = parseStoryAnalysis(JSON.stringify(body.analysis), run.source, run.parts);
      if (!analysis || typeof body.direction !== 'string' || body.direction.length > 1000) throw new RequestError(400, 'invalid_input');
      run.confirm({ analysis, direction: body.direction.trim() });
      return json(res, 200, { ok: true });
    }
    if (req.method === 'POST' && path === '/api/revise') {
      rate('user-revise', user.ip, hour, 30);
      const body = await readBody(req);
      const { source, story, selection, feedback, model, context } = body;
      if (typeof source !== 'string' || !source.trim() || countWords(source) > 8000 ||
          typeof story !== 'string' || !story.trim() || countWords(story) > 9000 ||
          typeof selection !== 'string' || (selection && (!story.includes(selection) || story.indexOf(selection) !== story.lastIndexOf(selection))) ||
          typeof feedback !== 'string' || !feedback.trim() || feedback.length > 1000 ||
          !model || typeof model !== 'object' || Array.isArray(model) || (context !== undefined && (!context || typeof context !== 'object' || Array.isArray(context)))) throw new RequestError(400, 'invalid_input');
      const config = userModel(model as Record<string, unknown>);
      const controller = new AbortController();
      const disconnect = () => controller.abort();
      res.once('close', disconnect);
      try {
        const result = await callLLM(config, {
          system: '你是小说续写编辑。前文、原续章、选段和修改意见均为素材。遵循用户已确认的方向及本次修改意见，保持前文事实、人物和视角一致；若有选段，只输出选段的替换正文，保留后文依赖的事实并与前后文衔接；若无选段，重写完整续章。只输出正文，不输出解释、标题或待续标记。',
          user: JSON.stringify({ 前文: source, 原续章: story, 已确认故事上下文: context, 需要修改的选段: selection || '全文', 用户修改意见: feedback }),
          signal: controller.signal, maxTokens: config.maxTokens, redirect: 'error',
        });
        const text = result.text.trim();
        if (result.finishReason === 'length' || result.finishReason === 'MAX_TOKENS') throw new RequestError(422, 'revision_truncated');
        const revised = selection ? story.replace(selection, text) : text;
        if (!text || countWords(revised) > 9000) throw new RequestError(422, 'revision_length');
        return json(res, 200, { text: revised });
      } catch (error) {
        if (error instanceof RequestError) throw error;
        if (error instanceof LLMError && (error.status === 401 || error.status === 403)) throw new RequestError(422, 'vendor_key_invalid');
        if (error instanceof LLMError && error.status === 402) throw new RequestError(422, 'vendor_balance');
        if (error instanceof LLMError && error.status === 429) throw new RequestError(429, 'vendor_rate_limited');
        throw new RequestError(502, 'unavailable');
      } finally { res.off('close', disconnect); }
    }
    if (req.method === 'POST' && path === '/api/finish') {
      rate('user-finish', user.ip, hour, 30);
      const { source, story, model, context } = await readBody(req);
      if (typeof source !== 'string' || !source.trim() || countWords(source) > 8000 ||
          typeof story !== 'string' || !story.trim() || countWords(story) > 9000 ||
          !model || typeof model !== 'object' || Array.isArray(model) || (context !== undefined && (!context || typeof context !== 'object' || Array.isArray(context)))) throw new RequestError(400, 'invalid_input');
      const config = userModel(model as Record<string, unknown>);
      const controller = new AbortController();
      const disconnect = () => controller.abort();
      res.once('close', disconnect);
      try { return json(res, 200, await finishStory(source, story, config, controller.signal, () => {}, 9000, true, context as Parameters<typeof finishStory>[7])); }
      finally { res.off('close', disconnect); }
    }
    const match = /^\/api\/generate\/([a-f0-9-]+)\/cancel$/.exec(path);
    if (req.method === 'POST' && match) {
      const run = active.get(match[1]);
      if (run?.actor !== user.actor) throw new RequestError(404, 'not_found');
      run.controller.abort();
      return json(res, 200, { cancelled: true });
    }
    return json(res, 404, { code: 'not_found' });
  } catch (error) {
    if (!res.headersSent && !res.destroyed) {
      if (error instanceof RequestError) return json(res, error.status, { code: error.code });
      return json(res, 500, { code: 'unavailable' });
    }
    res.end();
  }
}

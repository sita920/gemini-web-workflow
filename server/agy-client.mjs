import { randomUUID } from 'node:crypto';

const SERVICE = '/product.v1.ConversationService';

function normalizeBase(address) {
  if (!address || typeof address !== 'string') return '';
  const trimmed = address.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  return /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
}

export function createAgyClient(options = {}) {
  const timeoutMs = Math.max(250, Number(options.timeoutMs) || 3500);
  const suppliedId = options.conversationId || '';

  async function resolveConnection() {
    const address = options.getLsAddress ? options.getLsAddress() : options.lsAddress;
    const csrf = options.getCsrfToken ? options.getCsrfToken() : options.csrfToken;
    const baseUrl = normalizeBase(address);
    if (!baseUrl) return { ok: false, error: 'Antigravity Language Server is not registered' };
    return { ok: true, baseUrl, csrfToken: String(csrf || '') };
  }

  async function post(method, body) {
    const connection = await resolveConnection();
    if (!connection.ok) return connection;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(`${connection.baseUrl}${SERVICE}/${method}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': connection.csrfToken,
        },
        body: JSON.stringify(body || {}),
        signal: controller.signal,
      });
      const text = await response.text();
      let data = null;
      try {
        data = text ? JSON.parse(text) : {};
      } catch {
        data = { text };
      }
      if (!response.ok) {
        const message = data?.message || data?.error?.message || data?.error || text || `HTTP ${response.status}`;
        return { ok: false, status: response.status, error: String(message), data };
      }
      return { ok: true, data };
    } catch (error) {
      return {
        ok: false,
        error: error?.name === 'AbortError' ? 'Antigravity Language Server request timed out' : String(error?.message || error),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    createConversation({ title, model, tags, prompt, projectId } = {}) {
      const body = {
        title: String(title || `AGY task ${randomUUID().slice(0, 8)}`),
        model: String(model || 'pro'),
        tags: Array.isArray(tags) ? tags.map(String) : [],
        prompt: String(prompt || ''),
      };
      if (projectId) body.projectId = String(projectId);
      return post('CreateConversation', body);
    },
    getConversation(conversationId) {
      return post('GetConversation', { conversationId: String(conversationId || suppliedId || '') });
    },
    listConversations(opts = {}) {
      return post('ListConversations', { pageSize: 20, ...opts });
    },
  };
}

export default createAgyClient;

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

  async function post(method, body, { requestTimeoutMs = timeoutMs } = {}) {
    const connection = await resolveConnection();
    if (!connection.ok) return connection;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(250, Number(requestTimeoutMs) || timeoutMs));
    try {
      const response = await fetch(`${connection.baseUrl}${SERVICE}/${method}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': connection.csrfToken,
          'x-codeium-csrf-token': connection.csrfToken,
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
    async listConversations({ pageSize = 25, includeArchived = false } = {}) {
      const connection = await resolveConnection();
      if (!connection.ok || !connection.csrfToken) {
        return { ok: false, conversations: [], error: 'missing_ls_credentials' };
      }
      const result = await post(
        'ListConversations',
        { pageSize: Number(pageSize) || 25, includeArchived: Boolean(includeArchived) },
        { requestTimeoutMs: 1500 },
      );
      if (!result.ok) {
        return { ok: false, conversations: [], error: result.error || 'list_conversations_failed' };
      }
      const conversations = (Array.isArray(result.data?.conversations) ? result.data.conversations : [])
        .map((conversation) => ({
          conversationId: String(conversation?.id || '').trim(),
          title: String(conversation?.annotations?.title || conversation?.state?.summary || '').trim(),
          runState: String(conversation?.state?.runState || ''),
          updatedAt: conversation?.state?.updateTime || conversation?.metadata?.createTime || '',
        }))
        .filter((conversation) => conversation.conversationId);
      return { ok: true, conversations };
    },
  };
}

export default createAgyClient;

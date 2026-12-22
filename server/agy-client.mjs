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
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch;
  const refreshConnection = typeof options.refreshConnection === 'function' ? options.refreshConnection : null;

  async function resolveConnection({ forceRefresh = false } = {}) {
    let address = options.getLsAddress ? options.getLsAddress() : options.lsAddress;
    let csrf = options.getCsrfToken ? options.getCsrfToken() : options.csrfToken;
    let baseUrl = normalizeBase(address);
    let csrfToken = String(csrf || '');
    if (refreshConnection && (forceRefresh || !baseUrl || !csrfToken)) {
      try {
        const refreshed = await refreshConnection();
        if (refreshed && typeof refreshed === 'object') {
          if (refreshed.lsAddress) baseUrl = normalizeBase(refreshed.lsAddress);
          if (refreshed.csrfToken) csrfToken = String(refreshed.csrfToken);
        }
      } catch {
        // best effort refresh
      }
    }
    if (!baseUrl) return { ok: false, error: 'Antigravity Language Server is not registered' };
    return { ok: true, baseUrl, csrfToken };
  }

  async function sendOnce(connection, method, body, requestTimeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(250, Number(requestTimeoutMs) || timeoutMs));
    try {
      const response = await fetchImpl(`${connection.baseUrl}${SERVICE}/${method}`, {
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
        networkError: true,
        error: error?.name === 'AbortError' ? 'Antigravity Language Server request timed out' : String(error?.message || error),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async function post(method, body, { requestTimeoutMs = timeoutMs } = {}) {
    const connection = await resolveConnection();
    if (!connection.ok) return connection;
    const first = await sendOnce(connection, method, body, requestTimeoutMs);
    if (first.ok) return first;
    if (refreshConnection && (first.status === 401 || first.networkError)) {
      const refreshed = await resolveConnection({ forceRefresh: true });
      if (refreshed.ok && (refreshed.baseUrl !== connection.baseUrl || refreshed.csrfToken !== connection.csrfToken)) {
        return sendOnce(refreshed, method, body, requestTimeoutMs);
      }
    }
    return first;
  }

  return {
    async createConversation({ title, model, tags, prompt, projectId } = {}) {
      const body = {
        title: String(title || `AGY task ${randomUUID().slice(0, 8)}`),
        tags: Array.isArray(tags) ? tags.map(String) : [],
      };
      const cleanModel = typeof model === 'string' ? model.trim() : '';
      if (cleanModel && cleanModel.toLowerCase() !== 'auto') body.model = cleanModel;
      if (Array.isArray(prompt) && prompt.length) {
        body.prompt = prompt;
      } else if (prompt && typeof prompt === 'object' && typeof prompt.text === 'string' && prompt.text.trim()) {
        body.prompt = [{ text: prompt.text }];
      } else if (typeof prompt === 'string' && prompt.trim()) {
        body.prompt = [{ text: prompt }];
      }
      const cleanProjectId = typeof projectId === 'string' ? projectId.trim() : '';
      if (cleanProjectId) body.projectId = cleanProjectId;
      const result = await post('CreateConversation', body);
      if (!result.ok && body.projectId && (result.status === 404 || /project\s+.*not found/i.test(String(result.error || '')))) {
        const { projectId: _dropped, ...fallbackBody } = body;
        return post('CreateConversation', fallbackBody);
      }
      return result;
    },
    getConversation(conversationId) {
      return post('GetConversation', { conversationId: String(conversationId || suppliedId || '') });
    },
    deleteConversation(conversationId) {
      return post('DeleteConversation', { conversationId: String(conversationId || suppliedId || '') });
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

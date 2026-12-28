// Called when the server says the session is missing or expired.
let onUnauthorized = () => {};
export const setUnauthorizedHandler = (fn) => {
  onUnauthorized = fn;
};

async function request(path, options = {}) {
  let res;
  try {
    res = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...options });
  } catch {
    throw new Error('The Quay server is not answering. Check that it is still running.');
  }
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && !path.startsWith('/api/auth/')) onUnauthorized();
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

// Runs a docker compose route that streams its output; resolves with the exit code.
async function stream(path, body, onChunk) {
  const res = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!res.ok) {
    if (res.status === 401) onUnauthorized();
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let all = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const text = decoder.decode(value, { stream: true });
    all += text;
    onChunk(text);
  }
  const match = all.match(/\[exit (\d+)\]\s*$/);
  return match ? Number(match[1]) : 1;
}

export const api = {
  authStatus: () => request('/api/auth/status'),
  login: (password) => request('/api/auth/login', { method: 'POST', body: JSON.stringify({ password }) }),
  logout: () => request('/api/auth/logout', { method: 'POST' }),
  loadStack: (id) => request(`/api/stack${id ? `?id=${encodeURIComponent(id)}` : ''}`),
  saveStack: (id, stack) => request(`/api/stack?id=${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(stack) }),
  stacks: () => request('/api/stacks'),
  createStack: (name, copyOf) => request('/api/stacks', { method: 'POST', body: JSON.stringify({ name, copyOf }) }),
  deleteStack: (id) => request(`/api/stacks/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  runtime: () => request('/api/runtime'),
  checks: (id) => request(`/api/checks${id ? `?id=${encodeURIComponent(id)}` : ''}`),
  metrics: (containerId) => request(`/api/containers/${containerId}/metrics`),
  action: (containerId, action) => request(`/api/containers/${containerId}/${action}`, { method: 'POST' }),
  removeContainer: (containerId) => request(`/api/containers/${containerId}`, { method: 'DELETE' }),
  importDocker: () => request('/api/import/docker'),
  images: () => request('/api/images'),
  inspect: (containerId) => request(`/api/containers/${containerId}/inspect`),
  nanoSchema: () => request('/api/nanomdm-schema'),
  simulators: () => request('/api/simulators'),
  engine: () => request('/api/engine'),
  volumes: () => request('/api/engine/volumes'),
  removeVolume: (name) => request(`/api/engine/volumes/${encodeURIComponent(name)}`, { method: 'DELETE' }),
  networks: () => request('/api/engine/networks'),
  removeNetwork: (id) => request(`/api/engine/networks/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  removeImage: (ref) => request('/api/engine/images/remove', { method: 'POST', body: JSON.stringify({ ref }) }),
  imageUpdates: (refs) => request('/api/engine/images/updates', { method: 'POST', body: JSON.stringify({ refs }) }),
  cleanupPreview: () => request('/api/engine/cleanup'),
  cleanup: (what) => request('/api/engine/cleanup', { method: 'POST', body: JSON.stringify(what) }),
  templates: () => request('/api/templates'),
  saveTemplate: (name, hint, service) => request('/api/templates', { method: 'POST', body: JSON.stringify({ name, hint, service }) }),
  removeTemplate: (id) => request(`/api/templates/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  restore: (backup, only, templates) => request('/api/restore', { method: 'POST', body: JSON.stringify({ backup, only, templates }) }),
  selfSigned: (names) => request('/api/tls/self-signed', { method: 'POST', body: JSON.stringify({ names }) }),
  inspectCertificate: (cert, key) => request('/api/tls/inspect', { method: 'POST', body: JSON.stringify({ cert, key }) }),
  manageInfo: (containerId, kind) => request(`/api/containers/${containerId}/manage/${kind}`),
  manage: (containerId, kind, body) => request(`/api/containers/${containerId}/manage/${kind}`, { method: 'POST', body: JSON.stringify(body) }),
  validate: (yaml, env, files) => request('/api/validate', { method: 'POST', body: JSON.stringify({ yaml, env, files }) }),
  // Streams the progress of building a release. Resolves with { id, file, bytes } or null when it failed.
  async release(body, onChunk) {
    let all = '';
    await stream('/api/release', body, (text) => { all += text; onChunk(text); });
    const m = all.match(/\[release (\{.*\})\]\s*$/);
    return m ? JSON.parse(m[1]) : null;
  },
  deploy: (stack, services, options, onChunk) => stream('/api/deploy', { stack, services, ...options }, onChunk),
  down: (name, volumes, onChunk) => stream('/api/down', { name, volumes }, onChunk),
};

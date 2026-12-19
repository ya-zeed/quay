async function request(path, options = {}) {
  let res;
  try {
    res = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...options });
  } catch {
    throw new Error('The Quay server is not answering. Check that it is still running.');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

export const api = {
  loadStack: () => request('/api/stack'),
  saveStack: (stack) => request('/api/stack', { method: 'PUT', body: JSON.stringify(stack) }),
  runtime: () => request('/api/runtime'),
  action: (containerId, action) => request(`/api/containers/${containerId}/${action}`, { method: 'POST' }),
  importDocker: () => request('/api/import/docker'),
  validate: (yaml, env) => request('/api/validate', { method: 'POST', body: JSON.stringify({ yaml, env }) }),
  // Streams the output of `docker compose up -d`; resolves with the exit code.
  async deploy(stack, services, onChunk) {
    const res = await fetch('/api/deploy', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stack, services }),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || `Deploy failed (${res.status})`);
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
  },
};

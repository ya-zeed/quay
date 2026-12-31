// The traffic monitor: which services have one, and how to sign in to a broker.
import { expand, mqttSettings, mqttUsers } from './manage.js';

export const hasTraffic = (kind) => kind === 'mqtt' || kind === 'minio';

/**
 * Logins that open a broker, the likeliest first: the users Quay keeps on it, then those the
 * other services on the canvas use for it. Each is { username, password, from }.
 */
export function mqttLogins(stack, broker) {
  const out = [];
  const add = (username, password, from) => {
    if (username && !out.some((l) => l.username === username && l.password === password)) out.push({ username, password, from });
  };
  const value = (svc, key) => expand(stack, svc, svc.env.find((e) => e.key === key)?.value || '');
  for (const u of mqttUsers(broker)) add(u.name, value(broker, `MQTT_USER_${u.name}`), broker.id);
  for (const svc of stack.services) {
    if (svc.id === broker.id) continue;
    for (const e of svc.env) {
      const url = /^(?:mqtts?|tcp|ssl|wss?):\/\/(?:([^:@/]*)(?::([^@/]*))?@)?([^:/?]+)/i.exec(value(svc, e.key));
      if (!url || ![broker.id, broker.containerName].includes(url[3])) continue;
      const plain = (v) => { try { return decodeURIComponent(v); } catch { return v; } };
      if (url[1]) add(plain(url[1]), plain(url[2] || ''), svc.id);
      // MQTT_URL is usually next to MQTT_USERNAME and MQTT_PASSWORD.
      const stem = e.key.replace(/_?(URL|URI|HOST|BROKER|SERVER|ADDRESS|ENDPOINT)$/i, '');
      for (const [u, p] of [['USERNAME', 'PASSWORD'], ['USER', 'PASSWORD'], ['USER', 'PASS'], ['LOGIN', 'PASSWORD']]) {
        if (svc.env.some((x) => x.key === `${stem}_${u}`)) add(value(svc, `${stem}_${u}`), value(svc, `${stem}_${p}`), svc.id);
      }
    }
  }
  return out;
}

/** Whether a broker can only be reached encrypted. */
export const onlyTls = (broker) => mqttSettings(broker).tls && !mqttSettings(broker).plain;

/** Whether a topic fits a filter with + and #. Text without either matches anywhere in the topic. */
export function topicMatches(filter, topic) {
  if (!filter) return true;
  if (!/[+#]/.test(filter)) return topic.toLowerCase().includes(filter.toLowerCase());
  const [f, t] = [filter.split('/'), topic.split('/')];
  for (let i = 0; i < f.length; i += 1) {
    if (f[i] === '#') return true;
    if (i >= t.length || (f[i] !== '+' && f[i] !== t[i])) return false;
  }
  return f.length === t.length;
}

// A simulated Samsung phone, managed through Google: it enrols with an enrolment token,
// applies the policy it is given, carries out commands, receives Firebase messages, and
// reports back. It shows what arrived; it does not run Android.
import crypto from 'node:crypto';
import { call, createSim, forDisplay, listen, now, sleep, subscribe } from './common.mjs';

const GOOGLE = (process.env.GOOGLE_URL || '').trim().replace(/\/+$/, '');
const TOKEN = (process.env.ENROLLMENT_TOKEN || '').trim();

const sim = createSim('samsung', [
  { id: 'enrolled', title: 'Enrolled through Google', detail: 'Not enrolled yet.' },
  { id: 'settings', title: 'Settings received', detail: 'No policy or message has arrived yet.' },
  { id: 'answers', title: 'Reported back', detail: 'Nothing has been reported yet.' },
]);
const m = sim.memory;
m.id ||= crypto.randomBytes(8).toString('hex');
m.serial ||= `R5C${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
m.fcm ||= `fcm:${crypto.randomBytes(12).toString('base64url')}:APA91b${crypto.randomBytes(80).toString('base64url')}`;
sim.save();

const info = {
  apiLevel: 36,
  hardwareInfo: { brand: 'samsung', manufacturer: 'samsung', model: 'SM-S938B', hardware: 'qcom', serialNumber: m.serial, deviceBasebandVersion: 'S938BXXU1' },
  softwareInfo: { androidVersion: '16', androidBuildNumber: 'BP2A.250605.031', securityPatchLevel: '2026-12-01', primaryLanguageCode: 'ar-SA', androidDevicePolicyVersionName: 'simulated' },
  networkInfo: { networkOperatorName: 'Simulated' },
  memoryInfo: { totalRam: '12884901888', totalInternalStorage: '256000000000' },
};

const facts = () => {
  sim.facts = {
    serial: { label: 'Serial number', value: m.serial },
    fcm: { label: 'Firebase token', value: m.fcm, hint: 'Your server sends a message to this token to reach the phone.' },
    ...(m.name ? { name: { label: 'Device name at Google', value: m.name } } : {}),
  };
};
facts();

async function ask(path, body) {
  const answer = await call(`${GOOGLE}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  if (answer.status !== 200) throw new Error(`The Google simulator answered ${answer.status}.`);
  return JSON.parse(answer.body);
}

async function report(what, body) {
  try {
    await ask('/_sim/report', { name: m.name, ...body });
    sim.check('answers', 'ok', `Told Google that ${what}.`);
  } catch (err) {
    sim.check('answers', 'bad', `Could not report to Google. ${err.message}`);
  }
}

const DONE = { LOCK: 'locked its screen', REBOOT: 'restarted', RESET_PASSWORD: 'changed its screen lock', START_LOST_MODE: 'went into lost mode', STOP_LOST_MODE: 'left lost mode', CLEAR_APP_DATA: 'cleared app data', REQUEST_DEVICE_INFO: 'sent its details' };

function wipe(why) {
  delete m.name;
  sim.forget();
  facts();
  sim.check('enrolled', 'wait', `${why} The phone starts over as a new one.`);
  sim.check('settings', 'wait', 'The phone was wiped.');
  sim.say('The phone was wiped', { detail: why });
  connect();
}

async function handle(line) {
  if (line.type === 'policy') {
    const { name, version, ...settings } = line.policy;
    const id = name.split('/').pop();
    m.applied = { name, version };
    sim.receive({ id: 'policy', name: `${id}, version ${version}`, type: 'Policy', settings: forDisplay(settings) });
    const apps = (settings.applications || []).length;
    sim.check('settings', 'ok', `Policy “${id}”, version ${version}: ${Object.keys(settings).length} settings${apps ? `, ${apps} app${apps === 1 ? '' : 's'}` : ''}.`);
    sim.say('Policy arrived', { ok: true, detail: `${id}, version ${version}` });
    await report(`it applied policy version ${version}`, { applied: m.applied });
  } else if (line.type === 'command') {
    const { type } = line.command;
    sim.say(`Carried out ${type}`, { ok: true });
    await report(`it ${DONE[type] || `carried out ${type}`}`, { operation: line.operation });
    if (type === 'WIPE' || type === 'RELINQUISH_OWNERSHIP') wipe('The server sent a wipe command.');
  } else if (line.type === 'message') {
    const { notification, data } = line.message;
    sim.receive({ id: `fcm:${Date.now()}`, name: notification?.title || Object.keys(data || {}).join(', ') || 'Empty message', type: 'Message (FCM)', settings: forDisplay({ ...(notification ? { notification } : {}), ...(data ? { data } : {}) }) });
    if (!sim.received.some((r) => r.id === 'policy')) sim.check('settings', 'ok', 'A message arrived through Firebase.');
    sim.say('Message arrived', { ok: true, detail: notification?.title || '' });
  } else if (line.type === 'wipe') {
    if (m.name) wipe('The server deleted this device.');
  } else if (line.type === 'token') await enrol();
}

let hangUp = null;
/** Stays connected to Google, as every Android phone does. Reconnects when its name changes. */
function connect() {
  hangUp?.();
  let turn = Promise.resolve();
  hangUp = subscribe(`${GOOGLE}/_sim/courier?${new URLSearchParams({ id: m.id, fcm: m.fcm, name: m.name || '' })}`, {
    onUp: () => { if (m.name) sim.check('enrolled', 'ok', `Enrolled as ${m.name}.`); },
    onDown: (why) => { sim.check('enrolled', 'bad', `Lost the Google simulator: ${why}. Trying again.`); },
    onLine: (line) => { turn = turn.then(() => handle(line)).catch((err) => sim.say('Could not handle what arrived', { ok: false, detail: err.message })); },
  });
}

async function enrol() {
  if (m.name) return true;
  // Without a token of its own the phone takes the newest one, as if someone scanned its QR code.
  const got = await ask('/_sim/enrol', { value: TOKEN, id: m.id, info });
  if (got.error === 'waiting') {
    sim.check('enrolled', 'wait', 'Waiting for your server to create an enrolment token. The phone uses the newest one by itself.');
    return false;
  }
  if (got.error) {
    sim.check('enrolled', 'bad', got.error);
    return false;
  }
  m.name = got.name;
  m.since = now();
  sim.save();
  facts();
  sim.check('enrolled', 'ok', `Enrolled as ${got.name}.`);
  sim.say('Enrolled', { ok: true, detail: got.name });
  if (!got.hasPolicy) sim.check('settings', 'wait', `Google has no policy called “${got.policyName.split('/').pop()}” yet. The phone applies it as soon as your server creates it.`);
  connect();
  return true;
}

sim.actions.enrol = async () => {
  if (!GOOGLE) return 'Link the phone to the Google simulator first.';
  delete m.name;
  sim.forget();
  const done = await enrol();
  if (!done) connect();
  return done ? 'The phone enrolled again.' : 'The phone is waiting for an enrolment token.';
};

listen(sim);

const had = sim.received.find((r) => r.id === 'policy');
if (had) sim.check('settings', 'ok', `Policy “${had.name}”, kept from before the restart.`);
if (!GOOGLE) {
  sim.check('enrolled', 'wait', 'The phone is not linked to a Google simulator. Link it in Quay and deploy it again.');
} else {
  connect();
  for (;;) {
    try {
      await enrol();
    } catch (err) {
      sim.check('enrolled', 'bad', err.message);
    }
    await sleep(10000);
  }
}

// Management actions inside a running database or cache: list and create databases and
// users, change passwords, flush a cache. Every action is one of a fixed set; names are
// checked against a strict pattern and values are passed as arguments or variables, never
// pasted into a shell command.
import { PassThrough } from 'node:stream';
import { STEP_PROVISIONER, simulatorCa } from '../shared/simulators.js';
import fs from 'node:fs';
import { getDocker } from './docker.js';

class Refused extends Error {
  constructor(message) {
    super(message);
    this.statusCode = 400;
  }
}
const refuse = (message) => new Refused(message);

async function containerEnv(container) {
  const inspect = await container.inspect();
  if (!inspect.State?.Running) throw refuse('The container is not running. Start it first.');
  const env = {};
  for (const line of inspect.Config?.Env || []) {
    const i = line.indexOf('=');
    if (i > 0) env[line.slice(0, i)] = line.slice(i + 1);
  }
  return env;
}

/** Runs one command in a container and returns its exit code and output. */
async function run(container, { cmd, env = [], user, timeout = 20000 }) {
  const docker = await getDocker();
  const exec = await container.exec({ Cmd: cmd, Env: env, User: user, AttachStdout: true, AttachStderr: true });
  const stream = await exec.start({ hijack: true, stdin: false });
  const out = [];
  const err = [];
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  stdout.on('data', (c) => out.push(c));
  stderr.on('data', (c) => err.push(c));
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      stream.destroy();
      reject(new Error('The command took too long and was stopped.'));
    }, timeout);
    docker.modem.demuxStream(stream, stdout, stderr);
    stream.on('end', () => {
      clearTimeout(timer);
      resolve();
    });
    stream.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
  });
  const { ExitCode } = await exec.inspect();
  return { code: ExitCode, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') };
}

const text = (value, what, max = 256) => {
  if (typeof value !== 'string' || !value.length) throw refuse(`${what} is missing.`);
  if (value.length > max || /[\0\r\n]/.test(value)) throw refuse(`${what} cannot contain line breaks and must be at most ${max} characters.`);
  return value;
};

// ---- PostgreSQL ---------------------------------------------------------------------------

const PG_NAME = /^[a-z_][a-z0-9_]{0,62}$/;
const pgName = (value, what) => {
  if (!PG_NAME.test(value || '')) throw refuse(`${what} can use lowercase letters, digits and underscores, and must start with a letter or underscore.`);
  return `"${value}"`;
};
const pgText = (value, what) => `'${text(value, what).replace(/'/g, "''")}'`;
const PG_PROTECTED = new Set(['postgres', 'template0', 'template1']);

async function psql(container, env, statements, database = 'template1') {
  // Inside the official image the local socket trusts the superuser, so no password is needed.
  const cmd = ['psql', '-X', '-U', env.POSTGRES_USER || 'postgres', '-d', database, '-v', 'ON_ERROR_STOP=1', '-At', '-F', '\t'];
  for (const sql of statements) cmd.push('-c', sql);
  const result = await run(container, { cmd });
  if (result.code !== 0) {
    const line = (result.stderr || result.stdout).split('\n').find((l) => /ERROR|FATAL|error/.test(l)) || result.stderr.trim() || 'psql failed.';
    throw refuse(line.replace(/^.*?(ERROR|FATAL):\s*/, '').trim());
  }
  return result.stdout;
}

export const NANO_SCHEMA = fs.readFileSync(new URL('./nanomdm-schema.sql', import.meta.url), 'utf8');
const NANO_TABLES = [...NANO_SCHEMA.matchAll(/^CREATE TABLE (\w+)/gm)].map((m) => m[1]);

/** Whether a database holds NanoMDM's tables: 'ready', 'empty', or 'taken' when other tables have those names. */
async function nanoState(container, env, database) {
  pgName(database, 'The database name');
  const known = (await psql(container, env, [`SELECT datname FROM pg_database WHERE datname = ${pgText(database, 'The database name')}`])).trim();
  if (!known) return { state: 'missing', taken: [] };
  const out = await psql(container, env, [`SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename IN (${NANO_TABLES.map((t) => `'${t}'`).join(', ')})`], database);
  const have = out.split('\n').filter(Boolean);
  return { state: have.length === NANO_TABLES.length ? 'ready' : have.length ? 'taken' : 'empty', taken: have };
}

const postgres = {
  async info(container) {
    const env = await containerEnv(container);
    const out = await psql(container, env, [
      'SHOW server_version',
      "SELECT '--'",
      'SELECT d.datname, pg_database_size(d.datname), r.rolname FROM pg_database d JOIN pg_roles r ON r.oid = d.datdba WHERE NOT d.datistemplate ORDER BY 1',
      "SELECT '--'",
      "SELECT rolname, rolsuper FROM pg_roles WHERE rolcanlogin AND rolname !~ '^pg_' ORDER BY 1",
    ]);
    const [version, dbs, users] = out.split('\n--\n');
    const rows = (block) => (block || '').split('\n').filter(Boolean).map((l) => l.split('\t'));
    return {
      version: (version || '').trim(),
      mainUser: env.POSTGRES_USER || 'postgres',
      databases: rows(dbs).map(([name, size, owner]) => ({ name, size: Number(size), owner, protected: PG_PROTECTED.has(name) })),
      users: rows(users).map(([name, superuser]) => ({ name, superuser: superuser === 't' })),
    };
  },
  async act(container, { action, name, owner, password, database, user }) {
    const env = await containerEnv(container);
    if (action === 'nanoState') return nanoState(container, env, database);
    if (action === 'nanoTables') {
      const who = pgName(user, 'The user name');
      let now = await nanoState(container, env, database);
      if (now.state === 'missing') {
        await postgres.act(container, { action: 'createDatabase', name: database, owner: user });
        now = { state: 'empty' };
      }
      if (now.state === 'ready') return `${database} has NanoMDM’s tables already.`;
      if (now.state === 'taken') throw refuse(`${database} already has other tables called ${now.taken.join(', ')}. NanoMDM needs a database of its own.`);
      // The whole file runs as one step, so a failure leaves nothing behind. NanoMDM's user owns the tables.
      await psql(container, env, [`GRANT ALL ON SCHEMA public TO ${who}`, `SET ROLE ${who}`, NANO_SCHEMA], database);
      return `Created NanoMDM’s tables in ${database}.`;
    }
    if (action === 'createDatabase') {
      await psql(container, env, [`CREATE DATABASE ${pgName(name, 'The database name')}${owner ? ` OWNER ${pgName(owner, 'The owner')}` : ''}`]);
      return `Created database ${name}.`;
    }
    if (action === 'dropDatabase') {
      if (PG_PROTECTED.has(name)) throw refuse(`${name} is a system database and stays.`);
      await psql(container, env, [`DROP DATABASE ${pgName(name, 'The database name')} WITH (FORCE)`]);
      return `Deleted database ${name}.`;
    }
    if (action === 'createUser') {
      await psql(container, env, [`CREATE ROLE ${pgName(name, 'The user name')} LOGIN PASSWORD ${pgText(password, 'The password')}`]);
      if (database) await postgres.act(container, { action: 'grant', database, user: name });
      return database ? `Created user ${name} with full access to ${database}.` : `Created user ${name}.`;
    }
    if (action === 'setPassword') {
      await psql(container, env, [`ALTER ROLE ${pgName(name, 'The user name')} PASSWORD ${pgText(password, 'The password')}`]);
      return `Changed the password of ${name}.`;
    }
    if (action === 'dropUser') {
      if (name === (env.POSTGRES_USER || 'postgres')) throw refuse(`${name} is the main user of this database and stays.`);
      await psql(container, env, [`DROP ROLE ${pgName(name, 'The user name')}`]);
      return `Deleted user ${name}.`;
    }
    if (action === 'grant') {
      const db = pgName(database, 'The database name');
      const who = pgName(user, 'The user name');
      await psql(container, env, [`GRANT ALL PRIVILEGES ON DATABASE ${db} TO ${who}`]);
      // Since PostgreSQL 15 a user also needs rights on the public schema to create tables.
      await psql(container, env, [`GRANT ALL ON SCHEMA public TO ${who}`], database);
      return `${user} now has full access to ${database}.`;
    }
    throw refuse('Unknown action.');
  },
};

// ---- MySQL and MariaDB --------------------------------------------------------------------

const MY_NAME = /^[A-Za-z0-9_]{1,64}$/;
const myName = (value, what) => {
  if (!MY_NAME.test(value || '')) throw refuse(`${what} can use letters, digits and underscores.`);
  return value;
};
const myHost = (value) => {
  const host = value || '%';
  if (!/^[A-Za-z0-9_.%:-]{1,255}$/.test(host)) throw refuse('The host part of the user is not valid.');
  return host;
};
const myText = (value, what) => `'${text(value, what).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
const MY_SYSTEM_DB = new Set(['mysql', 'information_schema', 'performance_schema', 'sys']);
const MY_SYSTEM_USER = new Set(['mysql.sys', 'mysql.session', 'mysql.infoschema', 'mariadb.sys', 'healthcheck']);

async function mysqlRun(container, env, sql) {
  const rootPassword = env.MYSQL_ROOT_PASSWORD ?? env.MARIADB_ROOT_PASSWORD ?? '';
  // MariaDB 11 ships its client as "mariadb"; MySQL ships "mysql". The statement travels in a
  // variable, so the shell never parses it.
  const result = await run(container, {
    cmd: ['sh', '-c', 'if command -v mariadb >/dev/null 2>&1; then c=mariadb; else c=mysql; fi; exec "$c" -uroot -N -B -e "$QUAY_SQL"'],
    env: [`MYSQL_PWD=${rootPassword}`, `QUAY_SQL=${sql}`],
  });
  if (result.code !== 0) {
    const line = result.stderr.split('\n').find((l) => /^ERROR/.test(l)) || result.stderr.trim() || 'The database client failed.';
    if (/Access denied/.test(line)) throw refuse('The root password in this container no longer matches the database, so Quay cannot sign in.');
    throw refuse(line.replace(/^ERROR \d+ \([^)]*\)( at line \d+)?:\s*/, '').trim());
  }
  return result.stdout;
}

const mysql = {
  async info(container) {
    const env = await containerEnv(container);
    const rows = async (sql) => (await mysqlRun(container, env, sql)).split('\n').filter(Boolean).map((l) => l.split('\t'));
    const version = await rows('SELECT VERSION()');
    const dbs = await rows(
      'SELECT s.schema_name, COALESCE(SUM(t.data_length + t.index_length), 0) FROM information_schema.schemata s ' +
        'LEFT JOIN information_schema.tables t ON t.table_schema = s.schema_name GROUP BY s.schema_name ORDER BY 1',
    );
    const users = await rows('SELECT user, host FROM mysql.user ORDER BY 1, 2');
    return {
      version: version[0]?.[0] || '',
      mainUser: 'root',
      databases: dbs.filter(([name]) => !MY_SYSTEM_DB.has(name)).map(([name, size]) => ({ name, size: Number(size), owner: '', protected: false })),
      users: users.filter(([name]) => name && !MY_SYSTEM_USER.has(name)).map(([name, host]) => ({ name, host, superuser: name === 'root' })),
    };
  },
  async act(container, { action, name, host, password, database, user }) {
    const env = await containerEnv(container);
    const who = (n, h) => `'${myName(n, 'The user name')}'@'${myHost(h)}'`;
    if (action === 'createDatabase') {
      await mysqlRun(container, env, `CREATE DATABASE \`${myName(name, 'The database name')}\` CHARACTER SET utf8mb4`);
      return `Created database ${name}.`;
    }
    if (action === 'dropDatabase') {
      if (MY_SYSTEM_DB.has(name)) throw refuse(`${name} is a system database and stays.`);
      await mysqlRun(container, env, `DROP DATABASE \`${myName(name, 'The database name')}\``);
      return `Deleted database ${name}.`;
    }
    if (action === 'createUser') {
      await mysqlRun(container, env, `CREATE USER ${who(name, host)} IDENTIFIED BY ${myText(password, 'The password')}`);
      if (database) await mysql.act(container, { action: 'grant', database, user: name, host });
      return database ? `Created user ${name} with full access to ${database}.` : `Created user ${name}.`;
    }
    if (action === 'setPassword') {
      // Changing root here would lock Quay out until the next deploy, so root is set through the variable.
      if (name === 'root') throw refuse('Change the root password in Variables, then redeploy.');
      await mysqlRun(container, env, `ALTER USER ${who(name, host)} IDENTIFIED BY ${myText(password, 'The password')}`);
      return `Changed the password of ${name}.`;
    }
    if (action === 'dropUser') {
      if (name === 'root') throw refuse('root is the main user of this database and stays.');
      await mysqlRun(container, env, `DROP USER ${who(name, host)}`);
      return `Deleted user ${name}.`;
    }
    if (action === 'grant') {
      await mysqlRun(container, env, `GRANT ALL PRIVILEGES ON \`${myName(database, 'The database name')}\`.* TO ${who(user, host)}`);
      return `${user} now has full access to ${database}.`;
    }
    throw refuse('Unknown action.');
  },
};

// ---- Redis --------------------------------------------------------------------------------

async function redisCli(container, args) {
  // The password, when Quay set one, is in the container's REDIS_PASSWORD variable.
  const result = await run(container, {
    cmd: ['sh', '-c', 'if [ -n "$REDIS_PASSWORD" ]; then export REDISCLI_AUTH="$REDIS_PASSWORD"; fi; exec redis-cli "$@"', 'redis-cli', ...args],
  });
  const out = result.stdout.trim();
  // Only the reply itself counts: INFO lists past NOAUTH errors among its statistics.
  const refused = /^(\(error\) )?(NOAUTH|WRONGPASS)|^AUTH failed/;
  if (refused.test(out) || refused.test(result.stderr.trim())) {
    throw refuse('This Redis asks for a password Quay does not know. Set the password from this panel and redeploy, so Quay and Redis agree.');
  }
  if (result.code !== 0 || /^\(error\)|^ERR /.test(out)) throw refuse(out.replace(/^\(error\)\s*/, '') || result.stderr.trim() || 'redis-cli failed.');
  return out;
}

const redis = {
  async info(container) {
    await containerEnv(container);
    const raw = await redisCli(container, ['INFO']);
    const map = {};
    for (const line of raw.split('\n')) {
      const i = line.indexOf(':');
      if (i > 0 && !line.startsWith('#')) map[line.slice(0, i)] = line.slice(i + 1).trim();
    }
    const databases = Object.entries(map)
      .filter(([key]) => /^db\d+$/.test(key))
      .map(([key, value]) => ({ index: Number(key.slice(2)), keys: Number(/keys=(\d+)/.exec(value)?.[1] || 0), expiring: Number(/expires=(\d+)/.exec(value)?.[1] || 0) }));
    return {
      version: map.redis_version || map.valkey_version || '',
      uptimeSeconds: Number(map.uptime_in_seconds || 0),
      clients: Number(map.connected_clients || 0),
      memory: map.used_memory_human || '',
      memoryLimit: map.maxmemory && map.maxmemory !== '0' ? map.maxmemory_human : '',
      appendOnly: map.aof_enabled === '1',
      lastSave: Number(map.rdb_last_save_time || 0) * 1000,
      lastSaveOk: map.rdb_last_bgsave_status !== 'err',
      keys: databases.reduce((sum, d) => sum + d.keys, 0),
      databases,
    };
  },
  async act(container, { action }) {
    await containerEnv(container);
    if (action === 'save') {
      await redisCli(container, ['BGSAVE']);
      return 'Redis is writing a snapshot to disk.';
    }
    if (action === 'flushAll') {
      await redisCli(container, ['FLUSHALL']);
      return 'Deleted every key.';
    }
    throw refuse('Unknown action.');
  },
};

// step-ca keeps its public certificates in its data folder. Reading them lets NanoMDM
// trust the devices step-ca issues certificates to. Only the public files are read.
const stepCa = {
  async info(container) {
    const out = await run(container, { cmd: ['sh', '-c', 'cat "$STEPPATH/certs/root_ca.crt" "$STEPPATH/certs/intermediate_ca.crt" 2>/dev/null || cat /home/step/certs/root_ca.crt /home/step/certs/intermediate_ca.crt'] });
    if (out.code !== 0 || !/-----BEGIN CERTIFICATE-----/.test(out.stdout)) throw refuse('step-ca has not written its certificates yet. Wait until it has started once, then try again.');
    const list = await run(container, { cmd: ['sh', '-c', 'p=$(sed -n \'s/.*"address": *"[^"]*:\\([0-9]*\\)".*/\\1/p\' "${STEPPATH:-/home/step}/config/ca.json" | head -1); curl -fsk "https://127.0.0.1:${p:-9000}/provisioners?limit=100"'] });
    return { certificates: out.stdout, simulator: list.stdout.includes(`"name":"${STEP_PROVISIONER}"`) };
  },
  // One provisioner that issues certificates to the simulated phones after they attest, and
  // trusts the simulators' authority for that. The other provisioners stay as they are.
  async act(container, { action }) {
    if (!['addSimulator', 'removeSimulator'].includes(action)) throw refuse('Unknown action.');
    await containerEnv(container);
    const add = action === 'addSimulator';
    const have = (await stepCa.info(container)).simulator;
    if (have === add) return add ? 'step-ca already accepts the simulated phones.' : 'step-ca does not accept the simulated phones.';
    // The running configuration says how step-ca is managed; the variables only count at its first start.
    const config = JSON.parse((await run(container, { cmd: ['sh', '-c', 'cat "${STEPPATH:-/home/step}/config/ca.json"'] })).stdout);
    const remote = Boolean(config.authority?.enableAdmin);
    const names = config.dnsNames || [];
    const url = `https://${names.includes('localhost') ? 'localhost' : names[0] || 'localhost'}:${String(config.address || '').split(':').pop() || '9000'}`;
    const script = [
      'set -e', 'd=$(mktemp -d)', 'trap \'rm -rf "$d"\' EXIT', 'umask 077', 'printf %s "$QUAY_CA" > "$d/ca.pem"', 'P="${STEPPATH:-/home/step}"',
      'if [ -n "$DOCKER_STEPCA_INIT_PASSWORD" ]; then printf %s "$DOCKER_STEPCA_INIT_PASSWORD" > "$d/pw"; elif [ -n "$DOCKER_STEPCA_INIT_PASSWORD_FILE" ]; then cat "$DOCKER_STEPCA_INIT_PASSWORD_FILE" > "$d/pw"; else cat "$P/secrets/password" > "$d/pw"; fi',
      `set -- ${add ? `add ${STEP_PROVISIONER} --type ACME --challenge device-attest-01 --attestation-format apple --attestation-roots "$d/ca.pem"` : `remove ${STEP_PROVISIONER}`}`,
      remote
        ? 'step ca provisioner "$@" --admin-subject "${DOCKER_STEPCA_INIT_ADMIN_SUBJECT:-step}" --admin-provisioner "${DOCKER_STEPCA_INIT_PROVISIONER_NAME:-admin}" --admin-password-file "$d/pw" --ca-url "$QUAY_URL" --root "$P/certs/root_ca.crt" </dev/null'
        : 'step ca provisioner "$@" --ca-config "$P/config/ca.json" </dev/null; kill -HUP 1',
    ].join('\n');
    const out = await run(container, { cmd: ['sh', '-c', script], env: [`QUAY_CA=${simulatorCa()}`, `QUAY_URL=${url}`], timeout: 30000 });
    if (out.code !== 0) throw refuse(`step-ca did not ${add ? 'add' : 'remove'} the provisioner: ${(out.stderr || out.stdout).trim().split('\n').pop() || `exit code ${out.code}`}`);
    return add ? 'step-ca now accepts the simulated phones, through a provisioner of their own.' : 'step-ca no longer accepts the simulated phones.';
  },
};

// The simulated Apple and Google servers and phones. Each answers on a port inside its own
// container, so nothing has to be published to read it.
const SIM = 'http://127.0.0.1:8080/_sim';
const SIM_ACTIONS = new Set(['checkin', 'enrol', 'erase', 'clear', 'signin', 'profile', 'token', 'pushcert', 'link']);
const simulator = {
  async info(container) {
    await containerEnv(container);
    const out = await run(container, { cmd: ['wget', '-qO-', `${SIM}/state`], timeout: 8000 });
    if (out.code !== 0) throw refuse('The simulator is not answering yet. If this stays, look at its logs.');
    try {
      return JSON.parse(out.stdout);
    } catch {
      throw refuse('This container is not a simulator Quay knows. Deploy it again.');
    }
  },
  async act(container, { action, content = '' }) {
    if (!SIM_ACTIONS.has(action)) throw refuse('Unknown action.');
    // It travels as one argument of a command, which Linux limits to 128 KB.
    if (typeof content !== 'string' || !/^[A-Za-z0-9+/=]*$/.test(content) || content.length > 120000) throw refuse('The file is too large for an enrolment profile.');
    await containerEnv(container);
    const out = await run(container, { cmd: ['wget', '-qO-', `--post-data=${content}`, `${SIM}/do/${action}`], timeout: 30000 });
    if (out.code !== 0) throw refuse('The simulator did not do that. Its logs say why.');
    return JSON.parse(out.stdout).message;
  },
};

const ENGINES = { postgres, mysql, mariadb: mysql, redis, 'step-ca': stepCa, simulator };

export async function manageInfo(containerId, kind) {
  const engine = ENGINES[kind];
  if (!engine) throw refuse('This kind of service has nothing to manage from here.');
  const docker = await getDocker();
  if (!docker) throw new Error('Docker is not running.');
  return engine.info(docker.getContainer(containerId));
}

export async function manageAct(containerId, kind, body) {
  const engine = ENGINES[kind];
  if (!engine) throw refuse('This kind of service has nothing to manage from here.');
  const docker = await getDocker();
  if (!docker) throw new Error('Docker is not running.');
  return { message: await engine.act(docker.getContainer(containerId), body || {}) };
}

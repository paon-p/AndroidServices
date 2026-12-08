import { createHash, createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const deriveKey = promisify(scrypt);
const COOKIE = 'android_services_session';
const SESSION_AGE = 12 * 60 * 60;
const NAME = /^[a-z0-9][a-z0-9_.-]{2,31}$/;
const TOKEN = /^[a-zA-Z0-9_-]{43}$/;

export const servicePermissions = Object.freeze({
  files: '文件空间',
  downloads: '下载管理',
  crawler: '爱丽丝书屋爬虫',
  ai: '本地 AI（聊天、识图、生图与翻译）',
  speech: '语音工具'
});

export class AccountError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const digest = value => createHash('sha256').update(value).digest();

export function canAccess(account, permission) {
  if (!account || !account.enabled) return false;
  if (permission === 'portal') return true;
  if (permission === 'admin') return account.admin;
  return Object.hasOwn(servicePermissions, permission) && (account.admin || account.permissions.includes(permission));
}

export function sessionCookie(token) {
  return `${COOKIE}=${token || 'signed-out'}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${token ? SESSION_AGE : 31536000}`;
}

function sessionToken(headers) {
  const cookie = headers.cookie?.split(';').map(part => part.trim()).find(part => part.startsWith(`${COOKIE}=`));
  return cookie?.slice(COOKIE.length + 1);
}

function nameOf(input) {
  const username = typeof input === 'string' ? input.trim().toLowerCase() : '';
  if (!NAME.test(username)) throw new AccountError(400, '用户名须为 3 至 32 位小写字母、数字、点、下划线或连字符，并以字母或数字开头。');
  return username;
}

function permissionsOf(value) {
  if (!Array.isArray(value) || value.length > Object.keys(servicePermissions).length ||
      value.some(permission => typeof permission !== 'string' || !Object.hasOwn(servicePermissions, permission))) {
    throw new AccountError(400, '请选择有效的服务权限。');
  }
  return [...new Set(value)].sort();
}

async function makeHash(secret) {
  if (typeof secret !== 'string' || secret.length < 8 || secret.length > 128) {
    throw new AccountError(400, '密码长度须为 8 至 128 个字符。');
  }
  const salt = randomBytes(16).toString('hex');
  const key = await deriveKey(secret, salt, 32);
  return `${salt}:${key.toString('hex')}`;
}

async function matchesHash(secret, value) {
  const [salt, stored] = value.split(':');
  const key = await deriveKey(secret, salt, 32);
  return timingSafeEqual(key, Buffer.from(stored, 'hex'));
}

function view(row) {
  return {
    username: row.username,
    enabled: Boolean(row.enabled),
    admin: false,
    permissions: JSON.parse(row.permissions)
  };
}

export function createAccounts(db, ownerName, ownerPassword) {
  const owner = { username: ownerName, enabled: true, admin: true, permissions: Object.keys(servicePermissions) };
  const ownerDigest = digest(ownerPassword);
  const ownerCredentials = digest(`${ownerName}:${ownerPassword}`);
  const sessionHash = token => createHmac('sha256', ownerCredentials).update(token).digest('hex');
  db.exec(`
    CREATE TABLE IF NOT EXISTS accounts (
      username TEXT PRIMARY KEY,
      secret_hash TEXT NOT NULL,
      permissions TEXT NOT NULL,
      enabled INTEGER NOT NULL CHECK(enabled IN (0, 1))
    ) STRICT;
    CREATE TABLE IF NOT EXISTS account_sessions (
      token_hash TEXT PRIMARY KEY,
      username TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS account_sessions_username ON account_sessions(username);
  `);
  const find = db.prepare('SELECT * FROM accounts WHERE username = ?');
  const all = db.prepare('SELECT * FROM accounts ORDER BY username');
  const insert = db.prepare('INSERT INTO accounts VALUES (?, ?, ?, ?)');
  const update = db.prepare('UPDATE accounts SET secret_hash = ?, permissions = ?, enabled = ? WHERE username = ?');
  const remove = db.prepare('DELETE FROM accounts WHERE username = ?');
  const activeSession = db.prepare('SELECT username FROM account_sessions WHERE token_hash = ? AND expires_at > ?');
  const startSession = db.prepare('INSERT INTO account_sessions VALUES (?, ?, ?)');
  const endSession = db.prepare('DELETE FROM account_sessions WHERE token_hash = ?');
  const revoke = db.prepare('DELETE FROM account_sessions WHERE username = ?');
  const clearExpired = db.prepare('DELETE FROM account_sessions WHERE expires_at <= ?');
  const now = () => Math.floor(Date.now() / 1000);

  function current(username) {
    if (username === owner.username) return owner;
    const row = find.get(username);
    return row?.enabled ? view(row) : null;
  }

  async function passwordLogin(username, secret) {
    if (typeof username !== 'string' || username.length > 128 || typeof secret !== 'string' || !secret || secret.length > 256) return null;
    if (username === owner.username) return timingSafeEqual(digest(secret), ownerDigest) ? owner : null;
    const name = username.trim().toLowerCase();
    const row = find.get(name);
    if (!row?.enabled || !await matchesHash(secret, row.secret_hash)) return null;
    const latest = find.get(name);
    return latest?.enabled && latest.secret_hash === row.secret_hash ? view(latest) : null;
  }

  function identify(headers) {
    const token = sessionToken(headers);
    if (token !== undefined) {
      const row = TOKEN.test(token) && activeSession.get(sessionHash(token), now());
      return row ? current(row.username) : null;
    }
    const match = /^Basic ([a-z0-9+/]{1,1024}={0,2})$/i.exec(headers.authorization || '');
    if (!match) return null;
    const credentials = digest(Buffer.from(match[1], 'base64'));
    return timingSafeEqual(credentials, ownerCredentials) ? owner : null;
  }

  function logout(headers) {
    const token = sessionToken(headers);
    if (TOKEN.test(token || '')) endSession.run(sessionHash(token));
  }

  async function login(headers, input) {
    const account = await passwordLogin(input?.username, input?.secret);
    if (!account) throw new AccountError(401, '用户名或密码不正确，或账号已停用。');
    const token = randomBytes(32).toString('base64url');
    const timestamp = now();
    clearExpired.run(timestamp);
    logout(headers);
    startSession.run(sessionHash(token), account.username, timestamp + SESSION_AGE);
    return token;
  }

  function editable(username) {
    const name = nameOf(username);
    if (name === owner.username.toLowerCase()) throw new AccountError(403, '内置管理员账号通过设备配置维护。');
    return name;
  }

  function changeTransaction(action) {
    db.exec('BEGIN IMMEDIATE');
    try {
      action();
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  async function create(input) {
    const username = editable(input?.username);
    const permissions = permissionsOf(input?.permissions);
    const hash = await makeHash(input?.secret);
    if (find.get(username)) throw new AccountError(409, '用户名已存在。');
    insert.run(username, hash, JSON.stringify(permissions), 1);
    return view(find.get(username));
  }

  async function edit(username, input) {
    const name = editable(username);
    const permissions = permissionsOf(input?.permissions);
    if (typeof input?.enabled !== 'boolean') throw new AccountError(400, '账号状态无效。');
    const hash = input.secret === undefined ? null : await makeHash(input.secret);
    changeTransaction(() => {
      const row = find.get(name);
      if (!row) throw new AccountError(404, '找不到该账号。');
      update.run(hash ?? row.secret_hash, JSON.stringify(permissions), Number(input.enabled), name);
      if (hash || !input.enabled) revoke.run(name);
    });
    return view(find.get(name));
  }

  function deleteAccount(username) {
    const name = editable(username);
    changeTransaction(() => {
      if (!remove.run(name).changes) throw new AccountError(404, '找不到该账号。');
      revoke.run(name);
    });
  }

  return { identify, login, logout, list: () => [owner, ...all.all().map(view)], create, edit, deleteAccount };
}

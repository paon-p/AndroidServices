import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { canAccess, createAccounts, servicePermissions, sessionCookie } from './accounts.mjs';

test('existing administrator credentials and session sign-out coexist', async () => {
  using db = new DatabaseSync(':memory:');
  const accounts = createAccounts(db, 'admin', 'owner-test-secret');
  const basic = { authorization: 'Basic ' + Buffer.from('admin:owner-test-secret').toString('base64') };
  assert.equal(canAccess(accounts.identify(basic), 'admin'), true);
  assert.equal(accounts.identify({ authorization: 'Basic invalid' }), null);
  const token = await accounts.login({}, { username: 'admin', secret: 'owner-test-secret' });
  const cookie = sessionCookie(token).split(';')[0];
  assert.equal(canAccess(accounts.identify({ cookie }), 'admin'), true);
  accounts.logout({ cookie });
  assert.equal(accounts.identify({ ...basic, cookie }), null);
  assert.equal(accounts.identify({ ...basic, cookie: sessionCookie().split(';')[0] }), null);
  assert.equal(canAccess(accounts.identify(basic), 'admin'), true);
});

test('ordinary account grants take effect immediately and credentials can be revoked', async () => {
  using db = new DatabaseSync(':memory:');
  const accounts = createAccounts(db, 'admin', 'owner-test-secret');
  const member = { username: 'Reader', secret: 'member-test-secret', permissions: ['ai'] };
  assert.deepEqual(await accounts.create(member), {
    username: 'reader', permissions: ['ai'], admin: false, enabled: true
  });
  assert.throws(() => accounts.deleteAccount('Admin'), { status: 403 });
  await assert.rejects(accounts.create({ ...member, permissions: ['admin'] }), { status: 400 });
  await assert.rejects(accounts.create(member), { status: 409 });
  await assert.rejects(accounts.login({}, { ...member, secret: 'unknown-secret' }), { status: 401 });
  const token = await accounts.login({}, member);
  const headers = { cookie: sessionCookie(token).split(';')[0] };
  assert.equal(canAccess(accounts.identify(headers), 'portal'), true);
  assert.equal(canAccess(accounts.identify(headers), 'admin'), false);
  for (const grant of Object.keys(servicePermissions)) {
    assert.equal(canAccess(accounts.identify(headers), grant), grant === 'ai');
  }
  await accounts.edit('reader', { ...member, secret: undefined, permissions: ['speech'], enabled: true });
  assert.equal(canAccess(accounts.identify(headers), 'ai'), false);
  assert.equal(canAccess(accounts.identify(headers), 'speech'), true);
  await accounts.edit('reader', { permissions: ['speech'], enabled: false });
  assert.equal(accounts.identify(headers), null);
  await assert.rejects(accounts.login({}, member), { status: 401 });
  await accounts.edit('reader', { permissions: ['files'], enabled: true, secret: 'updated-test-secret' });
  await assert.rejects(accounts.login({}, member), { status: 401 });
  const changed = await accounts.login({}, { ...member, secret: 'updated-test-secret' });
  const changedHeaders = { cookie: sessionCookie(changed).split(';')[0] };
  assert.equal(canAccess(accounts.identify(changedHeaders), 'files'), true);
  accounts.deleteAccount('reader');
  assert.equal(accounts.identify(changedHeaders), null);
  assert.equal(accounts.list().length, 1);
});

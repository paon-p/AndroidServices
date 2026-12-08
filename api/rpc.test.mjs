import test from 'node:test';
import assert from 'node:assert/strict';
import { authorizeRpc, RpcPermissionError } from './rpc.mjs';

test('adds the secret to supported aria2 methods', () => {
  assert.deepEqual(authorizeRpc({ jsonrpc:'2.0', id:1, method:'aria2.getVersion', params:[] }, 'secret').params, ['token:secret']);
});
test('authorizes nested multicall entries independently', () => {
  const request = authorizeRpc({ method:'system.multicall', params:[[{ methodName:'aria2.getGlobalStat', params:[] }, { method:'system.listMethods' }]] }, 'secret');
  assert.deepEqual(request.params[0][0].params, ['token:secret']);
  assert.deepEqual(request.params[0][1].params, []);
});
test('rejects methods that could stop or reconfigure the daemon', () => {
  assert.throws(() => authorizeRpc({ method:'aria2.shutdown', params:[] }, 'secret'), /not allowed/);
  assert.throws(() => authorizeRpc({ method:'aria2.getVersion', params:'bad' }, 'secret'), /parameters/);
});
test('download grants confine public URL tasks to the shared download directory and proxy', () => {
  const directory = '/data/shared/downloads';
  const queued = authorizeRpc({
    method: 'aria2.addUri', params: [['https://example.org/book.txt'], { out: '中文.txt', pause: 'true' }]
  }, 'secret', directory);
  assert.equal(queued.params[2].dir, directory);
  assert.match(queued.params[2]['all-proxy'], /^http:\/\/127\.0\.0\.1:/);
  assert.equal(queued.params[2]['follow-torrent'], 'false');
  assert.throws(() => authorizeRpc({
    method: 'aria2.addUri', params: [['http://127.0.0.1/resource']]
  }, 'secret', directory), RpcPermissionError);
  assert.throws(() => authorizeRpc({
    method: 'aria2.addUri', params: [['https://example.org/'], { dir: '/data' }]
  }, 'secret', directory), RpcPermissionError);
  assert.throws(() => authorizeRpc({
    method: 'system.multicall', params: [[{
      method: 'aria2.getVersion', methodName: 'aria2.changeGlobalOption', params: [{}]
    }]]
  }, 'secret', directory), RpcPermissionError);
});

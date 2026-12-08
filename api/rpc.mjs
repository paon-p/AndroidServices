const allowed = new Set([
  'aria2.getVersion', 'aria2.getGlobalStat', 'aria2.tellActive', 'aria2.tellWaiting',
  'aria2.tellStopped', 'aria2.tellStatus', 'aria2.getOption', 'aria2.getGlobalOption',
  'aria2.getFiles', 'aria2.getUris', 'aria2.getPeers', 'aria2.getServers',
  'aria2.getSessionInfo', 'aria2.addUri', 'aria2.addTorrent', 'aria2.addMetalink',
  'aria2.pause', 'aria2.pauseAll', 'aria2.forcePause', 'aria2.forcePauseAll',
  'aria2.unpause', 'aria2.unpauseAll', 'aria2.remove', 'aria2.forceRemove',
  'aria2.removeDownloadResult', 'aria2.purgeDownloadResult', 'aria2.changeOption',
  'aria2.changeGlobalOption', 'aria2.changePosition', 'aria2.changeUri', 'aria2.saveSession',
  'system.listMethods', 'system.listNotifications', 'system.multicall'
]);

const adminMethods = new Set([
  'aria2.addTorrent', 'aria2.addMetalink', 'aria2.changeUri', 'aria2.changeOption',
  'aria2.changeGlobalOption', 'aria2.saveSession'
]);
const taskOptions = new Set(['out', 'pause', 'split', 'max-connection-per-server', 'max-download-limit']);

export class RpcPermissionError extends Error {}

function downloadParams(params, directory) {
  const [uris, options = {}] = params;
  if (params.length > 2 || !Array.isArray(uris) || !uris.length || !uris.every(publicDownloadUrl)) {
    throw new RpcPermissionError('普通账号可添加公开的 HTTP 或 HTTPS 下载链接。');
  }
  if (!options || typeof options !== 'object' || Array.isArray(options) ||
      Object.entries(options).some(([key, value]) => !taskOptions.has(key) || typeof value !== 'string')) {
    throw new RpcPermissionError('当前账号可设置文件名、暂停状态、连接数和下载限速。');
  }
  if (options.out !== undefined && (!options.out || /^\.+$|[/\\\x00-\x1f\x7f]/.test(options.out))) {
    throw new RpcPermissionError('请输入不含目录的文件名。');
  }
  return [uris.map(uri => publicDownloadUrl(uri).href), {
    ...options,
    dir: directory,
    'all-proxy': `http://127.0.0.1:${downloadProxyPort}`,
    'http-proxy': '',
    'https-proxy': '',
    'ftp-proxy': '',
    'no-proxy': '',
    'proxy-method': 'get',
    'no-netrc': 'true',
    'follow-metalink': 'false',
    'follow-torrent': 'false',
    'allow-overwrite': 'false',
    'auto-file-renaming': 'true'
  }];
}

export function authorizeRpc(call, token, directory = null, depth = 0) {
  if (depth > 4 || !call || typeof call !== 'object' || Array.isArray(call)) throw new Error('Invalid RPC call');
  const { method: rpcMethod, methodName, params = [], ...envelope } = call;
  const method = depth ? methodName ?? rpcMethod : rpcMethod ?? methodName;
  if (!allowed.has(method)) throw new Error('RPC method is not allowed');
  if (!Array.isArray(params)) throw new Error('Invalid RPC parameters');
  const request = depth ? { ...envelope, methodName: method } : { ...envelope, method };
  if (directory && adminMethods.has(method)) throw new RpcPermissionError('此下载设置需要管理员权限。');
  if (method === 'system.multicall') {
    if (params.length !== 1 || !Array.isArray(params[0]) || params[0].length > 100) throw new Error('Invalid RPC batch');
    return { ...request, params: [params[0].map(entry => authorizeRpc(entry, token, directory, depth + 1))] };
  }
  const authorized = directory && method === 'aria2.addUri' ? downloadParams(params, directory) : params;
  return { ...request, params: method.startsWith('aria2.') ? [`token:${token}`, ...authorized] : authorized };
}
import { downloadProxyPort, publicDownloadUrl } from './download-proxy.mjs';


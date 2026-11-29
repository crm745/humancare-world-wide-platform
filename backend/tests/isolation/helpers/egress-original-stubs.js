// Loaded with --require BEFORE egressGuard.preload.js: replaces the real DNS lookup and socket connect with recorders, so the guard wraps THESE. A test can
// then name an ordinary public host such as example.com and prove it is refused, with no possibility of a query or connection if the guard did not refuse it.
const net = require('net');
const dns = require('dns');

global.reachedNetwork = [];
dns.lookup = (hostname, options, callback) => {
  global.reachedNetwork.push(`dns.lookup ${hostname}`);
  (typeof options === 'function' ? options : callback)(Object.assign(new Error('stubbed'), { code: 'STUBBED' }));
};
dns.promises.lookup = async (hostname) => {
  global.reachedNetwork.push(`dns.promises.lookup ${hostname}`);
  throw Object.assign(new Error('stubbed'), { code: 'STUBBED' });
};
net.Socket.prototype.connect = function stubbedConnect(options) {
  global.reachedNetwork.push(`connect ${options && options.host}`);
  process.nextTick(() => this.destroy(Object.assign(new Error('stubbed'), { code: 'STUBBED' })));
  return this;
};

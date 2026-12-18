// The server's entry: runs the standalone server.js (argv[2]) in a process
// the shell starts with an IPC channel, and exits when that channel closes,
// i.e. when the shell is gone however it ended (crash, kill -9). An orphaned
// server would keep the port, and the next launch would find it "in use by
// another program".
'use strict';

process.on('disconnect', () => process.exit(0));

// Tells the shell when this process itself is listening, and where
// (server-process.js whenListening). The shell sends its sign-in header only
// to a port it knows this server holds: whichever program answers there first
// could be another user's, started between the shell's port check and now.
// eslint-disable-next-line @typescript-eslint/no-require-imports -- CommonJS, as server.js is
const net = require('node:net');
const listen = net.Server.prototype.listen;
/** @this {import('node:net').Server} @param {...any} args */
net.Server.prototype.listen = function (...args) {
  this.once('listening', () => {
    const address = this.address();
    if (address && typeof address === 'object' && process.connected) process.send?.({ type: 'listening', address: address.address, port: address.port });
  });
  return listen.apply(this, /** @type {any} */ (args));
};
// eslint-disable-next-line @typescript-eslint/no-require-imports -- server.js is CommonJS, loaded by path
require(process.argv[2]);

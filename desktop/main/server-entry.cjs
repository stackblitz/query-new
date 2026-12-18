// The server's entry: runs the standalone server.js (argv[2]) in a process
// the shell starts with an IPC channel, and exits when that channel closes,
// i.e. when the shell is gone however it ended (crash, kill -9). An orphaned
// server would keep the port, and the next launch would find it "in use by
// another program".
'use strict';

process.on('disconnect', () => process.exit(0));
// eslint-disable-next-line @typescript-eslint/no-require-imports -- server.js is CommonJS, loaded by path
require(process.argv[2]);

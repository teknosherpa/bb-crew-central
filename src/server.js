'use strict';
const { createApp } = require('./app');

const port = Number(process.env.PORT) || 3000;
const app = createApp();
const server = app.listen(port, () => {
  console.log(`Crew Central listening on port ${port} (data folder: ${app.locals.dataDir})`);
});
function shutdown() {
  server.close(() => { app.locals.close(); process.exit(0); });
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

// TEMPORARY probe (removed once the server runs): CommonJS, server exported after listen(3000).
const http = require("node:http");
const server = http.createServer((req, res) => res.end("probe-cjs-listen ok\n"));
server.listen(3000);
module.exports = server;

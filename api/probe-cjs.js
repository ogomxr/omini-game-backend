// TEMPORARY probe (removed once the server runs): CommonJS, server exported, not listening.
const http = require("node:http");
module.exports = http.createServer((req, res) => res.end("probe-cjs ok\n"));

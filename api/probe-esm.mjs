// TEMPORARY probe (removed once the server runs): ES module, server exported, not listening.
import http from "node:http";
export default http.createServer((req, res) => res.end("probe-esm ok\n"));

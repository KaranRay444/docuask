// Vercel serverless entry: export the compiled Express app.
// `npm run build` (vercel.json buildCommand) compiles src/ -> dist/ first;
// public/ is bundled via functions.includeFiles so express.static can serve it.
module.exports = require("../dist/app").createApp();

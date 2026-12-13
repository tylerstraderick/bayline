// cPanel "Setup Node.js App" startup file. Passenger runs this and supplies PORT.
// Requires a prior `npm run build` (dist/ is uploaded, not built on the server).
require('./dist/server/index.js');

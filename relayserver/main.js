import { createRelay } from './server.js'

createRelay(process.env.DSH_RELAY_SECRET).listen(8787)

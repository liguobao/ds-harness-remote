import { createRelay } from './server.js'

const port = Number(process.env.DSH_RELAY_PORT ?? 8787)
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid DSH_RELAY_PORT')
createRelay(process.env.DSH_RELAY_SECRET).listen(port)

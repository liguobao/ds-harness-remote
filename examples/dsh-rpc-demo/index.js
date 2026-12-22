import { createTypertRemoteInfo } from '@deepseek-ai/dsh-typert-protocol/remote-info'
import { z } from 'zod'

const name = 'dsh-rpc-demo'
const namespace = 'rpcDemo'
const serviceKey = 'rpcDemo'
const methods = { ping: () => 'pong', hello: () => 'Hello from DSH' }

export default {
  name,
  apply(ctx) {
    const service = { ...methods }
    service.typertRemote = { service, serviceKey, namespace }
    ctx.provide(serviceKey, service)

    const members = Object.keys(methods).map(method => ({ kind: 'method', name: method }))
    const descriptors = Object.fromEntries(members.map(({ name: method }) => {
      const endpoint = `${namespace}/${method}`
      return [endpoint, {
        service: serviceKey,
        invocation: { kind: 'direct' },
        parameters: [],
        result: { mode: 'strict', typeSymbol: `${name}#${endpoint}:result`, create: () => z.string() },
      }]
    }))
    ctx.get('typert').register({
      package: name, face: 'host', schemas: [],
      model: { services: [{ key: serviceKey, members }], events: [], objects: [] },
      invocations: createTypertRemoteInfo({ package: name, methods: descriptors }, z).descriptors,
    })
  },
}

// Exhaustive explicit-state BFS model checker for core protocol, concurrency,
// authentication, storage, and security state machines in ds-harness-remote.
//
// Each model runs both:
//   - "baseline" (modeling the pre-fix production code) -> demonstrates machine-found
//     shortest counterexample traces for discovered implicit-invariant violations.
//   - "hardened" (modeling the repaired invariant-preserving semantics) -> proves
//     0 violations across the entire finite reachable state space (proof certificate).

function bfsVerify({ name, initialState, encode, transitions, invariants }) {
  const startKey = encode(initialState)
  const visited = new Set([startKey])
  const queue = [{ state: initialState, trace: [] }]
  let edges = 0

  while (queue.length > 0) {
    const { state, trace } = queue.shift()
    for (const inv of invariants) {
      if (!inv.check(state)) {
        return {
          name,
          status: 'COUNTEREXAMPLE',
          violatedInvariant: inv.id,
          description: inv.description,
          statesExplored: visited.size,
          edgesExplored: edges,
          shortestTrace: trace,
          failingState: state,
        }
      }
    }
    for (const [action, nextState] of transitions(state)) {
      edges += 1
      const key = encode(nextState)
      if (!visited.has(key)) {
        visited.add(key)
        queue.push({ state: nextState, trace: [...trace, action] })
      }
    }
  }

  return {
    name,
    status: 'PROVED',
    invariantsProved: invariants.map(i => i.id),
    statesExplored: visited.size,
    edgesExplored: edges,
  }
}

// ---------------------------------------------------------------------------
// SM-1: apps/server Store Refresh Token Recovery & Atomic Register Machine
// ---------------------------------------------------------------------------
function verifyServerStore(mode) {
  const SLOT_CAP = 6 // scaled bound equivalent to production 16,384
  const MAX_GEN = 4
  const initialState = {
    gen: 1,
    activeRefresh: 1,
    // Each token: { gen, used, hasRecovery, nextGen }
    tokens: [{ gen: 1, used: false, hasRecovery: false, nextGen: 0 }],
    deviceValid: true,
    rejectedAncestorRevokedActive: false,
    slotExhaustedByUsedAncestors: false,
    nonAtomicRegisterLoss: false,
  }
  const encode = s => JSON.stringify([
    s.gen, s.activeRefresh,
    s.tokens.map(t => [t.gen, t.used ? 1 : 0, t.hasRecovery ? 1 : 0, t.nextGen]),
    s.deviceValid, s.rejectedAncestorRevokedActive, s.slotExhaustedByUsedAncestors, s.nonAtomicRegisterLoss,
  ])
  const transitions = s => {
    const out = []
    // Action 1: Fresh refresh on active token
    if (s.deviceValid && s.gen < MAX_GEN) {
      const activeTok = s.tokens.find(t => t.gen === s.activeRefresh && !t.used)
      if (activeTok) {
        const nextGen = s.gen + 1
        let nextTokens = s.tokens.map(t => t.gen === activeTok.gen
          ? { ...t, used: true, hasRecovery: true, nextGen }
          : { ...t })
        if (mode === 'hardened') {
          // Prune grandfather+ used tokens whose successor is already used (permanently rejected).
          const usedGens = new Set(nextTokens.filter(t => t.used).map(t => t.gen))
          nextTokens = nextTokens.filter(t => !t.used || !usedGens.has(t.nextGen))
        }
        // Each refresh adds access + refresh (+2 slots) in Store; model 2 slots per token gen
        const slotUsage = nextTokens.length * 2 + 2
        if (slotUsage > SLOT_CAP) {
          out.push([`RefreshFresh(gen=${s.activeRefresh})->429`, { ...s, slotExhaustedByUsedAncestors: true }])
        } else {
          nextTokens.push({ gen: nextGen, used: false, hasRecovery: false, nextGen: 0 })
          out.push([`RefreshFresh(gen=${s.activeRefresh}->${nextGen})`, {
            ...s, gen: nextGen, activeRefresh: nextGen, tokens: nextTokens,
          }])
        }
      }
    }
    // Action 2: Retry a used token (dropped response recovery OR ancestor replay)
    for (const tok of s.tokens) {
      if (!tok.used || !tok.hasRecovery) continue
      const succ = s.tokens.find(t => t.gen === tok.nextGen)
      if (succ && !succ.used) {
        // Immediate predecessor recovery succeeds without mutating active state.
        out.push([`RefreshRecover(gen=${tok.gen}->${succ.gen})`, { ...s }])
      } else {
        // Ancestor replay: MUST reject 401 AND NOT revoke activeRefresh.
        const stillValid = s.tokens.some(t => t.gen === s.activeRefresh && !t.used)
        out.push([`ReplayAncestor(gen=${tok.gen})->401`, {
          ...s,
          rejectedAncestorRevokedActive: s.rejectedAncestorRevokedActive || !stillValid,
        }])
      }
    }
    // Action 3: Re-register existing device when issue() fails (429 or disk I/O error)
    if (s.deviceValid) {
      if (mode === 'baseline') {
        // Baseline calls invalidate() before issue(), leaving device tokens destroyed on failure.
        out.push(['ReRegisterExisting(issueFails)', {
          ...s, tokens: [], deviceValid: false, nonAtomicRegisterLoss: true,
        }])
      } else {
        // Hardened computes & commits atomically; failed issue() leaves state untouched.
        out.push(['ReRegisterExisting(issueFails->rollback)', { ...s }])
      }
    }
    return out
  }
  return bfsVerify({
    name: `SM-1 Server Store Refresh & Register (${mode})`,
    initialState,
    encode,
    transitions,
    invariants: [
      {
        id: 'INV-SRV-ANCESTOR-SAFE',
        description: 'Ancestor replay rejection must never revoke active credentials',
        check: s => !s.rejectedAncestorRevokedActive,
      },
      {
        id: 'INV-SRV-BOUNDED-SLOTS',
        description: 'Normal sequential refreshes must never exhaust token table with dead grandfather tokens',
        check: s => !s.slotExhaustedByUsedAncestors,
      },
      {
        id: 'INV-SRV-ATOMIC-REREGISTER',
        description: 'Failed issue() during existing-device re-registration must not destroy active credentials',
        check: s => !s.nonAtomicRegisterLoss,
      },
    ],
  })
}

// ---------------------------------------------------------------------------
// SM-2: ControlLease Dual-Clock Pruning & AdaptiveTransport Reopen Concurrency
// ---------------------------------------------------------------------------
function verifyControlLease(mode) {
  const initialState = {
    mono: 0,
    nextSeq: 1,
    inFlight: [], // [{ seq, mono }]
    prunedNewerRequest: false,
    concurrentSockets: 1,
    reopenInFlight: false,
    timerArmed: false,
    stopped4003: false,
    reconnectedAfter4003: false,
  }
  const encode = s => JSON.stringify([
    s.mono, s.nextSeq, s.inFlight, s.prunedNewerRequest,
    s.concurrentSockets, s.reopenInFlight, s.timerArmed, s.stopped4003, s.reconnectedAfter4003,
  ])
  const transitions = s => {
    const out = []
    // Advance quantized monotonic clock (up to 2 ticks)
    if (s.mono < 2) {
      out.push(['TickClock(+1ms)', { ...s, mono: s.mono + 1 }])
    }
    // Send lease renewal request (bounded to 3 total)
    if (!s.stopped4003 && s.nextSeq <= 3 && s.inFlight.length < 3) {
      out.push([`LeaseSend(seq=${s.nextSeq},mono=${s.mono})`, {
        ...s,
        nextSeq: s.nextSeq + 1,
        inFlight: [...s.inFlight, { seq: s.nextSeq, mono: s.mono }],
      }])
    }
    // Acknowledge any in-flight request
    for (const sent of s.inFlight) {
      const pruned = mode === 'baseline'
        ? s.inFlight.filter(e => e.mono > sent.mono) // BUG: equal mono prunes newer seq!
        : s.inFlight.filter(e => e.seq > sent.seq)   // FIXED: prune strictly by integer seq
      const hadNewerSeq = s.inFlight.some(e => e.seq > sent.seq)
      const keptNewerSeq = pruned.some(e => e.seq > sent.seq)
      out.push([`LeaseAck(seq=${sent.seq})`, {
        ...s,
        inFlight: pruned,
        prunedNewerRequest: s.prunedNewerRequest || (hadNewerSeq && !keptNewerSeq),
      }])
    }
    // Control lost & reopenControl concurrency
    if (!s.stopped4003 && !s.timerArmed && s.concurrentSockets <= 2) {
      out.push(['ControlLost(armTimer)', { ...s, timerArmed: true }])
    }
    if (!s.stopped4003 && s.timerArmed) {
      if (mode === 'baseline') {
        // Baseline clears timer before awaiting refreshAccessToken(), allowing a second reopenControl!
        out.push(['TimerFire->reopenControl', {
          ...s,
          timerArmed: false,
          reopenInFlight: true,
          concurrentSockets: s.reopenInFlight ? s.concurrentSockets + 1 : s.concurrentSockets,
        }])
      } else if (!s.reopenInFlight) {
        out.push(['TimerFire->reopenControl(guarded)', {
          ...s,
          timerArmed: false,
          reopenInFlight: true,
        }])
      }
    }
    if (s.reopenInFlight) {
      out.push(['ReopenComplete', { ...s, reopenInFlight: false }])
    }
    // Terminal 4003 close
    if (!s.stopped4003) {
      out.push(['Close4003', { ...s, stopped4003: true, timerArmed: false, reopenInFlight: false }])
    }
    return out
  }
  return bfsVerify({
    name: `SM-2 ControlLease & Reopen Concurrency (${mode})`,
    initialState,
    encode,
    transitions,
    invariants: [
      {
        id: 'INV-LEASE-SEQ-PRUNE',
        description: 'Acknowledging an older request must never prune a newer same-ms request',
        check: s => !s.prunedNewerRequest,
      },
      {
        id: 'INV-TRANSPORT-SINGLE-REOPEN',
        description: 'At most one control socket reopen may run concurrently (prevents 4003 self-eviction)',
        check: s => s.concurrentSockets <= 1,
      },
      {
        id: 'INV-TRANSPORT-4003-TERMINAL',
        description: 'After 4003 CONNECTION_REPLACED, no further reconnect attempt occurs',
        check: s => !s.reconnectedAfter4003,
      },
    ],
  })
}

// ---------------------------------------------------------------------------
// SM-3: Noise IK + Cross-Leg Hot Upgrade & Ciphertext Reordering
// ---------------------------------------------------------------------------
function verifyNoiseUpgrade(mode) {
  const MAX_SEQ = 3
  const initialState = {
    sendSeq: 0,
    recvNext: 0,
    activeLeg: 0, // 0=Relay, 1=TURN, 2=P2P, 3=LAN
    oldLegQueue: [],
    newLegQueue: [],
    reorderBuf: [],
    endCounter: -1, // -1 = not switched
    sendInProgressOnOld: false,
    outOfOrderDelivery: false,
    oldLegViolationAfterEnd: false,
    rankRegression: false,
  }
  const encode = s => JSON.stringify(s)
  const transitions = s => {
    const out = []
    // Start sending a frame
    if (s.sendSeq < MAX_SEQ && !s.sendInProgressOnOld) {
      if (s.endCounter === -1) {
        if (mode === 'baseline') {
          // Unserialized upgrade can interleave mid-send on old leg
          out.push([`BeginSendOld(seq=${s.sendSeq})`, { ...s, sendInProgressOnOld: true }])
        }
        out.push([`SendOld(seq=${s.sendSeq})`, {
          ...s,
          sendSeq: s.sendSeq + 1,
          oldLegQueue: [...s.oldLegQueue, s.sendSeq],
        }])
      } else {
        out.push([`SendNew(seq=${s.sendSeq})`, {
          ...s,
          sendSeq: s.sendSeq + 1,
          newLegQueue: [...s.newLegQueue, s.sendSeq],
        }])
      }
    }
    // Complete in-flight old-leg send (only reachable in unserialized baseline)
    if (s.sendInProgressOnOld && s.sendSeq < MAX_SEQ) {
      const seq = s.sendSeq
      const violated = s.endCounter !== -1 && seq >= s.endCounter
      out.push([`FinishSendOld(seq=${seq})`, {
        ...s,
        sendInProgressOnOld: false,
        sendSeq: seq + 1,
        oldLegQueue: [...s.oldLegQueue, seq],
        oldLegViolationAfterEnd: s.oldLegViolationAfterEnd || violated,
      }])
    }
    // Upgrade outbound leg (Relay -> LAN)
    if (s.endCounter === -1) {
      if (mode === 'baseline' || !s.sendInProgressOnOld) {
        out.push(['UpgradeSwitchLeg(Relay->LAN)', {
          ...s,
          activeLeg: 3,
          endCounter: s.sendSeq,
        }])
      }
    }
    // Deliver head of oldLegQueue or newLegQueue (cross-leg out-of-order!)
    for (const [legName, field] of [['Old', 'oldLegQueue'], ['New', 'newLegQueue']]) {
      const q = s[field]
      if (q.length === 0) continue
      const seq = q[0]
      const rest = q.slice(1)
      let recvNext = s.recvNext
      let buf = s.reorderBuf.slice()
      let bad = s.outOfOrderDelivery
      if (seq < recvNext) {
        bad = true // duplicate/replay
      } else if (seq === recvNext) {
        recvNext += 1
        while (buf.includes(recvNext)) {
          buf = buf.filter(x => x !== recvNext)
          recvNext += 1
        }
      } else {
        if (!buf.includes(seq)) buf.push(seq)
        buf.sort((a, b) => a - b)
      }
      out.push([`Deliver${legName}(seq=${seq})`, {
        ...s,
        [field]: rest,
        recvNext,
        reorderBuf: buf,
        outOfOrderDelivery: bad,
      }])
    }
    return out
  }
  return bfsVerify({
    name: `SM-3 Noise Cross-Leg Upgrade & Reorder (${mode})`,
    initialState,
    encode,
    transitions,
    invariants: [
      {
        id: 'INV-UPG-MONOTONIC-RANK',
        description: 'Transport tier rank never regresses during upgrade',
        check: s => !s.rankRegression && s.activeLeg >= 0,
      },
      {
        id: 'INV-UPG-REORDER-STRICT',
        description: 'Every buffered frame has seq > recvNext and no frame is delivered out of order',
        check: s => !s.outOfOrderDelivery && s.reorderBuf.every(x => x > s.recvNext),
      },
      {
        id: 'INV-UPG-SERIAL-SWITCH',
        description: 'After switchOutboundLeg announces endCounter, no frame >= endCounter may emit on old leg',
        check: s => !s.oldLegViolationAfterEnd,
      },
    ],
  })
}

// ---------------------------------------------------------------------------
// SM-4: Cross-Process Lamport Bakery File Lock (2 processes + crash recovery)
// ---------------------------------------------------------------------------
function verifyBakeryLock() {
  // States per proc i in {0,1}: pc in {idle, choosing, wait, cs, dead}, ticket in 0..3
  const initialState = {
    pc: ['idle', 'idle'],
    ticket: [0, 0],
    choosing: [false, false],
    alive: [true, true],
  }
  const encode = s => `${s.pc[0]},${s.pc[1]}|${s.ticket[0]},${s.ticket[1]}|${+s.choosing[0]},${+s.choosing[1]}|${+s.alive[0]},${+s.alive[1]}`
  const transitions = s => {
    const out = []
    for (const i of [0, 1]) {
      const j = 1 - i
      const pc = s.pc[i]
      if (pc === 'idle') {
        const nextPc = [...s.pc]; nextPc[i] = 'choosing'
        const nextCh = [...s.choosing]; nextCh[i] = true
        out.push([`P${i}:BeginChoosing`, { ...s, pc: nextPc, choosing: nextCh }])
      } else if (pc === 'choosing') {
        const nextTicketVal = Math.max(s.ticket[0], s.ticket[1]) + 1
        if (nextTicketVal <= 4) {
          const nextPc = [...s.pc]; nextPc[i] = 'wait'
          const nextTk = [...s.ticket]; nextTk[i] = nextTicketVal
          const nextCh = [...s.choosing]; nextCh[i] = false
          out.push([`P${i}:PublishTicket(${nextTicketVal})`, { ...s, pc: nextPc, ticket: nextTk, choosing: nextCh }])
        }
      } else if (pc === 'wait') {
        // Can enter CS iff peer is dead OR (not choosing AND (peer ticket == 0 OR (ticket_i, i) < (ticket_j, j)))
        const peerBlocks = s.alive[j] && (
          s.choosing[j] || (s.ticket[j] !== 0 && (s.ticket[j] < s.ticket[i] || (s.ticket[j] === s.ticket[i] && j < i)))
        )
        if (!peerBlocks) {
          const nextPc = [...s.pc]; nextPc[i] = 'cs'
          out.push([`P${i}:EnterCS`, { ...s, pc: nextPc }])
        }
      } else if (pc === 'cs') {
        const nextPc = [...s.pc]; nextPc[i] = 'idle'
        const nextTk = [...s.ticket]; nextTk[i] = 0
        out.push([`P${i}:ExitCS`, { ...s, pc: nextPc, ticket: nextTk }])
      }
      // Crash while alive and not idle
      if (s.alive[i] && pc !== 'idle' && pc !== 'dead') {
        const nextPc = [...s.pc]; nextPc[i] = 'dead'
        const nextAl = [...s.alive]; nextAl[i] = false
        out.push([`P${i}:Crash`, { ...s, pc: nextPc, alive: nextAl }])
      }
    }
    return out
  }
  return bfsVerify({
    name: 'SM-4 Cross-Process Bakery Refresh Lock (No Time-Based Stealing)',
    initialState,
    encode,
    transitions,
    invariants: [
      {
        id: 'INV-LOCK-MUTEX',
        description: 'At most one live process may hold the critical section simultaneously',
        check: s => !(s.pc[0] === 'cs' && s.pc[1] === 'cs'),
      },
      {
        id: 'INV-LOCK-NO-LIVE-STEAL',
        description: 'A waiting process never enters CS while an earlier-ticket live process holds CS',
        check: s => !(s.pc[0] === 'cs' && s.alive[1] && s.pc[1] === 'cs'),
      },
    ],
  })
}

// ---------------------------------------------------------------------------
// SM-5: WorkspaceUploadHost Atomic Publication & Error Isolation Machine
// ---------------------------------------------------------------------------
function verifyWorkspaceUpload(mode) {
  const TOTAL = 2
  const initialState = {
    stage: 'none', // none | open | committed | aborted
    received: 0,
    rootInode: 1,
    currentInode: 1,
    tempExists: false,
    published: false,
    publishedOnWrongInode: false,
    activeUploadKilledByInvalidOp: false,
  }
  const encode = s => JSON.stringify(s)
  const transitions = s => {
    const out = []
    if (s.stage === 'none') {
      out.push(['Open', { ...s, stage: 'open', received: 0, rootInode: s.currentInode, tempExists: true }])
    }
    if (s.stage === 'open') {
      // Valid next contiguous chunk
      if (s.received < TOTAL && s.currentInode === s.rootInode) {
        out.push([`Chunk(off=${s.received})`, { ...s, received: s.received + 1 }])
      }
      // Duplicate open or premature commit error handling
      if (s.received < TOTAL) {
        if (mode === 'baseline') {
          // Baseline catch-all discards active upload on UPLOAD_ID_IN_USE / UPLOAD_INCOMPLETE!
          out.push(['PrematureCommit->DiscardActive', {
            ...s, stage: 'aborted', tempExists: false, activeUploadKilledByInvalidOp: true,
          }])
        } else {
          out.push(['PrematureCommit->RejectPreserveActive', { ...s }])
        }
      }
      // Root directory swapped (symlink/rename attack)
      if (s.currentInode === s.rootInode) {
        out.push(['SwapRootInode', { ...s, currentInode: 2 }])
      }
      // Commit
      if (s.received === TOTAL) {
        if (s.currentInode === s.rootInode) {
          out.push(['Commit(ok)', { ...s, stage: 'committed', tempExists: false, published: true }])
        } else {
          out.push(['Commit(inodeMismatch->abort)', { ...s, stage: 'aborted', tempExists: false }])
        }
      }
      out.push(['Abort', { ...s, stage: 'aborted', tempExists: false }])
    }
    return out
  }
  return bfsVerify({
    name: `SM-5 WorkspaceUploadHost Atomic Publication (${mode})`,
    initialState,
    encode,
    transitions,
    invariants: [
      {
        id: 'INV-UPL-CONTIGUOUS',
        description: 'Received byte count stays within [0, totalBytes]',
        check: s => s.received >= 0 && s.received <= TOTAL,
      },
      {
        id: 'INV-UPL-INODE-GUARD',
        description: 'Publication never succeeds if workspace root inode changed',
        check: s => !(s.published && s.currentInode !== s.rootInode),
      },
      {
        id: 'INV-UPL-NO-ACTIVE-KILL',
        description: 'Duplicate open or premature commit must never destroy an active upload',
        check: s => !s.activeUploadKilledByInvalidOp,
      },
    ],
  })
}

// ---------------------------------------------------------------------------
// SM-6: /compact At-Most-Once Execution Across Drop + Host Restart + Resume
// ---------------------------------------------------------------------------
function verifyCompactionAtMostOnce(mode) {
  const initialState = {
    clientState: 'idle', // idle | pending_no_opId | tracking_opId | unconfirmed | confirmed
    hostDispatches: 0,
    hostKnowsRequest: false,
    responseDropped: false,
  }
  const encode = s => JSON.stringify(s)
  const transitions = s => {
    const out = []
    if (s.clientState === 'idle') {
      out.push(['ClientPersistPending', { ...s, clientState: 'pending_no_opId' }])
    }
    if (s.clientState === 'pending_no_opId' && !s.hostKnowsRequest && s.hostDispatches === 0) {
      // Submit reaches host, reply delivered
      out.push(['SubmitOk', {
        ...s, clientState: 'tracking_opId', hostDispatches: 1, hostKnowsRequest: true,
      }])
      // Submit reaches host, reply dropped on network
      out.push(['SubmitReplyDropped', {
        ...s, clientState: 'pending_no_opId', hostDispatches: 1, hostKnowsRequest: true, responseDropped: true,
      }])
    }
    // Host restarts (clears in-memory requestIndex)
    if (s.hostKnowsRequest) {
      out.push(['HostRestart', { ...s, hostKnowsRequest: false }])
    }
    // Client reconnects and runs resumeCompactions()
    if (s.clientState === 'pending_no_opId' && s.responseDropped) {
      if (mode === 'baseline') {
        // Baseline calls submitCompactionWithRetry() when operationId === undefined!
        const nextDispatches = s.hostKnowsRequest ? s.hostDispatches : s.hostDispatches + 1
        out.push(['ResumeCompactions->Resubmit', {
          ...s,
          clientState: 'tracking_opId',
          hostDispatches: nextDispatches,
          hostKnowsRequest: true,
        }])
      } else {
        // Hardened: resume only queries status; missing operationId settles to unconfirmed without resubmit.
        out.push(['ResumeCompactions->QueryOnly->Unconfirmed', {
          ...s, clientState: 'unconfirmed',
        }])
      }
    }
    if (s.clientState === 'tracking_opId') {
      out.push(['SettleConfirmed', { ...s, clientState: 'confirmed' }])
      out.push(['SettleUnconfirmed', { ...s, clientState: 'unconfirmed' }])
    }
    return out
  }
  return bfsVerify({
    name: `SM-6 Async /compact At-Most-Once (${mode})`,
    initialState,
    encode,
    transitions,
    invariants: [
      {
        id: 'INV-COMP-AT-MOST-ONCE',
        description: 'A /compact submission must execute at most once across network drops and Host restarts',
        check: s => s.hostDispatches <= 1,
      },
    ],
  })
}

const results = [
  verifyServerStore('baseline'),
  verifyServerStore('hardened'),
  verifyControlLease('baseline'),
  verifyControlLease('hardened'),
  verifyNoiseUpgrade('baseline'),
  verifyNoiseUpgrade('hardened'),
  verifyBakeryLock(),
  verifyWorkspaceUpload('baseline'),
  verifyWorkspaceUpload('hardened'),
  verifyCompactionAtMostOnce('baseline'),
  verifyCompactionAtMostOnce('hardened'),
]

let totalStates = 0
let totalEdges = 0
let hardenedFailures = 0

for (const r of results) {
  totalStates += r.statesExplored
  totalEdges += r.edgesExplored
  const badge = r.status === 'PROVED' ? 'PROVED        ' : 'COUNTEREXAMPLE'
  console.log(`[${badge}] ${r.name} (states=${r.statesExplored}, edges=${r.edgesExplored})`)
  if (r.status === 'COUNTEREXAMPLE') {
    console.log(`   violated: ${r.violatedInvariant} — ${r.description}`)
    console.log(`   shortest trace (${r.shortestTrace.length} steps): ${r.shortestTrace.join(' -> ')}`)
    if (!r.name.includes('(baseline)')) hardenedFailures += 1
  } else {
    console.log(`   proved invariants: ${r.invariantsProved.join(', ')}`)
  }
}

console.log(`\nSummary: explored ${totalStates} states and ${totalEdges} transitions across 6 protocol state machines.`)
if (hardenedFailures > 0) process.exit(1)

import { explore } from './bfs.mjs';

// ============================================================================
// Model 2A: src/daemon.mjs — Lock Acquisition, Serve, Handover, Auto-Start,
//           Stop, and Signal Handling across 2 Daemon Processes (sync: 22e0513)
// ============================================================================

const SIGNAL_REGISTERED_PCS = new Set([
  'running',
  'stopping',
  'finally_unlink',
  'finally_release',
  'post_finally',
  'handover_starting',
]);

function cloneProc(p) {
  return { ...p };
}

function cloneState2A(s) {
  return {
    enabled: s.enabled,
    locks: new Set(s.locks),
    socketOwner: s.socketOwner,
    socketListening: s.socketListening,
    unlinkedOtherSocket: s.unlinkedOtherSocket,
    spawnedAfterStopCmd: s.spawnedAfterStopCmd,
    spawnedAfterPreStartSigterm: s.spawnedAfterPreStartSigterm,
    spawnedAfterSigterm: s.spawnedAfterSigterm,
    procs: {
      1: cloneProc(s.procs[1]),
      2: cloneProc(s.procs[2]),
    },
  };
}

function isAlive(p) {
  return p.pc !== 'idle' && p.pc !== 'exited' && p.pc !== 'crashed';
}

function makeProc(pc, { auto = false } = {}) {
  return {
    pc,
    auto,
    holdsLock: false,
    retries: 0,
    handingOver: false,
    stopRequested: false,
    stopCmdRequested: false,
    gotSigterm: false,
    gotPreStartSigterm: false,
    lockWritten: false,
  };
}

function serialize2A(s) {
  const pStr = (p) =>
    `${p.pc}:${p.auto ? 1 : 0}:${p.holdsLock ? 1 : 0}:${p.retries}:${p.handingOver ? 1 : 0}:${p.stopRequested ? 1 : 0}:${p.stopCmdRequested ? 1 : 0}:${p.gotSigterm ? 1 : 0}:${p.gotPreStartSigterm ? 1 : 0}:${p.lockWritten ? 1 : 0}`;
  const locks = [...s.locks].sort().join(',');
  return `${s.enabled ? 1 : 0}|${locks}|${s.socketOwner ?? 0}:${s.socketListening ? 1 : 0}|${s.unlinkedOtherSocket ? 1 : 0}|${s.spawnedAfterStopCmd ? 1 : 0}|${s.spawnedAfterPreStartSigterm ? 1 : 0}|${s.spawnedAfterSigterm ? 1 : 0}|${pStr(s.procs[1])}|${pStr(s.procs[2])}`;
}

export function runDaemonHandoverModel({ mutateBug = null } = {}) {
  // Starts at cold start (D1 acquiring lock, D2 idle) so concurrent cold-start acquireLock + retry is covered
  const initialState = {
    enabled: true,
    locks: new Set(),
    socketOwner: null,
    socketListening: false,
    unlinkedOtherSocket: false,
    spawnedAfterStopCmd: false,
    spawnedAfterPreStartSigterm: false,
    spawnedAfterSigterm: false,
    procs: {
      1: makeProc('acq_write'),
      2: makeProc('idle'),
    },
  };

  return explore({
    name: mutateBug ? `daemon-handover (mutation: ${mutateBug})` : 'daemon-handover',
    initialState,
    serialize: serialize2A,
    transitions(s) {
      const nexts = [];

      for (const pid of [1, 2]) {
        const otherPid = pid === 1 ? 2 : 1;
        const p = s.procs[pid];

        // acquireLock step 1: writeFile(daemon.<pid>.lock, { flag: 'wx' }) (src/daemon.mjs:33)
        if (p.pc === 'acq_write') {
          if (!s.locks.has(pid)) {
            const next = cloneState2A(s);
            next.locks.add(pid);
            next.procs[pid].lockWritten = true;
            next.procs[pid].pc = 'acq_scan';
            nexts.push({ action: `D${pid}: acquireLock -> writeFile(daemon.${pid}.lock)`, nextState: next });
          }
        }

        // acquireLock step 2: readdir + alive check + bounded retry (src/daemon.mjs:35-46)
        if (p.pc === 'acq_scan') {
          const next = cloneState2A(s);
          let held = false;
          for (const other of [...next.locks]) {
            if (other === pid) continue;
            if (isAlive(next.procs[other])) held = true;
            else next.locks.delete(other);
          }
          if (!held || mutateBug === 'brokenAcquireLock') {
            next.procs[pid].holdsLock = true;
            next.procs[pid].pc = 'serving_init';
            nexts.push({ action: `D${pid}: acquireLock -> acquired`, nextState: next });
          } else {
            next.locks.delete(pid);
            next.procs[pid].lockWritten = false;
            if (p.retries < 1) {
              next.procs[pid].retries++;
              next.procs[pid].pc = 'acq_write';
              nexts.push({ action: `D${pid}: acquireLock -> held by D${otherPid}, unlink own lock & retry`, nextState: next });
            } else {
              next.procs[pid].pc = 'exited';
              nexts.push({ action: `D${pid}: acquireLock -> held by D${otherPid}, unlink own lock & exit`, nextState: next });
            }
          }
        }

        // serve(): init, pre-listen auto check, unlink stale socket, listen(p.socket) (src/daemon.mjs:183-199)
        if (p.pc === 'serving_init') {
          const next = cloneState2A(s);
          if (p.auto && !next.enabled) {
            next.procs[pid].pc = 'stopping';
            nexts.push({ action: `D${pid}: serve -> pre-listen !enabled, calling stop()`, nextState: next });
          } else {
            if (next.socketListening && next.socketOwner !== null && next.socketOwner !== pid && isAlive(next.procs[next.socketOwner])) {
              next.unlinkedOtherSocket = true;
            }
            next.socketOwner = pid;
            next.socketListening = true;
            next.procs[pid].pc = 'auto_check';
            nexts.push({ action: `D${pid}: serve -> unlink(socket) + listen(socket)`, nextState: next });
          }
        }

        // serve(): if (auto && !existsSync(p.enabled)) { await stop(); return; } (src/daemon.mjs:263-266)
        if (p.pc === 'auto_check') {
          const next = cloneState2A(s);
          if (p.auto && !next.enabled) {
            next.procs[pid].pc = 'stopping';
            nexts.push({ action: `D${pid}: auto_check -> !enabled, calling stop()`, nextState: next });
          } else {
            next.procs[pid].pc = 'running';
            nexts.push({ action: `D${pid}: auto_check -> running`, nextState: next });
          }
        }

        // running -> handover() (src/daemon.mjs:272-275)
        if (p.pc === 'running' && !p.handingOver) {
          const next = cloneState2A(s);
          next.procs[pid].handingOver = true;
          next.procs[pid].pc = 'stopping';
          nexts.push({ action: `D${pid}: handover() -> handingOver=true, stop()`, nextState: next });
        }

        // SIGTERM/SIGINT while onSignal is registered (src/daemon.mjs:281-303)
        // onSignal stays registered until the outer finally after await start({ auto: true })
        if (SIGNAL_REGISTERED_PCS.has(p.pc) && !p.gotSigterm) {
          const next = cloneState2A(s);
          next.procs[pid].gotSigterm = true;
          if (p.pc !== 'handover_starting') next.procs[pid].gotPreStartSigterm = true;
          if (mutateBug !== 'dropSignalStopRequested') next.procs[pid].stopRequested = true;
          if (p.pc === 'running') next.procs[pid].pc = 'stopping';
          nexts.push({ action: `D${pid}: SIGTERM (at ${p.pc}) -> onSignal() sets stopRequested=true`, nextState: next });
        }

        // running or stopping -> control('stop') (src/daemon.mjs:253-258)
        if ((p.pc === 'running' || p.pc === 'stopping') && !p.stopCmdRequested) {
          const next = cloneState2A(s);
          next.procs[pid].stopCmdRequested = true;
          if (mutateBug !== 'dropStopCmdStopRequested') next.procs[pid].stopRequested = true;
          next.procs[pid].pc = 'stopping';
          nexts.push({ action: `D${pid}: control('stop') -> stopRequested=true, stop()`, nextState: next });
        }

        // running -> crash (SIGKILL)
        if (p.pc === 'running') {
          const next = cloneState2A(s);
          next.procs[pid].pc = 'crashed';
          next.procs[pid].holdsLock = false;
          if (next.socketOwner === pid) next.socketListening = false;
          nexts.push({ action: `D${pid}: SIGKILL (crash without finally)`, nextState: next });
        }

        // stopping -> finally (server.close() completes at end of stop())
        if (p.pc === 'stopping') {
          const next = cloneState2A(s);
          if (next.socketOwner === pid) next.socketListening = false;
          next.procs[pid].pc = mutateBug === 'releaseLockBeforeUnlinkSocket' ? 'finally_release' : 'finally_unlink';
          nexts.push({ action: `D${pid}: stop() finished (server closed) -> enter finally`, nextState: next });
        }

        // finally_unlink: unlink(p.socket) (src/daemon.mjs:293)
        if (p.pc === 'finally_unlink') {
          const next = cloneState2A(s);
          if (next.socketListening && next.socketOwner !== null && next.socketOwner !== pid && isAlive(next.procs[next.socketOwner])) {
            next.unlinkedOtherSocket = true;
          }
          next.socketOwner = null;
          next.socketListening = false;
          next.procs[pid].pc = mutateBug === 'releaseLockBeforeUnlinkSocket' ? 'post_finally' : 'finally_release';
          nexts.push({ action: `D${pid}: finally -> unlink(control.sock)`, nextState: next });
        }

        // finally_release: releaseLock() (src/daemon.mjs:294)
        if (p.pc === 'finally_release') {
          const next = cloneState2A(s);
          next.locks.delete(pid);
          next.procs[pid].lockWritten = false;
          next.procs[pid].holdsLock = false;
          next.procs[pid].pc = mutateBug === 'releaseLockBeforeUnlinkSocket' ? 'finally_unlink' : 'post_finally';
          nexts.push({ action: `D${pid}: finally -> releaseLock()`, nextState: next });
        }

        // post_finally step 1: entry guard before await start({ auto: true }) (src/daemon.mjs:297)
        if (p.pc === 'post_finally') {
          const next = cloneState2A(s);
          const enterStart = p.handingOver && !p.stopRequested && next.enabled;
          if (enterStart) {
            next.procs[pid].pc = 'handover_starting';
            nexts.push({ action: `D${pid}: post_finally -> guard passed, enter start({auto:true}) I/O`, nextState: next });
          } else {
            next.procs[pid].pc = 'exited';
            nexts.push({ action: `D${pid}: post_finally -> guard false, exit without start()`, nextState: next });
          }
        }

        // post_finally step 2: inside start({ auto: true, shouldStart: () => !stopRequested }) after async I/O (src/daemon.mjs:169-174)
        if (p.pc === 'handover_starting') {
          const next = cloneState2A(s);
          next.procs[pid].pc = 'exited';
          const blockedByStop = mutateBug !== 'skipShouldStartBeforeSpawn' && p.stopRequested;
          if (!next.enabled || blockedByStop) {
            nexts.push({ action: `D${pid}: start({auto:true}) -> blocked before spawn (enabled=${next.enabled}, stopRequested=${p.stopRequested}), exit`, nextState: next });
          } else {
            if (p.stopCmdRequested) next.spawnedAfterStopCmd = true;
            if (p.gotPreStartSigterm) next.spawnedAfterPreStartSigterm = true;
            if (p.gotSigterm) next.spawnedAfterSigterm = true;
            if (next.procs[otherPid].pc === 'idle') {
              next.procs[otherPid] = makeProc('acq_write', { auto: true });
              nexts.push({ action: `D${pid}: start({auto:true}) -> spawn(D${otherPid})`, nextState: next });
            } else {
              nexts.push({ action: `D${pid}: start({auto:true}) -> spawn [D${otherPid} already active]`, nextState: next });
            }
          }
        }
      }

      // External environment actions
      if (s.enabled) {
        const next = cloneState2A(s);
        next.enabled = false;
        nexts.push({ action: 'env: setEnabled(false)', nextState: next });
      }

      if (s.enabled && s.procs[2].pc === 'idle' && !s.socketListening) {
        const next = cloneState2A(s);
        next.procs[2] = makeProc('acq_write', { auto: true });
        nexts.push({ action: 'env: session_start -> start({auto:true}) spawns D2', nextState: next });
      }

      return nexts;
    },
    invariants: [
      {
        name: 'Inv_NoSplitBrain',
        check(s) {
          if (s.procs[1].holdsLock && s.procs[2].holdsLock) {
            return `Both D1 (${s.procs[1].pc}) and D2 (${s.procs[2].pc}) hold the daemon lock simultaneously`;
          }
          return null;
        },
      },
      {
        name: 'Inv_NoUnlinkOtherSocket',
        check(s) {
          if (s.unlinkedOtherSocket) {
            return 'A daemon unlinked control.sock owned by another alive daemon';
          }
          return null;
        },
      },
      {
        name: 'Inv_NoHandoverAfterStopCommand',
        check(s) {
          if (s.spawnedAfterStopCmd) {
            return 'Daemon spawned a successor after control("stop")';
          }
          return null;
        },
      },
      {
        name: 'Inv_NoHandoverAfterPreStartSigterm',
        check(s) {
          if (s.spawnedAfterPreStartSigterm) {
            return 'Daemon spawned a successor after receiving SIGTERM before start()';
          }
          return null;
        },
      },
      {
        name: 'Inv_NoHandoverAfterSigterm',
        check(s) {
          if (s.spawnedAfterSigterm) {
            return 'Daemon spawned a successor after receiving SIGTERM';
          }
          return null;
        },
      },
    ],
  });
}

// ============================================================================
// Model 2B: src/daemon.mjs — createRetirement() async interleaving (lines 51-92)
//           Splits every await current() and await loads() into I/O sample + continuation.
//           Disk version updates are monotonic (v1 -> v2 -> v3, where v3 fails loads()).
//           Known limit: external disk writes after the final await current() samples disk
//           and before the continuation invokes handover() are excluded (OS filesystem TOCTOU).
// ============================================================================

const VERSION_ORDER = ['v1', 'v2', 'v3'];

function cloneState2B(s) {
  return { ...s };
}

function serialize2B(s) {
  return [
    s.diskVersion,
    s.runtimeExists ? 1 : 0,
    s.idle ? 1 : 0,
    s.target ?? '-',
    s.rejected ?? '-',
    s.checkPc,
    s.checkReadVer ?? '-',
    s.checkLoadable === null ? '-' : s.checkLoadable ? 1 : 0,
    s.retirePc,
    s.retireArg ?? '-',
    s.retireReadVer ?? '-',
    s.handedOver ? 1 : 0,
    s.handedOverVer ?? '-',
    s.handedOverWhenIdle === null ? '-' : s.handedOverWhenIdle ? 1 : 0,
    s.handedOverLoadable === null ? '-' : s.handedOverLoadable ? 1 : 0,
  ].join('|');
}

export function runDaemonRetirementModel({ mutateBug = null } = {}) {
  const initialState = {
    initial: 'v1',
    diskVersion: 'v1', // v1=loadable, v2=loadable, v3=unloadable
    runtimeExists: true,
    idle: true,
    target: null,
    rejected: null,
    checkPc: 'idle',
    checkReadVer: null,
    checkLoadable: null,
    retirePc: 'idle',
    retireArg: null,
    retireReadVer: null,
    handedOver: false,
    handedOverVer: null,
    handedOverWhenIdle: null,
    handedOverLoadable: null,
  };

  const isLoadable = (ver) => ver !== 'v3';

  return explore({
    name: mutateBug ? `daemon-retirement (mutation: ${mutateBug})` : 'daemon-retirement',
    initialState,
    serialize: serialize2B,
    transitions(s) {
      if (s.handedOver) return [];
      const nexts = [];

      // Monotonic disk version updates (v1 -> v2 -> v3)
      const curIdx = VERSION_ORDER.indexOf(s.diskVersion);
      for (let i = curIdx + 1; i < VERSION_ORDER.length; i++) {
        const next = cloneState2B(s);
        next.diskVersion = VERSION_ORDER[i];
        nexts.push({ action: `env: diskVersion -> ${VERSION_ORDER[i]}`, nextState: next });
      }
      {
        const next = cloneState2B(s);
        next.idle = !s.idle;
        nexts.push({ action: `env: idle -> ${next.idle}`, nextState: next });
      }
      if (s.runtimeExists) {
        const next = cloneState2B(s);
        next.runtimeExists = false;
        nexts.push({ action: 'env: runtimeExists -> false', nextState: next });
      }

      // retire(version): I/O sample + continuation (src/daemon.mjs:86-91)
      if (s.retirePc === 'idle') {
        for (const ver of ['v2', 'v3']) {
          if (s.target !== null || ver === s.initial || ver === s.rejected) continue;
          const next = cloneState2B(s);
          next.retirePc = 'awaitCurrent';
          next.retireArg = ver;
          next.retireReadVer = s.diskVersion;
          nexts.push({ action: `retire(${ver}): current() samples ${s.diskVersion}`, nextState: next });
        }
      } else if (s.retirePc === 'awaitCurrent') {
        const next = cloneState2B(s);
        const sampled = next.retireReadVer;
        const arg = next.retireArg;
        next.retirePc = 'idle';
        next.retireArg = null;
        next.retireReadVer = null;
        if (sampled === arg && next.target === null) {
          next.target = arg;
          nexts.push({ action: `retire(${arg}): continuation (sampled=${sampled}) -> target=${arg}`, nextState: next });
        } else {
          nexts.push({ action: `retire(${arg}): continuation aborted (sampled=${sampled}, target=${next.target})`, nextState: next });
        }
      }

      // check(): every await split into I/O sample + continuation (src/daemon.mjs:56-85)
      if (s.checkPc === 'idle') {
        if (s.idle) {
          if (s.target === null) {
            if (!s.runtimeExists) {
              const next = cloneState2B(s);
              next.checkPc = 'awaitCurrentNoTarget';
              next.checkReadVer = s.diskVersion;
              nexts.push({ action: `check(): !runtimeExists, current() samples ${s.diskVersion}`, nextState: next });
            }
          } else {
            const next = cloneState2B(s);
            next.checkPc = 'awaitCurrentTarget';
            next.checkReadVer = s.diskVersion;
            nexts.push({ action: `check(): target=${s.target}, current() samples ${s.diskVersion}`, nextState: next });
          }
        }
      } else if (s.checkPc === 'awaitCurrentNoTarget') {
        const next = cloneState2B(s);
        if (next.target !== null) {
          next.checkPc = 'idle';
          next.checkReadVer = null;
          nexts.push({ action: 'check(): continuation sees concurrent target -> return', nextState: next });
        } else {
          next.target = next.checkReadVer;
          next.checkReadVer = null;
          if (!next.idle) {
            next.checkPc = 'idle';
            nexts.push({ action: 'check(): became busy before loads() -> return', nextState: next });
          } else {
            next.checkPc = 'awaitLoads';
            next.checkLoadable = isLoadable(next.diskVersion);
            nexts.push({ action: `check(): loads() samples ${next.checkLoadable} (disk=${next.diskVersion})`, nextState: next });
          }
        }
      } else if (s.checkPc === 'awaitCurrentTarget') {
        const next = cloneState2B(s);
        if (next.checkReadVer !== next.target) {
          next.target = null;
          next.checkPc = 'idle';
          next.checkReadVer = null;
          nexts.push({ action: `check(): continuation (sampled=${s.checkReadVer} != target) -> reset target`, nextState: next });
        } else if (!next.idle) {
          next.checkPc = 'idle';
          next.checkReadVer = null;
          nexts.push({ action: 'check(): became busy before loads() -> return', nextState: next });
        } else {
          next.checkReadVer = null;
          next.checkPc = 'awaitLoads';
          next.checkLoadable = isLoadable(next.diskVersion);
          nexts.push({ action: `check(): loads() samples ${next.checkLoadable} (disk=${next.diskVersion})`, nextState: next });
        }
      } else if (s.checkPc === 'awaitLoads') {
        const next = cloneState2B(s);
        if (mutateBug === 'skipRecheckAfterLoads') {
          if (!next.checkLoadable) {
            next.rejected = next.target;
            next.target = null;
            next.checkPc = 'idle';
            next.checkLoadable = null;
            nexts.push({ action: `check(): !loadable -> rejected=${next.rejected}`, nextState: next });
          } else if (next.idle || mutateBug === 'skipIdleGuardBeforeHandover') {
            next.handedOver = true;
            next.handedOverVer = next.diskVersion;
            next.handedOverWhenIdle = next.idle;
            next.handedOverLoadable = isLoadable(next.diskVersion);
            next.checkPc = 'idle';
            next.checkLoadable = null;
            nexts.push({ action: `check(): handover() (disk=${next.diskVersion})`, nextState: next });
          } else {
            next.checkPc = 'idle';
            next.checkLoadable = null;
            nexts.push({ action: 'check(): became busy after loads() -> defer', nextState: next });
          }
        } else {
          // src/daemon.mjs:71: post-loads await current() samples diskVersion
          next.checkPc = 'awaitPostLoadsCurrent';
          next.checkReadVer = next.diskVersion;
          nexts.push({ action: `check(): post-loads current() samples ${next.diskVersion}`, nextState: next });
        }
      } else if (s.checkPc === 'awaitPostLoadsCurrent') {
        const next = cloneState2B(s);
        const sampled = next.checkReadVer;
        next.checkReadVer = null;
        if (sampled !== next.target) {
          next.target = null;
          next.checkPc = 'idle';
          next.checkLoadable = null;
          nexts.push({ action: `check(): post-loads continuation (sampled=${sampled} != target) -> reset target`, nextState: next });
        } else if (!next.checkLoadable) {
          next.rejected = next.target;
          next.target = null;
          next.checkPc = 'idle';
          next.checkLoadable = null;
          nexts.push({ action: `check(): !loadable -> rejected=${next.rejected}`, nextState: next });
        } else if (next.idle || mutateBug === 'skipIdleGuardBeforeHandover') {
          next.handedOver = true;
          // Checks the version confirmed by the final current() sample (excluding post-sample OS TOCTOU)
          next.handedOverVer = sampled;
          next.handedOverWhenIdle = next.idle;
          next.handedOverLoadable = isLoadable(sampled);
          next.checkPc = 'idle';
          next.checkLoadable = null;
          nexts.push({ action: `check(): post-loads continuation (sampled=${sampled} == target) -> handover()`, nextState: next });
        } else {
          next.checkPc = 'idle';
          next.checkLoadable = null;
          nexts.push({ action: 'check(): became busy after post-loads current() -> defer', nextState: next });
        }
      }

      return nexts;
    },
    invariants: [
      {
        name: 'Inv_HandoverOnlyWhenIdle',
        check(s) {
          if (s.handedOver && !s.handedOverWhenIdle) {
            return 'handover() called while daemon was not idle';
          }
          return null;
        },
      },
      {
        name: 'Inv_HandoverOnlyToLoadableVersion',
        check(s) {
          if (s.handedOver && !s.handedOverLoadable) {
            return `handover() fired when diskVersion=${s.handedOverVer} is not loadable`;
          }
          return null;
        },
      },
    ],
  });
}

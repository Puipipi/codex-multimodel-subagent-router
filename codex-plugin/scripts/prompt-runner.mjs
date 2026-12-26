// Isolate synchronous catalog/SQLite work from HTTP settings and board traffic.
// Only advisory submissions use this runner. Dispatch guards stay synchronous.
import {Worker, parentPort, workerData} from 'node:worker_threads';

if (workerData?.routerPrompt === true && parentPort) {
  const {handleHook} = await import('./route-hook.mjs');
  parentPort.on('message', async ({id, input, deadline}) => {
    let output = null;
    try {
      if (Date.now() < deadline && input.hook_event_name === 'UserPromptSubmit') {
        ({output} = await handleHook({input, overrideSessionId:input.session_id, promptDeadline:deadline}));
      }
    } catch {
      // Leave the next real delegation hook responsible for the reminder.
    }
    parentPort.postMessage({id, output});
  });
}

export function createPromptRunner({budgetMs = 1500, limit = 16,
  start = () => new Worker(new URL(import.meta.url),{workerData:{routerPrompt:true}})} = {}) {
  let worker, sequence = 0, closed = false;
  const pending = new Map();
  function settle(id, output) {
    const ticket = pending.get(id);
    if (!ticket) return;
    pending.delete(id);
    clearTimeout(ticket.timer);
    clearTimeout(ticket.watchdog);
    ticket.resolve(output);
  }
  function reset(instance) {
    if (worker !== instance) return;
    worker = null;
    for (const id of pending.keys()) settle(id, null);
  }
  function connect() {
    const instance = start();
    worker = instance;
    instance.on('message', ({id, output}) => settle(id, output));
    instance.once('error', () => reset(instance));
    instance.once('exit', () => reset(instance));
    return instance;
  }
  return {
    async run(input) {
      if (closed || input.hook_event_name !== 'UserPromptSubmit' || pending.size >= limit) return null;
      const deadline = Date.now() + budgetMs;
      const id = ++sequence;
      let instance;
      try { instance = worker ?? connect(); } catch { return null; }
      return new Promise(resolve => {
        const timer = setTimeout(() => {
          // Keep expired requests counted until acknowledged to bound the backlog
          // even if an OS read is stuck. A late response cannot reach another turn.
          resolve(null);
          const ticket = pending.get(id);
          if (ticket) ticket.watchdog = setTimeout(() => {
            // Restart only after exit. Never grow the pool or replay stale work.
            if (worker === instance && pending.has(id)) void instance.terminate();
          }, 10_000);
        }, Math.max(0,deadline-Date.now()));
        pending.set(id,{resolve,timer});
        try { instance.postMessage({id, input, deadline}); }
        catch { settle(id,null); }
      });
    },
    close() {
      closed = true;
      if (worker) {
        const instance = worker;
        reset(instance);
        return instance.terminate();
      }
    },
  };
}

import { MessageChannel } from "worker_threads";
import type { ThreadHandle } from "../../src/request-thread";
import type { FromThread, ToThread } from "../../src/request-thread-protocol";
import type { RuntimeOptions } from "../../src/request-thread-runtime";
import { serveThread } from "../../src/request-thread-runtime";

/**
 * The request thread's two sides joined by a channel in one thread: every message is
 * structured-cloned as between threads, and the test's coverage sees the thread's code.
 */
export interface Loopback extends ThreadHandle {
  /** Messages posted to the thread so far. */
  readonly sent: ToThread[];
  /** Ends the thread as a crash does: its `exit` listeners run. */
  die(code?: number): void;
}

export function loopbackThread(opts: RuntimeOptions = {}): Loopback {
  const { port1, port2 } = new MessageChannel();
  serveThread(port2, opts);
  const exits: ((code: number) => void)[] = [];
  const sent: ToThread[] = [];
  const close = (): void => {
    port1.close();
    port2.close();
  };
  return {
    sent,
    postMessage(m: ToThread) {
      sent.push(m);
      port1.postMessage(m);
    },
    on(event: string, listener: unknown) {
      if (event === "message") {
        port1.on("message", listener as (m: FromThread) => void);
      } else if (event === "exit") {
        exits.push(listener as (code: number) => void);
      }
      return undefined;
    },
    terminate: close,
    die(code = 1) {
      close();
      exits.forEach((l) => l(code));
    }
  };
}

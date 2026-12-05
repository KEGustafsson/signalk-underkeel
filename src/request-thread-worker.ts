import { parentPort } from "worker_threads";
import { serveThread } from "./request-thread-runtime";

/** The request thread's entry (`request-thread.ts`): it serves its parent's port. */
if (parentPort) {
  serveThread(parentPort);
}

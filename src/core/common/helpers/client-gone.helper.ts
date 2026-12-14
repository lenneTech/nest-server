import type { Response } from 'express';

/**
 * Whether the client of a response has gone: the response was destroyed or closed, or its request or socket was.
 *
 * The response alone is not enough. Measured under an abort storm through the full controller route: a share of the
 * aborted downloads reached delivery with the socket and the request already destroyed while the response still read
 * `destroyed: false, closed: false` and never emitted `close` — those held their S3 socket until the idle guard ran
 * out. A request destroyed BEFORE its end was aborted. One destroyed after its body was read to the end has merely
 * completed: Node destroys it by itself then, on a healthy connection (a POST export, or any request whose body a
 * middleware read), so only `destroyed && !readableEnded` counts, next to a destroyed socket.
 */
export function isResponseGone(res: Response): boolean {
  const r = res as Response & { closed?: boolean };
  return !!(r.destroyed || r.closed || isRequestAborted(r.req) || r.socket?.destroyed);
}

/** A request destroyed before its end: the client has gone. Node also destroys a request whose body was read to the end. */
function isRequestAborted(req: undefined | { destroyed?: boolean; readableEnded?: boolean }): boolean {
  return !!req?.destroyed && !req.readableEnded;
}

/**
 * An `AbortSignal` that fires when the client of a download has gone — on the same signals `pipeFileToResponse()`
 * releases a source on: the response closes, the request closes before its end, or the socket ends or closes before
 * the response finished (see {@link isResponseGone} for why the response alone is not enough, and why a request read
 * to the end is not a gone client). Pass it as `abortSignal` to `getFileStream()` / `CoreS3Service.getObject()` from
 * a project's own download route, so an S3 request that still waits for a free socket is dropped instead of taking
 * one later for nobody. The socket listeners are removed once the response is done, so a keep-alive socket carries
 * none of them into its next request.
 */
export function downloadAbortSignal(res: Response): AbortSignal {
  const controller = new AbortController();
  if (isResponseGone(res)) {
    controller.abort();
    return controller.signal;
  }
  const req = res.req;
  const socket = res.socket;
  const abortWhileUnfinished = () => {
    if (!res.writableFinished) {
      controller.abort();
    }
  };
  // A request read to the end is closed by Node itself on a healthy connection — not the client leaving. A client
  // that leaves after its body was read is reported by the socket (and usually the response)
  const abortOnRequestClose = () => {
    if (!req?.readableEnded) {
      abortWhileUnfinished();
    }
  };
  if (typeof req?.once === 'function') {
    req.once('close', abortOnRequestClose);
  }
  socket?.once('end', abortWhileUnfinished);
  socket?.once('close', abortWhileUnfinished);
  const cleanUp = () => {
    socket?.removeListener('end', abortWhileUnfinished);
    socket?.removeListener('close', abortWhileUnfinished);
  };
  res.once('finish', cleanUp);
  res.once('close', () => {
    cleanUp();
    controller.abort();
  });
  return controller.signal;
}

/**
 * An `AbortSignal` that fires when the client of a request has gone (12.17.2): the AI module hands it to a run's LLM
 * calls and tools, so neither keeps working, and spending budget, for a browser that closed the connection.
 *
 * Only a response the server has not ended yet can lose its client. Node closes a response after a normal end too, and
 * work that outlives its response on purpose — a listener started from the request, a run after a `202` — must keep
 * going: once `res.end()` was called the signal never fires, and a response already ended yields one that never does.
 * {@link downloadAbortSignal} decides what "gone" means before that.
 */
export function clientGoneSignal(res: Response): AbortSignal {
  const controller = new AbortController();
  if (res.writableEnded) {
    return controller.signal;
  }
  const gone = downloadAbortSignal(res);
  const forward = () => {
    if (!res.writableEnded) {
      controller.abort();
    }
  };
  if (gone.aborted) {
    forward();
  } else {
    gone.addEventListener('abort', forward, { once: true });
  }
  return controller.signal;
}

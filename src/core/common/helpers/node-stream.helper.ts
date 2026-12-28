import { Stream } from 'node:stream';

/**
 * Whether a value is a Node stream: a file on its way, but also the response, request or socket of a call.
 *
 * Everything that walks through data property by property leaves one alone. A download route returns its response
 * (`return pipeFileToResponse(stream, res)`), and the walk went on into the socket and replaced Node's lists of listeners
 * with copies. Node then skipped listeners when a client left, its own and the ones that release the file.
 */
export function isNodeStream(value: unknown): value is Stream {
  return value instanceof Stream;
}

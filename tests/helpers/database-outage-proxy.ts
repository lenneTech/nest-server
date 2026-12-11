import net from 'node:net';

/**
 * A TCP proxy in front of a database that a test can take down and bring back (11.47.0).
 *
 * Seen from the application this is a real outage, without touching the shared test containers: `down()` resets every
 * open connection (the client reads ECONNRESET, as when a server process dies) and stops listening (every new
 * connection is refused, as while the server restarts); `up()` listens again on the same port.
 */
export class DatabaseOutageProxy {
  private server?: net.Server;
  private readonly sockets = new Set<net.Socket>();
  port = 0;

  constructor(private readonly target: { host: string; port: number }) {}

  /** Starts listening, on the same port as before after a `down()` */
  async up(): Promise<void> {
    const server = net.createServer((client) => {
      const upstream = net.connect(this.target.port, this.target.host);
      for (const socket of [client, upstream]) {
        this.sockets.add(socket);
        socket.on('close', () => this.sockets.delete(socket));
        socket.on('error', () => socket.destroy());
      }
      client.pipe(upstream);
      upstream.pipe(client);
      client.on('close', () => upstream.destroy());
      upstream.on('close', () => client.destroy());
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.port, '127.0.0.1', () => resolve());
    });
    this.port = (server.address() as net.AddressInfo).port;
    this.server = server;
  }

  /** Resets every open connection and refuses new ones until `up()` */
  async down(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    for (const socket of this.sockets) {
      socket.resetAndDestroy();
    }
    this.sockets.clear();
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  /** The proxy's address in place of the target's, in a connection URL */
  url(targetUrl: string): string {
    return targetUrl.replace(`${this.target.host}:${this.target.port}`, `127.0.0.1:${this.port}`);
  }
}

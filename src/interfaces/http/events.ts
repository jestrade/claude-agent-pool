import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Pool } from '../../application/pool/pool.ts';
import type { Step, Task } from '../../domain/types.ts';

/** Live events to the browser (Server-Sent Events). */
export interface EventHub {
  broadcast(event: Record<string, unknown>): void;
  /** Answers a request by keeping it open and sending it every later event. */
  connect(req: IncomingMessage, res: ServerResponse): void;
}

export function createEventHub(): EventHub {
  const clients = new Set<ServerResponse>();

  // Keeps the event connections alive even without activity.
  setInterval(() => {
    for (const res of clients) res.write(': ping\n\n');
  }, 25_000).unref();

  return {
    broadcast(event) {
      const frame = `data: ${JSON.stringify(event)}\n\n`;
      for (const res of clients) res.write(frame);
    },
    connect(req, res) {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
      });
      res.write(': connected\n\n');
      clients.add(res);
      req.on('close', () => clients.delete(res));
    },
  };
}

/** Sends what happens in the pool to the board. */
export function forwardPoolEvents(pool: Pool, hub: EventHub): void {
  pool.scheduler.on('step', (step: Step) => hub.broadcast({ type: 'step', step }));
  pool.scheduler.on('task', (task: Task) => hub.broadcast({ type: 'task', task }));
  pool.scheduler.on('task-deleted', (taskId: string) => hub.broadcast({ type: 'task-deleted', taskId }));
  pool.scheduler.on('activity', (step: Step, text: string) => hub.broadcast({ type: 'activity', stepId: step.id, text }));
  pool.events.on('limits', (limits) => hub.broadcast({ type: 'limits', limits }));
}

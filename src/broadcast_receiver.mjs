import { DurableObject } from 'cloudflare:workers';

export function broadcastReceiver({ presenceEvent, socketId } = {}) {
    return class extends DurableObject {
        async fetch(request) {
            if (request.method === 'POST' && new URL(request.url).pathname === '/broadcast') {
                const event = await request.json();
                const recipients = this.openSockets().filter(
                    (socket) => event.except == null || socket.deserializeAttachment() !== event.except,
                );
                this.send(recipients, event);
                return new Response(null, { status: 204 });
            }

            if (request.method !== 'GET' || request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
                return new Response('Expected a WebSocket upgrade.', { status: 426 });
            }

            const id = await socketId?.(request);
            const [client, server] = Object.values(new WebSocketPair());
            this.ctx.acceptWebSocket(server);
            if (id != null) {
                server.serializeAttachment(id);
            }
            this.publishPresence();
            return new Response(null, { status: 101, webSocket: client });
        }

        webSocketClose(socket, code, reason) {
            if (socket.readyState === WebSocket.CLOSING && code !== 1006) {
                if (code >= 1000 && code < 5000 && ![1004, 1005, 1015].includes(code)) {
                    socket.close(code, reason);
                } else {
                    socket.close();
                }
            }
            this.publishPresence(socket);
        }

        publishPresence(leaving) {
            if (presenceEvent) {
                const recipients = this.openSockets().filter((socket) => socket !== leaving);
                this.send(recipients, { event: presenceEvent, payload: { count: recipients.length } });
            }
        }

        openSockets() {
            return this.ctx.getWebSockets().filter((socket) => socket.readyState === WebSocket.OPEN);
        }

        send(recipients, event) {
            const frame = JSON.stringify(event);
            for (const socket of recipients) {
                try {
                    socket.send(frame);
                } catch {
                    // A socket can close after its state has been read.
                }
            }
        }
    };
}

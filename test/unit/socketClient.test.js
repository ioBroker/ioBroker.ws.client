/**
 * Unit tests of the built client against a real WebSocket server.
 *
 * The client has no export, it assigns itself to `globalThis.io`, so the tests load
 * build/cjs/socket.io.js and create every client with `io.connect()`. They therefore
 * run against the build: `npm run build && npm test`.
 */
'use strict';

const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { after, afterEach, before, beforeEach, describe, it, mock } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { WebSocket, WebSocketServer } = require('ws');

require('../../build/cjs/socket.io.js');

const MESSAGE = 0;
const PING = 1;
const PONG = 2;
const CALLBACK = 3;
const READY = [MESSAGE, 0, '___ready___'];

/** Waits until the condition is true and fails with a readable error after `ms` milliseconds */
async function until(condition, what, ms = 2000) {
    // performance.now(), because some tests mock Date
    const end = performance.now() + ms;
    while (!condition()) {
        if (performance.now() >= end) {
            throw new Error(`Timeout waiting for ${what}`);
        }
        await delay(5);
    }
}

/** A connection of the client as the server sees it */
class ServerConnection {
    constructor(ws, path) {
        this.ws = ws;
        this.path = path;
        this.messages = [];
        this.query = new URL(path, 'http://127.0.0.1').searchParams;
        /** Answers every ping of the client with a pong */
        this.answerPings = false;

        ws.on('error', () => {});
        ws.on('message', data => {
            const message = JSON.parse(data.toString());
            this.messages.push(message);
            if (this.answerPings && message[0] === PING) {
                this.send([PONG]);
            }
        });
    }

    get isOpen() {
        return this.ws.readyState === WebSocket.OPEN;
    }

    get isClosed() {
        return this.ws.readyState === WebSocket.CLOSED;
    }

    send(message) {
        this.ws.send(JSON.stringify(message));
    }

    ready() {
        this.send(READY);
    }

    /** Resolves with the first message that matches the filter, also if it was received before */
    async message(filter, what) {
        await until(() => this.messages.some(filter), what);
        return this.messages.find(filter);
    }
}

/** WebSocket server on a random port, which speaks the protocol of ioBroker.ws */
class TestServer {
    constructor(http, wss) {
        this.http = http;
        this.wss = wss;
        this.connections = [];
        /** Sends the ready message to every new connection at once */
        this.sendReady = true;
        this.stopped = false;

        wss.on('connection', (ws, request) => {
            const connection = new ServerConnection(ws, request.url || '');
            this.connections.push(connection);
            if (this.sendReady) {
                connection.ready();
            }
        });
    }

    static async start() {
        const http = createServer();
        const server = new TestServer(http, new WebSocketServer({ server: http }));
        await new Promise(resolve => http.listen(0, '127.0.0.1', () => resolve()));
        return server;
    }

    get url() {
        return `http://127.0.0.1:${this.http.address().port}/`;
    }

    /** Resolves with the n-th connection, 1 is the first one */
    async connection(n) {
        await until(() => this.connections.length >= n, `connection ${n}`);
        return this.connections[n - 1];
    }

    async stop() {
        if (this.stopped) {
            return;
        }
        this.stopped = true;
        this.wss.clients.forEach(ws => ws.terminate());
        this.wss.close();
        this.http.closeAllConnections();
        await new Promise(resolve => this.http.close(resolve));
    }
}

/** WebSocket of ws, which remembers the URLs it was created with. It connects wss URLs without TLS */
class RecordingWebSocket extends WebSocket {
    static urls = [];
    static sockets = [];

    constructor(url) {
        RecordingWebSocket.urls.push(url);
        super(url.replace(/^wss:/, 'ws:'));
        RecordingWebSocket.sockets.push(this);
    }
}

describe('ws client', () => {
    const clients = [];
    let server;
    let consoleWarn;
    let consoleError;
    let markers = 0;

    /** Creates a client with spies as connect, reconnect, disconnect and error handlers */
    function connectClient(options = {}, url = server.url) {
        // io.connect() connects at once, so a handler is registered after the first attempt
        const client = globalThis.io.connect(url, { WebSocket, connectInterval: 10, ...options });
        clients.push(client);
        const handlers = { connect: mock.fn(), reconnect: mock.fn(), disconnect: mock.fn(), error: mock.fn() };
        Object.entries(handlers).forEach(([name, handler]) => client.on(name, handler));
        return { client, handlers };
    }

    /** Connects a client and waits for the ready message */
    async function connectedClient(options = {}) {
        const { client, handlers } = connectClient(options);
        const connection = await server.connection(1);
        await until(() => client.connected, 'the ready message');
        return { client, connection, handlers };
    }

    /** Sends an event and waits until the client got it, so all messages sent before are processed too */
    async function processed(client, connection) {
        const name = `marker${++markers}`;
        const marker = mock.fn();
        client.on(name, marker);
        connection.send([MESSAGE, 0, name]);
        await until(() => marker.mock.callCount() > 0, 'the marker event');
        client.off(name, marker);
    }

    function logged(spy, text) {
        return spy.mock.calls.filter(call => String(call.arguments[0]).includes(text)).length;
    }

    function errors(handlers) {
        return handlers.error.mock.calls.map(call => String(call.arguments[0]));
    }

    before(() => {
        // The client logs every step
        mock.method(console, 'log', () => {});
        consoleWarn = mock.method(console, 'warn', () => {});
        consoleError = mock.method(console, 'error', () => {});
    });

    beforeEach(async () => {
        consoleWarn.mock.resetCalls();
        consoleError.mock.resetCalls();
        RecordingWebSocket.urls = [];
        RecordingWebSocket.sockets = [];
        server = await TestServer.start();
    });

    afterEach(async () => {
        clients.splice(0).forEach(client => client.destroy());
        await server.stop();
        mock.timers.reset();
    });

    after(async () => {
        // The client sockets of the last test log their close event a moment after the server stopped
        await delay(50);
        mock.restoreAll();
    });

    describe('connect', () => {
        it('connects with a new sid, the name and the token and without the hash', async () => {
            connectClient({ name: 'my app', token: 'abc.def' }, `${server.url}path?sid=123#hash`);

            const connection = await server.connection(1);

            assert.match(connection.path, /^\/path\?sid=\d+&name=my%20app&token=abc\.def$/);
            assert.notEqual(connection.query.get('sid'), '123');
        });

        it('keeps the other query parameters of the URL', async () => {
            connectClient({ name: 'option' }, `${server.url}?a=1&name=url`);

            const connection = await server.connection(1);

            assert.equal(connection.query.get('a'), '1');
            assert.deepEqual(connection.query.getAll('name'), ['url']);
        });

        it('replaces a sid without value and keeps a name without value of the URL', async () => {
            connectClient({ name: 'option' }, `${server.url}?sid&name=`);

            const connection = await server.connection(1);

            assert.equal(connection.query.getAll('sid').length, 1);
            assert.match(connection.query.get('sid') ?? '', /^\d+$/);
            assert.deepEqual(connection.query.getAll('name'), ['']);
        });

        it('connects to the ws URL of an http URL and to the wss URL of an https URL', async () => {
            const { client: http } = connectClient({ WebSocket: RecordingWebSocket });
            const { client: https } = connectClient(
                { WebSocket: RecordingWebSocket },
                server.url.replace(/^http:/, 'https:'),
            );

            await until(() => http.connected && https.connected, 'both connections');

            const host = new URL(server.url).host;
            assert.ok(RecordingWebSocket.urls[0].startsWith(`ws://${host}/?sid=`), RecordingWebSocket.urls[0]);
            assert.ok(RecordingWebSocket.urls[1].startsWith(`wss://${host}/?sid=`), RecordingWebSocket.urls[1]);
        });

        it('is connected only after the ready message and then calls the connect handlers with true', async () => {
            server.sendReady = false;
            const { client, handlers } = connectClient();
            const connection = await server.connection(1);

            await delay(20);
            assert.equal(client.connected, false);
            assert.equal(handlers.connect.mock.callCount(), 0);

            connection.ready();
            await until(() => client.connected, 'the ready message');

            assert.deepEqual(
                handlers.connect.mock.calls.map(call => call.arguments),
                [[true]],
            );
            assert.equal(handlers.reconnect.mock.callCount(), 0);
        });
    });

    describe('emit', () => {
        it('sends a message with and without arguments', async () => {
            const { client, connection } = await connectedClient();

            client.emit('noArgs');
            client.emit('withArgs', 1, 'two', { three: 3 });

            await until(() => connection.messages.length === 2, 'the messages');
            assert.deepEqual(connection.messages, [
                [MESSAGE, 1, 'noArgs'],
                [MESSAGE, 2, 'withArgs', [1, 'two', { three: 3 }]],
            ]);
        });

        it('routes the answers by id to the callbacks', async () => {
            const { client, connection } = await connectedClient();
            const first = mock.fn();
            const second = mock.fn();

            client.emit('getState', 'system.adapter.admin.0.alive', first);
            client.emit('getVersion', second);

            await until(() => connection.messages.length === 2, 'the requests');
            assert.deepEqual(connection.messages, [
                [CALLBACK, 1, 'getState', ['system.adapter.admin.0.alive']],
                [CALLBACK, 2, 'getVersion', []],
            ]);

            connection.send([CALLBACK, 2, 'getVersion', [null, '7.0.1', 'admin']]);
            connection.send([CALLBACK, 1, 'getState', [null, { val: true }]]);
            await until(() => first.mock.callCount() === 1, 'the answers');

            assert.deepEqual(
                first.mock.calls.map(call => call.arguments),
                [[null, { val: true }]],
            );
            assert.deepEqual(
                second.mock.calls.map(call => call.arguments),
                [[null, '7.0.1', 'admin']],
            );
        });

        it('ignores a second answer and answers with an unknown id', async () => {
            const { client, connection } = await connectedClient();
            const callback = mock.fn();
            client.emit('getState', 'id', callback);
            await connection.message(message => message[2] === 'getState', 'the request');

            connection.send([CALLBACK, 1, 'getState', ['first']]);
            connection.send([CALLBACK, 1, 'getState', ['second']]);
            connection.send([CALLBACK, 99, 'getState', ['unknown']]);
            await processed(client, connection);

            assert.deepEqual(
                callback.mock.calls.map(call => call.arguments),
                [['first']],
            );
        });

        it('queues emits before the ready message and sends them after it', async () => {
            server.sendReady = false;
            const { client } = connectClient();
            const callback = mock.fn();

            client.emit('first', 'x');
            client.emit('second', callback);
            const connection = await server.connection(1);
            await delay(20);
            assert.deepEqual(connection.messages, []);

            connection.ready();
            await until(() => connection.messages.length === 2, 'the queued messages');
            assert.deepEqual(connection.messages, [
                [MESSAGE, 1, 'first', ['x']],
                [CALLBACK, 2, 'second', []],
            ]);

            connection.send([CALLBACK, 2, 'second', ['answer']]);
            await until(() => callback.mock.callCount() === 1, 'the answer');
            assert.deepEqual(callback.mock.calls[0].arguments, ['answer']);
        });

        it('drops emits while the lost connection is established again', async () => {
            const { client, connection, handlers } = await connectedClient();
            server.sendReady = false;

            connection.ws.terminate();
            const second = await server.connection(2);
            client.emit('lost', 1);
            second.ready();
            await until(() => handlers.reconnect.mock.callCount() === 1, 'the reconnect');
            client.emit('after', 2);

            await second.message(message => message[2] === 'after', 'the emit after the reconnect');
            assert.deepEqual(second.messages, [[MESSAGE, 1, 'after', [2]]]);
            assert.equal(logged(consoleWarn, 'Not connected'), 1);
        });

        it('sends binary data of writeFile as base64', async () => {
            const { client, connection } = await connectedClient();

            client.emit('writeFile', 'vis.0', 'main/image.bin', Buffer.from([1, 2, 3]), () => {});
            client.emit('writeFile', 'vis.0', 'main/text.txt', 'text', () => {});

            await until(() => connection.messages.length === 2, 'the requests');
            assert.deepEqual(connection.messages, [
                [CALLBACK, 1, 'writeFile', ['vis.0', 'main/image.bin', 'AQID']],
                [CALLBACK, 2, 'writeFile', ['vis.0', 'main/text.txt', 'text']],
            ]);
        });
    });

    describe('answers without arguments', () => {
        it('calls the callback without arguments and keeps the connection', async () => {
            const { client, connection } = await connectedClient();
            const callback = mock.fn();

            client.emit('logout', callback);
            await connection.message(message => message[2] === 'logout', 'the request');
            // what the server sends if its callback is called without arguments
            connection.send([CALLBACK, 1, 'logout']);

            await until(() => callback.mock.callCount() === 1, 'the answer');
            assert.deepEqual(callback.mock.calls[0].arguments, []);
            assert.equal(client.connected, true);
        });
    });

    describe('events of the server', () => {
        it('calls the handlers of an event with its arguments', async () => {
            const { client, connection } = await connectedClient();
            const first = mock.fn();
            const second = mock.fn();
            client.on('stateChange', first);
            client.on('stateChange', second);

            connection.send([MESSAGE, 7, 'stateChange', ['system.adapter.admin.0.alive', { val: true }]]);

            await until(() => second.mock.callCount() === 1, 'the event');
            for (const handler of [first, second]) {
                assert.deepEqual(
                    handler.mock.calls.map(call => call.arguments),
                    [['system.adapter.admin.0.alive', { val: true }]],
                );
            }
        });

        it('calls the handlers without arguments when the event has none', async () => {
            const { client, connection } = await connectedClient();
            const handler = mock.fn();
            client.on('reauthenticate', handler);

            connection.send([MESSAGE, 8, 'reauthenticate']);

            await until(() => handler.mock.callCount() === 1, 'the event');
            assert.deepEqual(handler.mock.calls[0].arguments, []);
        });

        it('calls the event handlers with the client as this and the callbacks without it', async () => {
            const { client, connection } = await connectedClient();
            const handler = mock.fn();
            const callback = mock.fn();
            client.on('event', handler);
            client.emit('request', callback);
            await connection.message(message => message[2] === 'request', 'the request');

            connection.send([MESSAGE, 5, 'event', [1]]);
            connection.send([CALLBACK, 1, 'request', [null]]);
            await processed(client, connection);

            assert.equal(handler.mock.calls[0].this, client);
            assert.equal(callback.mock.calls[0].this, null);
        });

        it('does not call error and reconnect handlers removed by off()', async () => {
            const { client, connection, handlers } = await connectedClient({ authTimeout: 50 });
            client.off('error', handlers.error);
            client.off('reconnect', handlers.reconnect);
            const disconnected = mock.fn();
            client.on('disconnect', disconnected);

            client.emit('authenticate', () => {});
            await connection.message(message => message[2] === 'authenticate', 'the request');
            // no answer: the authenticate timeout reports an error and reconnects
            await until(() => disconnected.mock.callCount() === 1, 'the authenticate timeout');
            await until(() => client.connected, 'the reconnect');

            assert.equal(handlers.error.mock.callCount(), 0);
            assert.equal(handlers.reconnect.mock.callCount(), 0);
        });

        it('ignores on() without a handler and off() of an unknown handler', async () => {
            const { client, connection } = await connectedClient();
            const handler = mock.fn();
            client.on('event', undefined);
            client.on('event', handler);

            client.off('event', () => {});
            client.off('unknown', handler);
            client.off('error', () => {});
            connection.send([MESSAGE, 5, 'event', ['ok']]);

            await until(() => handler.mock.callCount() === 1, 'the event');
            assert.deepEqual(handler.mock.calls[0].arguments, ['ok']);
        });

        it('does not call an event handler removed by off()', async () => {
            const { client, connection } = await connectedClient();
            const removed = mock.fn();
            const kept = mock.fn();
            client.on('objectChange', removed);
            client.on('objectChange', kept);

            client.off('objectChange', removed);
            connection.send([MESSAGE, 9, 'objectChange', ['id', null]]);
            await until(() => kept.mock.callCount() === 1, 'the event');

            client.off('objectChange', kept);
            connection.send([MESSAGE, 10, 'objectChange', ['id', null]]);
            await processed(client, connection);

            assert.equal(removed.mock.callCount(), 0);
            assert.equal(kept.mock.callCount(), 1);
        });

        it('does not call connect and disconnect handlers removed by off()', async () => {
            server.sendReady = false;
            const { client, handlers } = connectClient();
            client.off('connect', handlers.connect);
            client.off('disconnect', handlers.disconnect);

            (await server.connection(1)).ready();
            await until(() => client.connected, 'the ready message');
            client.close(true);

            assert.equal(handlers.connect.mock.callCount(), 0);
            assert.equal(handlers.disconnect.mock.callCount(), 0);
        });

        it('ignores invalid messages', async () => {
            const { client, connection } = await connectedClient();
            const handler = mock.fn();
            client.on('valid', handler);

            connection.ws.send('no json');
            connection.ws.send(Buffer.from([1, 2, 3]));
            connection.send([7, 1, 'valid', ['unknown type']]);
            connection.send([MESSAGE, 2, 'valid', ['ok']]);

            await until(() => handler.mock.callCount() === 1, 'the valid message');
            assert.deepEqual(handler.mock.calls[0].arguments, ['ok']);
            assert.equal(logged(consoleError, 'Received invalid message'), 2);
            assert.equal(logged(consoleWarn, 'Received unknown message type: 7'), 1);
            assert.equal(client.connected, true);
        });

        it('ignores a message that is valid JSON but no array', async () => {
            const { client } = connectClient({ WebSocket: RecordingWebSocket });
            await until(() => client.connected, 'the ready message');

            // Sending "null" from the server would crash the whole test process, so the message is emitted locally
            assert.doesNotThrow(() => RecordingWebSocket.sockets[0].emit('message', Buffer.from('null'), false));
            assert.equal(logged(consoleError, 'Received invalid message'), 1);
            assert.equal(client.connected, true);
        });
    });

    describe('ping and pong', () => {
        it('answers the ping of the server with a pong', async () => {
            const { connection } = await connectedClient();

            connection.send([PING]);

            assert.deepEqual(await connection.message(message => message[0] === PONG, 'the pong'), [PONG]);
        });

        it('sends pings and keeps the connection while the server answers them', async () => {
            mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() });
            const { client, connection, handlers } = await connectedClient({ pingInterval: 20, pongTimeout: 100 });
            connection.answerPings = true;
            const pings = () => connection.messages.filter(message => message[0] === PING).length;
            // Every message counts as pong for the client, so no other message may be sent here
            const lastPong = () => client.lastPong;

            // 10 intervals are twice the pong timeout: without the pongs the client would close the connection
            for (let i = 1; i <= 10; i++) {
                mock.timers.tick(20);
                await until(() => pings() >= i, `ping ${i}`);
                await until(() => lastPong() === Date.now(), `pong ${i}`);
            }

            assert.equal(pings(), 10);
            assert.equal(handlers.disconnect.mock.callCount(), 0);
            assert.equal(server.connections.length, 1);
            assert.equal(connection.isOpen, true);
        });

        it('reconnects when the server does not answer the pings within pongTimeout', async () => {
            const { connection, handlers } = await connectedClient({ pingInterval: 20, pongTimeout: 100 });

            await until(() => connection.isClosed, 'the close after the pong timeout');

            assert.ok(connection.messages.some(message => message[0] === PING));
            assert.ok(handlers.disconnect.mock.callCount() >= 1);
            await until(() => handlers.reconnect.mock.callCount() >= 1, 'the reconnect');
        });
    });

    describe('reconnect', () => {
        it('calls the disconnect handlers, reconnects with a new sid and then calls the reconnect handlers', async () => {
            const { connection, handlers } = await connectedClient();

            connection.ws.close();
            const second = await server.connection(2);
            await until(() => handlers.reconnect.mock.callCount() === 1, 'the reconnect');

            assert.equal(handlers.disconnect.mock.callCount(), 1);
            assert.deepEqual(
                handlers.connect.mock.calls.map(call => call.arguments),
                [[true]],
            );
            assert.deepEqual(
                handlers.reconnect.mock.calls.map(call => call.arguments),
                [[true]],
            );
            assert.notEqual(second.query.get('sid'), connection.query.get('sid'));
        });

        it('reconnects when no ready message arrives within connectTimeout', async () => {
            server.sendReady = false;
            const { client, handlers } = connectClient({ connectTimeout: 100 });
            const first = await server.connection(1);
            server.sendReady = true;

            await until(() => first.isClosed, 'the close after the connect timeout');
            await until(() => client.connected, 'the ready message of the next connection');

            assert.deepEqual(
                handlers.connect.mock.calls.map(call => call.arguments),
                [[true]],
            );
        });

        it('reconnects after close() without noReconnect', async () => {
            const { client, connection, handlers } = await connectedClient();

            client.close();

            assert.equal(client.connected, false);
            assert.equal(handlers.disconnect.mock.callCount(), 1);
            await until(() => connection.isClosed, 'the close');
            await until(() => client.connected && handlers.reconnect.mock.callCount() >= 1, 'the reconnect');
        });

        it('keeps the new connection when the old one finishes closing after the reconnect', async () => {
            const { client, connection, handlers } = await connectedClient();
            // The server reads the close frame of the client only after the reconnect
            connection.ws.pause();

            client.close();
            const second = await server.connection(2);
            await until(() => handlers.reconnect.mock.callCount() === 1, 'the reconnect');
            connection.ws.resume();
            await until(() => connection.isClosed, 'the close of the first connection');
            await delay(50);

            assert.equal(second.isOpen, true);
            assert.equal(client.connected, true);
            assert.equal(handlers.disconnect.mock.callCount(), 1);
        });

        it('tries again after more attempts than connectMaxAttempt', async () => {
            const { client } = await connectedClient({ WebSocket: RecordingWebSocket, connectMaxAttempt: 2 });

            await server.stop();

            // This client never gives up, connectMaxAttempt only caps the interval between the attempts
            await until(() => RecordingWebSocket.urls.length > 5, 'more attempts than connectMaxAttempt', 5000);
            assert.equal(client.closing, false);
        });

        it('increases the interval between the attempts up to connectMaxAttempt times connectInterval', () => {
            mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
            const attempts = [];
            function ThrowingWebSocket() {
                attempts.push(Date.now());
                throw new Error('no connection');
            }
            connectClient({ WebSocket: ThrowingWebSocket, connectInterval: 100, connectMaxAttempt: 3 });

            // the mocked Date jumps to the end of a tick, so every step ends where an attempt is due
            mock.timers.tick(0);
            for (let i = 0; i < 20; i++) {
                mock.timers.tick(50);
            }

            // the first reconnect follows at once, then the interval grows by connectInterval up to 3 * 100 ms
            assert.deepEqual(attempts, [0, 0, 100, 300, 600, 900]);
        });

        it('keeps the queued emits until the first ready message, also over a reconnect', async () => {
            server.sendReady = false;
            const { client } = connectClient({ connectTimeout: 100 });
            client.emit('queued', 1);
            const first = await server.connection(1);

            await until(() => first.isClosed, 'the close after the connect timeout');
            const second = await server.connection(2);
            second.ready();

            await second.message(message => message[2] === 'queued', 'the queued emit');
            assert.deepEqual(first.messages, []);
            assert.deepEqual(second.messages, [[MESSAGE, 1, 'queued', [1]]]);
        });

        it('reports an error of the socket while connected and reconnects', async () => {
            const { handlers } = await connectedClient({ WebSocket: RecordingWebSocket });

            RecordingWebSocket.sockets[0].emit('error', new Error('broken'));

            assert.deepEqual(errors(handlers), ['UNKNOWN']);
            assert.equal(handlers.disconnect.mock.callCount(), 1);
            await until(() => handlers.reconnect.mock.callCount() === 1, 'the reconnect');
        });

        it('does not report an error of the socket before the ready message, but tries again', async () => {
            server.sendReady = false;
            const { handlers } = connectClient({ WebSocket: RecordingWebSocket });
            await server.connection(1);
            server.sendReady = true;

            RecordingWebSocket.sockets[0].emit('error', new Error('broken'));

            await until(() => handlers.connect.mock.callCount() === 1, 'the next connection');
            assert.deepEqual(errors(handlers), []);
            assert.equal(server.connections.length, 2);
        });

        it('logs a close with code 3001 as warning and other codes as error', async () => {
            const { connection, handlers } = await connectedClient();

            connection.ws.close(3001);
            const second = await server.connection(2);
            await until(() => handlers.reconnect.mock.callCount() === 1, 'the first reconnect');
            second.ws.close(1011);
            await until(() => handlers.reconnect.mock.callCount() === 2, 'the second reconnect');

            assert.equal(logged(consoleWarn, 'ws closed'), 1);
            assert.equal(logged(consoleError, 'ws connection error: Server error'), 1);
        });

        it('closes the connection and reconnects when a message cannot be sent', async () => {
            const { client, handlers } = await connectedClient({ WebSocket: RecordingWebSocket });
            RecordingWebSocket.sockets[0].send = () => {
                throw new Error('send failed');
            };

            client.emit('lost', 1);

            assert.equal(logged(consoleError, 'Cannot send: Error: send failed'), 1);
            assert.equal(client.connected, false);
            assert.equal(handlers.disconnect.mock.callCount(), 1);
            await until(() => handlers.reconnect.mock.callCount() === 1, 'the reconnect');
            assert.equal(server.connections.length, 2);
        });

        it('reconnects after disconnect(), the alias of close()', async () => {
            const { client, connection, handlers } = await connectedClient();

            client.disconnect();

            assert.equal(client.connected, false);
            assert.equal(client.closing, false);
            await until(() => connection.isClosed, 'the close');
            await until(() => handlers.reconnect.mock.callCount() === 1, 'the reconnect');
        });

        it('reports the error of a failing WebSocket constructor to the error handlers', async () => {
            // The error of the first attempt is reported before the handlers exist, the next attempt follows at once
            const { handlers } = connectClient({ WebSocket: RecordingWebSocket }, 'ftp://127.0.0.1/');

            await until(() => errors(handlers).length > 0, 'the error of the WebSocket constructor');

            assert.match(errors(handlers)[0], /protocol/);
        });
    });

    describe('close and destroy', () => {
        it('does not reconnect after close(true)', async () => {
            const { client, connection, handlers } = await connectedClient();

            client.close(true);

            assert.equal(client.connected, false);
            assert.equal(client.closing, true);
            assert.equal(handlers.disconnect.mock.callCount(), 1);
            await until(() => connection.isClosed, 'the close');
            await delay(100);
            assert.equal(server.connections.length, 1);
            assert.equal(handlers.error.mock.callCount(), 0);
        });

        it('reconnects again after a connect that the user asks for', async () => {
            const { client, connection } = await connectedClient();

            client.close(true);
            await until(() => connection.isClosed, 'the close');
            assert.equal(client.closing, true);

            client.connect();
            const second = await server.connection(2);
            await until(() => client.connected, 'the second ready message');
            assert.equal(client.closing, false);

            // a connection that is lost now is established again
            second.ws.close();
            await server.connection(3);
        });

        it('does not reconnect after destroy()', async () => {
            const { client, connection, handlers } = await connectedClient();

            client.destroy();

            assert.equal(client.connected, false);
            assert.equal(client.closing, true);
            assert.equal(handlers.disconnect.mock.callCount(), 1);
            await until(() => connection.isClosed, 'the close');
            await delay(100);
            assert.equal(server.connections.length, 1);
            assert.equal(handlers.error.mock.callCount(), 0);
        });

        it('does not reconnect when the close event of the socket arrives after destroy()', async () => {
            const { client, connection } = await connectedClient({ WebSocket: RecordingWebSocket });

            client.destroy();
            // the socket reports its close after destroy() dropped it
            RecordingWebSocket.sockets[0].emit('close', 1006, Buffer.alloc(0));
            await until(() => connection.isClosed, 'the close');
            await delay(100);

            assert.equal(server.connections.length, 1);
            assert.equal(RecordingWebSocket.urls.length, 1);
            assert.equal(client.closing, true);
        });

        it('calls the disconnect handlers only once when destroy() and close(true) are called again', async () => {
            const { client, handlers } = await connectedClient();

            client.destroy();
            client.destroy();
            client.close(true);

            assert.equal(handlers.disconnect.mock.callCount(), 1);
            assert.equal(client.closing, true);
        });

        it('does not call the disconnect handlers when destroy() is called before the ready message', async () => {
            server.sendReady = false;
            const { client, handlers } = connectClient({ connectTimeout: 50 });
            const connection = await server.connection(1);

            client.destroy();
            await until(() => connection.isClosed, 'the close');
            // longer than connectTimeout: its timer must be cleared
            await delay(150);

            assert.equal(handlers.disconnect.mock.callCount(), 0);
            assert.equal(server.connections.length, 1);
            assert.equal(logged(consoleWarn, 'No READY flag'), 0);
        });

        it('cancels a scheduled reconnect on destroy()', () => {
            mock.timers.enable({ apis: ['setTimeout'] });
            let attempts = 0;
            function ThrowingWebSocket() {
                attempts++;
                throw new Error('no connection');
            }
            const { client } = connectClient({ WebSocket: ThrowingWebSocket });

            // the failed attempt scheduled the next one
            client.destroy();
            mock.timers.tick(10_000);

            assert.equal(attempts, 1);
        });

        it('does not reconnect when the close event of the socket arrives after close(true)', async () => {
            const { client, connection } = await connectedClient({ WebSocket: RecordingWebSocket });

            client.close(true);
            RecordingWebSocket.sockets[0].emit('close', 1006, Buffer.alloc(0));
            await until(() => connection.isClosed, 'the close');
            await delay(100);

            assert.equal(server.connections.length, 1);
            assert.equal(RecordingWebSocket.urls.length, 1);
            assert.equal(client.connected, false);
        });
    });

    describe('authenticate', () => {
        it('closes the connection and reconnects when authenticate is not answered within authTimeout', async () => {
            const { client, connection, handlers } = await connectedClient({ authTimeout: 50 });
            const callback = mock.fn();

            client.emit('authenticate', callback);

            assert.deepEqual(await connection.message(message => message[2] === 'authenticate', 'the request'), [
                CALLBACK,
                1,
                'authenticate',
                [],
            ]);
            await until(() => connection.isClosed, 'the close after the authenticate timeout');
            assert.ok(handlers.disconnect.mock.callCount() >= 1);
            await until(() => handlers.reconnect.mock.callCount() >= 1, 'the reconnect');
            assert.deepEqual(
                callback.mock.calls.map(call => call.arguments),
                [['disconnected']],
            );
        });

        it('reports the authenticate timeout to the error handlers', async () => {
            const { client, connection, handlers } = await connectedClient({ authTimeout: 50 });

            client.emit('authenticate', () => {});

            await until(() => connection.isClosed, 'the close after the authenticate timeout');
            assert.ok(errors(handlers).includes('Authenticate timeout'), JSON.stringify(errors(handlers)));
        });

        it('keeps the connection when authenticate is sent twice and answered', async () => {
            const { client, connection, handlers } = await connectedClient({ authTimeout: 500 });
            const callback = mock.fn();

            client.emit('authenticate', callback);
            client.emit('authenticate', callback);
            await until(
                () => connection.messages.filter(message => message[2] === 'authenticate').length === 2,
                'both requests',
            );
            connection.send([CALLBACK, 1, 'authenticate', [true, false]]);
            connection.send([CALLBACK, 2, 'authenticate', [true, false]]);
            await until(() => callback.mock.callCount() === 2, 'both answers');
            // the timer of the first authenticate would close the connection now
            await delay(700);

            assert.equal(handlers.disconnect.mock.callCount(), 0);
            assert.equal(connection.isOpen, true);
        });

        it('keeps the connection when authenticate is answered in time', async () => {
            const { client, connection, handlers } = await connectedClient({ authTimeout: 500 });
            const callback = mock.fn();

            client.emit('authenticate', 'user', 'secret', callback);
            await connection.message(message => message[2] === 'authenticate', 'the request');
            connection.send([CALLBACK, 1, 'authenticate', [true, false]]);
            await until(() => callback.mock.callCount() === 1, 'the answer');
            await delay(700);

            assert.deepEqual(connection.messages, [[CALLBACK, 1, 'authenticate', ['user', 'secret']]]);
            assert.deepEqual(callback.mock.calls[0].arguments, [true, false]);
            assert.equal(handlers.disconnect.mock.callCount(), 0);
            assert.equal(connection.isOpen, true);
        });
    });

    describe('callbacks of a closed connection', () => {
        it('calls the waiting callbacks with "disconnected" when the connection is lost', async () => {
            const { client, connection, handlers } = await connectedClient();
            const first = mock.fn();
            const second = mock.fn();
            client.emit('getState', 'id', first);
            client.emit('getStates', '*', second);
            await until(() => connection.messages.length === 2, 'the requests');

            connection.ws.close();
            await until(() => second.mock.callCount() === 1, 'the callbacks');

            for (const callback of [first, second]) {
                assert.deepEqual(
                    callback.mock.calls.map(call => call.arguments),
                    [['disconnected']],
                );
            }
            // the callbacks are called after the disconnect handlers
            assert.equal(handlers.disconnect.mock.callCount(), 1);
        });

        it('does not call the callback again when the new connection answers the same id', async () => {
            const { client, connection, handlers } = await connectedClient();
            const lost = mock.fn();
            client.emit('getState', 'id', lost);
            await connection.message(message => message[2] === 'getState', 'the request');

            connection.ws.close();
            const second = await server.connection(2);
            await until(() => handlers.reconnect.mock.callCount() === 1, 'the reconnect');
            const current = mock.fn();
            // the ids start at 1 again on the new connection
            client.emit('getState', 'id', current);
            await second.message(message => message[2] === 'getState', 'the second request');
            second.send([CALLBACK, 1, 'getState', [null, { val: 1 }]]);
            await until(() => current.mock.callCount() === 1, 'the answer');

            assert.deepEqual(
                lost.mock.calls.map(call => call.arguments),
                [['disconnected']],
            );
            assert.deepEqual(current.mock.calls[0].arguments, [null, { val: 1 }]);
        });

        it('calls the waiting callbacks with "disconnected" on close(true) and destroy()', async () => {
            const { client: closed, connection: first } = await connectedClient();
            const closedCallback = mock.fn();
            closed.emit('getState', 'id', closedCallback);
            await first.message(message => message[2] === 'getState', 'the first request');

            const destroyed = globalThis.io.connect(server.url, { WebSocket });
            clients.push(destroyed);
            const second = await server.connection(2);
            await until(() => destroyed.connected, 'the second ready message');
            const destroyedCallback = mock.fn();
            destroyed.emit('getState', 'id', destroyedCallback);
            await second.message(message => message[2] === 'getState', 'the second request');

            closed.close(true);
            destroyed.destroy();

            await until(
                () => closedCallback.mock.callCount() === 1 && destroyedCallback.mock.callCount() === 1,
                'the callbacks',
            );
            assert.deepEqual(closedCallback.mock.calls[0].arguments, ['disconnected']);
            assert.deepEqual(destroyedCallback.mock.calls[0].arguments, ['disconnected']);
        });

        it('calls the callbacks asynchronously, after close() returned', async () => {
            const { client, connection } = await connectedClient();
            const callback = mock.fn();
            client.emit('getState', 'id', callback);
            await connection.message(message => message[2] === 'getState', 'the request');

            client.close(true);

            assert.equal(callback.mock.callCount(), 0);
            await until(() => callback.mock.callCount() === 1, 'the callback');
        });

        it('does not call an answered callback again when the connection is closed', async () => {
            const { client, connection } = await connectedClient();
            const callback = mock.fn();
            client.emit('getState', 'id', callback);
            await connection.message(message => message[2] === 'getState', 'the request');
            connection.send([CALLBACK, 1, 'getState', [null, { val: true }]]);
            await until(() => callback.mock.callCount() === 1, 'the answer');

            client.close(true);
            await delay(20);

            assert.deepEqual(
                callback.mock.calls.map(call => call.arguments),
                [[null, { val: true }]],
            );
        });

        it('lets a callback emit again when it is called with "disconnected"', async () => {
            const { client, connection, handlers } = await connectedClient();
            client.emit('getState', 'id', error => {
                if (error === 'disconnected') {
                    client.emit('retry', 1);
                }
            });
            await connection.message(message => message[2] === 'getState', 'the request');
            server.sendReady = false;

            connection.ws.close();
            const second = await server.connection(2);
            second.ready();
            await until(() => handlers.reconnect.mock.callCount() === 1, 'the reconnect');

            // the emit of the callback came before the ready message and was dropped as the client warns
            assert.equal(logged(consoleWarn, 'Not connected'), 1);
            assert.equal(client.connected, true);
        });
    });

    describe('callbacks without answer', () => {
        // The garbage collection of the callbacks runs every pingInterval (5 seconds by default)
        beforeEach(() => mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() }));

        it('calls a callback with "timeout" 30 seconds after the request and ignores the late answer', async () => {
            const { client, connection } = await connectedClient();
            const callback = mock.fn();
            client.emit('getStates', '*', callback);
            await connection.message(message => message[2] === 'getStates', 'the request');

            // longer than the 30 seconds of the callback, but shorter than pongTimeout (60 seconds)
            mock.timers.tick(35_000);

            await until(() => callback.mock.callCount() > 0, 'the timeout of the callback');
            connection.send([CALLBACK, 1, 'getStates', [null, {}]]);
            await processed(client, connection);

            assert.deepEqual(
                callback.mock.calls.map(call => call.arguments),
                [['timeout']],
            );
        });

        it('does not call a callback with "timeout" when the answer arrives within 30 seconds', async () => {
            const { client, connection } = await connectedClient();
            const callback = mock.fn();
            client.emit('getStates', '*', callback);
            await connection.message(message => message[2] === 'getStates', 'the request');

            mock.timers.tick(25_000);
            connection.send([CALLBACK, 1, 'getStates', [null, {}]]);
            await until(() => callback.mock.callCount() === 1, 'the answer');
            mock.timers.tick(20_000);
            await delay(20);

            assert.deepEqual(
                callback.mock.calls.map(call => call.arguments),
                [[null, {}]],
            );
            assert.equal(connection.isOpen, true);
        });

        it('waits as long as callbackTimeout says instead of the default 30 seconds', async () => {
            // pongTimeout too, otherwise ticking past 60 seconds closes the connection and the
            // callback is answered with 'disconnected' before its own budget is up
            const { client, connection } = await connectedClient({
                callbackTimeout: 120_000,
                pongTimeout: 600_000,
            });
            const callback = mock.fn();
            client.emit('sendTo', 'javascript.0', callback);
            await connection.message(message => message[2] === 'sendTo', 'the request');

            // way past the default, but well inside the configured budget
            mock.timers.tick(90_000);
            await processed(client, connection);
            assert.equal(callback.mock.callCount(), 0, 'the callback must still be waiting');

            connection.send([CALLBACK, 1, 'sendTo', [{ result: 'late but welcome' }]]);
            await until(() => callback.mock.callCount() === 1, 'the late answer');
            assert.deepEqual(callback.mock.calls[0].arguments, [{ result: 'late but welcome' }]);
        });

        it('still gives up once the configured budget is used up', async () => {
            const { client, connection } = await connectedClient({
                callbackTimeout: 120_000,
                pongTimeout: 600_000,
            });
            const callback = mock.fn();
            client.emit('sendTo', 'javascript.0', callback);
            await connection.message(message => message[2] === 'sendTo', 'the request');

            mock.timers.tick(125_000);
            await until(() => callback.mock.callCount() > 0, 'the timeout of the callback');
            assert.deepEqual(callback.mock.calls[0].arguments, ['timeout']);
        });

        it('can be set shorter than the default', async () => {
            const { client, connection } = await connectedClient({ callbackTimeout: 5_000 });
            const callback = mock.fn();
            client.emit('getStates', '*', callback);
            await connection.message(message => message[2] === 'getStates', 'the request');

            mock.timers.tick(7_000);
            await until(() => callback.mock.callCount() > 0, 'the timeout of the callback');
            assert.deepEqual(callback.mock.calls[0].arguments, ['timeout']);
        });

        it('keeps waiting for a request the server reports as running, and only for that one', async () => {
            const { client, connection } = await connectedClient();
            const running = mock.fn();
            const other = mock.fn();
            client.emit('sendToHost', 'host', 'readDirAsZip', running);
            client.emit('getStates', '*', other);
            await connection.message(message => message[2] === 'getStates', 'the requests');

            // the server is still working on the first request
            mock.timers.tick(25_000);
            connection.send([PONG, 0, 'running', [1]]);
            await processed(client, connection);

            // past the 30 seconds of both: only the one that was not reported ends
            mock.timers.tick(25_000);
            await until(() => other.mock.callCount() > 0, 'the timeout of the other callback');
            assert.deepEqual(other.mock.calls[0].arguments, ['timeout']);
            assert.equal(running.mock.callCount(), 0, 'the reported request must still be waiting');

            connection.send([CALLBACK, 1, 'sendToHost', [{ data: 'zip' }]]);
            await until(() => running.mock.callCount() === 1, 'the late answer');
            assert.deepEqual(running.mock.calls[0].arguments, [{ data: 'zip' }]);
            assert.equal(connection.isOpen, true);
        });

        it('gives the answer of a reported request until pongTimeout after the last report to arrive', async () => {
            const { client, connection } = await connectedClient();
            const callback = mock.fn();
            client.emit('sendToHost', 'host', 'readDirAsZip', callback);
            await connection.message(message => message[2] === 'sendToHost', 'the request');

            mock.timers.tick(10_000);
            connection.send([PONG, 0, 'running', [1]]);
            await processed(client, connection);

            // a large answer is on its way: nothing arrives, but 50 seconds are inside pongTimeout (60 seconds)
            mock.timers.tick(50_000);
            await delay(20);
            assert.equal(callback.mock.callCount(), 0, 'the callback must still be waiting');

            connection.send([CALLBACK, 1, 'sendToHost', [{ data: 'zip' }]]);
            await until(() => callback.mock.callCount() === 1, 'the answer');
            assert.deepEqual(callback.mock.calls[0].arguments, [{ data: 'zip' }]);
        });

        it('ends a reported request with "timeout" after runningCallbackTimeout at the latest', async () => {
            const { client, connection } = await connectedClient({
                runningCallbackTimeout: 120_000,
                pongTimeout: 600_000,
            });
            const callback = mock.fn();
            client.emit('sendTo', 'javascript.0', callback);
            await connection.message(message => message[2] === 'sendTo', 'the request');

            // the server keeps reporting it, as it does for a handler that never answers
            for (let time = 20_000; time <= 100_000; time += 20_000) {
                mock.timers.tick(20_000);
                connection.send([PONG, 0, 'running', [1]]);
                await processed(client, connection);
                assert.equal(callback.mock.callCount(), 0, `the callback must still be waiting after ${time} ms`);
            }

            mock.timers.tick(25_000);
            await until(() => callback.mock.callCount() > 0, 'the timeout of the callback');
            assert.deepEqual(callback.mock.calls[0].arguments, ['timeout']);
        });

        it('takes a pong without a list as a pong of an older server', async () => {
            const { client, connection } = await connectedClient();
            const callback = mock.fn();
            client.emit('getStates', '*', callback);
            await connection.message(message => message[2] === 'getStates', 'the request');

            mock.timers.tick(25_000);
            connection.send([PONG]);
            connection.send([PONG, 0, 'running', []]);
            connection.send([PONG, 0, 'running', 'no list']);
            await processed(client, connection);

            mock.timers.tick(10_000);
            await until(() => callback.mock.callCount() > 0, 'the timeout of the callback');
            assert.deepEqual(callback.mock.calls[0].arguments, ['timeout']);
        });
    });

    describe('in Node.js', () => {
        it('provides a location stub', () => {
            assert.equal(globalThis.location.href, 'http://localhost:8081/');
            assert.equal(globalThis.location.protocol, 'http:');
            assert.equal(globalThis.location.host, 'localhost:8081');
            assert.equal(globalThis.location.hostname, 'localhost');
            assert.equal(globalThis.location.pathname, '/');
            // read by the Connection of @iobroker/socket-client: the default of the port and the redirect to the login
            assert.equal(globalThis.location.port, '8081');
            assert.equal(globalThis.location.search, '');
            assert.equal(globalThis.location.hash, '');
            assert.equal(typeof globalThis.location.reload, 'function');
        });

        it('connects to location.href when no URL is given', async () => {
            const location = globalThis.location;
            globalThis.location = { ...location, href: server.url };
            try {
                clients.push(globalThis.io.connect(undefined, { WebSocket }));
            } finally {
                globalThis.location = location;
            }

            const connection = await server.connection(1);
            assert.match(connection.path, /^\/\?sid=\d+$/);
        });

        it('connects to the path of the location for the URL "/"', async () => {
            const location = globalThis.location;
            const host = new URL(server.url).host;
            globalThis.location = {
                ...location,
                href: `http://${host}/vis/index.html`,
                host,
                hostname: '127.0.0.1',
                pathname: '/vis/index.html',
            };
            try {
                connectClient({}, '/');
            } finally {
                globalThis.location = location;
            }

            const connection = await server.connection(1);
            assert.match(connection.path, /^\/vis\/?\?sid=\d+$/);
        });

        it('provides io.connect(), which creates a connected client', async () => {
            const client = globalThis.io.connect(server.url, { WebSocket });
            clients.push(client);

            assert.equal(client.constructor.name, 'SocketClient');
            await until(() => client.connected, 'the ready message');
            assert.equal(server.connections.length, 1);
        });
    });
});

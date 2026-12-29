import { ApiError, json } from './http.ts';
import {
  CLOCK_SKEW_SECONDS,
  COUNTDOWN_LIMIT_SECONDS,
  laptopMessageSchema,
  PAIRING_LIFETIME_SECONDS,
} from './remote-contracts.ts';
import type {
  LaptopMessage,
  PhoneKey,
  RequestState,
  ShutdownRequest,
} from './remote-contracts.ts';

const DAY = 86_400;
const MAX_PHONES = 5;
const MAX_MESSAGE_LENGTH = 1024;
// Laptop reports are trusted over the clock, so allow one already on its way.
const REPORT_GRACE_SECONDS = 5;
const allowedNext: Record<string, readonly string[]> = {
  waiting: ['countdown', 'expired', 'rejected'],
  countdown: ['cancelled', 'shutting_down'],
  shutting_down: ['blocked'],
};
// Added after the first release. A request from before then may already have
// reached the laptop, so it counts as delivered.
const addedColumns = {
  delivered: 'INTEGER NOT NULL DEFAULT 1',
  cancel_asked: 'INTEGER NOT NULL DEFAULT 0',
  ends_at_ms: 'INTEGER',
};
// How long an unfinished step may keep another request from starting.
const activeSeconds: Record<string, number> = {
  countdown: COUNTDOWN_LIMIT_SECONDS,
  shutting_down: 60,
};

export interface LaptopIdentity {
  deviceId: string;
  generation: number;
}
export interface LaptopConnection extends LaptopIdentity {
  expiresAt: number;
}
export type RemoteCommand =
  | { type: 'openPairing'; pairingId: string }
  | { type: 'submitPhone'; pairingId: string; phone: PhoneKey }
  | { type: 'readPairing'; pairingId: string }
  | { type: 'resolvePairing'; pairingId: string; accepted: boolean }
  | { type: 'removePhone'; phoneId: string }
  | { type: 'readPhone'; phoneId: string }
  | { type: 'createRequest'; request: ShutdownRequest }
  | { type: 'readRequest'; requestId: string }
  | { type: 'cancelRequest'; requestId: string };

type PairingRow = {
  id: string;
  state: string;
  phone: string | null;
  expires_at: number;
};
type RequestRow = {
  id: string;
  phone_id: string;
  payload: string;
  state: RequestState;
  reason: string | null;
  test_mode: number | null;
  expires_at: number;
  active_until: number;
  updated_at: number;
  delivered: number;
  cancel_asked: number;
  ends_at_ms: number | null;
};

// One instance per workspace, reachable only through the authorized routes in
// remote-routes.ts. It relays signed requests but can never create a valid one.
export class RemoteControl {
  private readonly state: DurableObjectState;

  constructor(state: DurableObjectState) {
    this.state = state;
    state.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS laptop (
        singleton INTEGER PRIMARY KEY CHECK(singleton=1),
        device_id TEXT NOT NULL, generation INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS pairings (
        id TEXT PRIMARY KEY, state TEXT NOT NULL, phone TEXT,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS phones (
        id TEXT PRIMARY KEY, name TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS requests (
        id TEXT PRIMARY KEY, phone_id TEXT NOT NULL, payload TEXT NOT NULL,
        state TEXT NOT NULL, reason TEXT, test_mode INTEGER,
        expires_at INTEGER NOT NULL, active_until INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
    const columns = this.sql<{ name: string }>('PRAGMA table_info(requests)');
    for (const [name, type] of Object.entries(addedColumns))
      if (!columns.some((column) => column.name === name))
        this.sql(`ALTER TABLE requests ADD COLUMN ${name} ${type}`);
  }

  now() {
    return Math.floor(Date.now() / 1000);
  }

  async fetch(request: Request): Promise<Response> {
    try {
      const connection = request.headers.get('X-Remote-Connection');
      if (connection)
        return await this.connect(JSON.parse(connection) as LaptopConnection);
      const { laptop, command } = await request.json<{
        laptop: LaptopIdentity;
        command: RemoteCommand;
      }>();
      this.useLaptop(laptop);
      const result = this.run(command, laptop);
      await this.scheduleAlarm();
      return json({ protocolVersion: 1, ...result });
    } catch (error) {
      if (error instanceof ApiError)
        return json({ error: error.code }, error.status);
      throw error;
    }
  }

  async webSocketMessage(socket: WebSocket, message: string | ArrayBuffer) {
    if (!this.isLive(socket)) return socket.close(4001, 'Sign-in expired');
    try {
      const report = this.parse(message);
      this.applyReport(report);
      this.send(socket, {
        type: 'ack',
        requestId: report.requestId,
        state: report.state,
      });
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      this.send(socket, { type: 'error', code: error.code });
    }
  }

  async alarm() {
    const now = this.now();
    for (const socket of this.openSockets())
      if (!this.isLive(socket)) socket.close(4001, 'Sign-in expired');
    this.sql('DELETE FROM requests WHERE updated_at<=?', now - DAY);
    this.sql('DELETE FROM pairings WHERE expires_at<=?', now - DAY);
    await this.scheduleAlarm();
  }

  private sql<T extends Record<string, SqlStorageValue>>(
    query: string,
    ...values: SqlStorageValue[]
  ) {
    return this.state.storage.sql.exec<T>(query, ...values).toArray();
  }

  private run(command: RemoteCommand, laptop: LaptopIdentity) {
    switch (command.type) {
      case 'openPairing':
        return this.openPairing(command.pairingId);
      case 'submitPhone':
        return this.submitPhone(command.pairingId, command.phone);
      case 'readPairing':
        return this.pairingView(this.pairing(command.pairingId));
      case 'resolvePairing':
        return this.resolvePairing(command.pairingId, command.accepted);
      case 'removePhone':
        return this.removePhone(command.phoneId);
      case 'readPhone':
        return this.readPhone(command.phoneId);
      case 'createRequest':
        return this.createRequest(command.request, laptop);
      case 'readRequest':
        return this.requestView(this.request(command.requestId));
      case 'cancelRequest':
        return this.cancelRequest(this.request(command.requestId));
    }
  }

  // Every call carries the registration the Worker just verified, so the first
  // call after a replacement retires everything that belonged to the old one.
  private useLaptop({ deviceId, generation }: LaptopIdentity) {
    const current = this.currentLaptop();
    if (current && generation < current.generation)
      throw new ApiError(403, 'DEVICE_REVOKED');
    if (current?.generation === generation) return;
    this.sql(
      'INSERT INTO laptop (singleton,device_id,generation) VALUES (1,?,?) ON CONFLICT(singleton) DO UPDATE SET device_id=excluded.device_id,generation=excluded.generation',
      deviceId,
      generation,
    );
    this.closeSockets();
    if (current && current.device_id !== deviceId)
      for (const table of ['pairings', 'phones', 'requests'])
        this.sql(`DELETE FROM ${table}`);
  }

  private currentLaptop() {
    return this.sql<{ device_id: string; generation: number }>(
      'SELECT device_id,generation FROM laptop',
    )[0];
  }

  private async connect(connection: LaptopConnection) {
    this.useLaptop(connection);
    this.closeSockets();
    const { 0: client, 1: server } = new WebSocketPair();
    // Accepting through the state, not the socket, is what allows hibernation.
    this.state.acceptWebSocket(server);
    server.serializeAttachment(connection);
    const now = this.now();
    for (const row of this.sql<PairingRow>(
      "SELECT * FROM pairings WHERE state='submitted' AND expires_at>?",
      now,
    ))
      this.send(server, this.pairingMessage(row));
    for (const row of this.sql<RequestRow>(
      "SELECT * FROM requests WHERE state='waiting' AND expires_at>?",
      now,
    )) {
      this.send(server, this.requestMessage(row.payload));
      this.markDelivered(row.id);
    }
    // The laptop may have been away when the phone cancelled.
    for (const row of this.sql<RequestRow>(
      "SELECT * FROM requests WHERE state='countdown' AND cancel_asked=1 AND active_until>?",
      now,
    ))
      this.send(server, this.cancelMessage(row));
    await this.scheduleAlarm();
    return new Response(null, { status: 101, webSocket: client });
  }

  private openSockets() {
    return this.state
      .getWebSockets()
      .filter((socket) => socket.readyState === WebSocket.OPEN);
  }

  private closeSockets() {
    for (const socket of this.openSockets()) socket.close(4000, 'Replaced');
  }

  private isLive(socket: WebSocket) {
    const connection =
      socket.deserializeAttachment() as LaptopConnection | null;
    return (
      connection !== null &&
      connection.generation === this.currentLaptop()?.generation &&
      connection.expiresAt > this.now()
    );
  }

  private liveSockets() {
    return this.openSockets().filter((socket) => this.isLive(socket));
  }

  private send(socket: WebSocket, message: object) {
    try {
      socket.send(JSON.stringify(message));
    } catch {
      // The laptop is gone. It receives anything still waiting on reconnect.
    }
  }

  // Returns whether a laptop may have received it.
  private deliver(message: object) {
    const sockets = this.liveSockets();
    for (const socket of sockets) this.send(socket, message);
    return sockets.length > 0;
  }

  private pairing(id: string) {
    const row = this.sql<PairingRow>(
      'SELECT * FROM pairings WHERE id=?',
      id,
    )[0];
    if (!row) throw new ApiError(404, 'PAIRING_NOT_FOUND');
    return row;
  }

  private isPairingOpen(row: PairingRow) {
    return row.state === 'open' || row.state === 'submitted';
  }

  private pairingView(row: PairingRow) {
    return {
      pairingId: row.id,
      state:
        this.isPairingOpen(row) && row.expires_at <= this.now()
          ? 'expired'
          : row.state,
      expiresAt: row.expires_at,
    };
  }

  private pairingMessage(row: PairingRow) {
    return {
      type: 'pairing',
      pairingId: row.id,
      phone: JSON.parse(row.phone!) as PhoneKey,
    };
  }

  private openPairing(id: string) {
    const [existing] = this.sql<PairingRow>(
      'SELECT * FROM pairings WHERE id=?',
      id,
    );
    if (existing) {
      if (existing.state === 'open') return this.pairingView(existing);
      throw new ApiError(409, 'PAIRING_CONFLICT');
    }
    this.sql("DELETE FROM pairings WHERE state IN('open','submitted')");
    this.sql(
      "INSERT INTO pairings (id,state,expires_at) VALUES (?,'open',?)",
      id,
      this.now() + PAIRING_LIFETIME_SECONDS,
    );
    return this.pairingView(this.pairing(id));
  }

  private submitPhone(id: string, phone: PhoneKey) {
    const row = this.pairing(id);
    const submitted = JSON.stringify(phone);
    if (row.phone === submitted) return this.pairingView(row);
    if (row.state !== 'open') throw new ApiError(409, 'PAIRING_USED');
    if (row.expires_at <= this.now())
      throw new ApiError(410, 'PAIRING_EXPIRED');
    this.sql(
      "UPDATE pairings SET state='submitted',phone=? WHERE id=?",
      submitted,
      id,
    );
    const updated = this.pairing(id);
    this.deliver(this.pairingMessage(updated));
    return this.pairingView(updated);
  }

  private resolvePairing(id: string, accepted: boolean) {
    const row = this.pairing(id);
    const state = accepted ? 'accepted' : 'rejected';
    if (row.state === state) return this.pairingView(row);
    if (row.state !== 'submitted') throw new ApiError(409, 'PAIRING_CONFLICT');
    if (row.expires_at <= this.now())
      throw new ApiError(410, 'PAIRING_EXPIRED');
    if (accepted) {
      const phone = JSON.parse(row.phone!) as PhoneKey;
      const [{ count }] = this.sql<{ count: number }>(
        'SELECT COUNT(*) AS count FROM phones WHERE id<>?',
        phone.phoneId,
      );
      if (count >= MAX_PHONES) throw new ApiError(409, 'PHONE_LIMIT');
      this.sql(
        'INSERT INTO phones (id,name) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name',
        phone.phoneId,
        phone.phoneName,
      );
    }
    this.sql('UPDATE pairings SET state=? WHERE id=?', state, id);
    return this.pairingView(this.pairing(id));
  }

  private removePhone(id: string) {
    this.sql('DELETE FROM phones WHERE id=?', id);
    this.sql(
      "UPDATE requests SET state='rejected',reason='unknown_phone',active_until=0,updated_at=? WHERE phone_id=? AND state='waiting'",
      this.now(),
      id,
    );
    return { phoneId: id };
  }

  private readPhone(id: string) {
    if (!this.sql('SELECT id FROM phones WHERE id=?', id).length)
      throw new ApiError(403, 'PHONE_NOT_PAIRED');
    return { phoneId: id, laptopConnected: this.liveSockets().length > 0 };
  }

  private request(id: string) {
    const row = this.sql<RequestRow>(
      'SELECT * FROM requests WHERE id=?',
      id,
    )[0];
    if (!row) throw new ApiError(404, 'REQUEST_NOT_FOUND');
    return row;
  }

  // An inactive countdown or shutdown means the laptop stopped reporting.
  private requestView(row: RequestRow) {
    const active = row.active_until > this.now();
    const laptopConnected = this.liveSockets().length > 0;
    const endsAt = row.state === 'countdown' && active ? row.ends_at_ms : null;
    return {
      requestId: row.id,
      state: row.state === 'waiting' && !active ? 'expired' : row.state,
      active,
      reason: row.reason,
      testMode: row.test_mode === null ? null : row.test_mode === 1,
      expiresAt: row.expires_at,
      laptopConnected,
      canCancel:
        this.isUndelivered(row) || (endsAt !== null && laptopConnected),
      millisecondsLeft:
        endsAt === null ? null : Math.max(0, endsAt - Date.now()),
    };
  }

  private markDelivered(id: string) {
    this.sql('UPDATE requests SET delivered=1 WHERE id=?', id);
  }

  private isUndelivered(row: RequestRow) {
    return (
      row.state === 'waiting' && row.active_until > this.now() && !row.delivered
    );
  }

  private cancelMessage(row: RequestRow) {
    return { type: 'cancel', requestId: row.id };
  }

  // Only the laptop knows whether it stopped, so its report decides the state,
  // unless it never got the request.
  private cancelRequest(row: RequestRow) {
    if (this.isUndelivered(row))
      this.sql(
        "UPDATE requests SET state='cancelled',active_until=0,updated_at=? WHERE id=?",
        this.now(),
        row.id,
      );
    else if (row.state === 'waiting' || row.state === 'countdown') {
      this.sql('UPDATE requests SET cancel_asked=1 WHERE id=?', row.id);
      if (row.ends_at_ms !== null) this.deliver(this.cancelMessage(row));
    }
    return this.requestView(this.request(row.id));
  }

  private requestMessage(payload: string) {
    return { type: 'request', request: JSON.parse(payload) as ShutdownRequest };
  }

  private createRequest(request: ShutdownRequest, laptop: LaptopIdentity) {
    const now = this.now();
    if (request.deviceId !== laptop.deviceId)
      throw new ApiError(409, 'LAPTOP_REPLACED');
    if (!this.sql('SELECT id FROM phones WHERE id=?', request.phoneId).length)
      throw new ApiError(403, 'PHONE_NOT_PAIRED');
    const payload = JSON.stringify(request);
    const [existing] = this.sql<RequestRow>(
      'SELECT * FROM requests WHERE id=?',
      request.requestId,
    );
    if (existing) {
      if (existing.payload === payload) return this.requestView(existing);
      throw new ApiError(409, 'REQUEST_CONFLICT');
    }
    if (request.issuedAt > now + CLOCK_SKEW_SECONDS || request.expiresAt <= now)
      throw new ApiError(422, 'CLOCK_SKEW');
    if (
      this.sql('SELECT id FROM requests WHERE active_until>? LIMIT 1', now)
        .length
    )
      throw new ApiError(409, 'REQUEST_ACTIVE');
    this.sql(
      "INSERT INTO requests (id,phone_id,payload,state,expires_at,active_until,updated_at,delivered) VALUES (?,?,?,'waiting',?,?,?,0)",
      request.requestId,
      request.phoneId,
      payload,
      request.expiresAt,
      request.expiresAt + REPORT_GRACE_SECONDS,
      now,
    );
    if (this.deliver(this.requestMessage(payload)))
      this.markDelivered(request.requestId);
    return this.requestView(this.request(request.requestId));
  }

  private parse(message: string | ArrayBuffer): LaptopMessage {
    if (typeof message === 'string' && message.length <= MAX_MESSAGE_LENGTH)
      try {
        return laptopMessageSchema.parse(JSON.parse(message));
      } catch {
        // Reported below without echoing the message.
      }
    throw new ApiError(422, 'INVALID_INPUT');
  }

  private applyReport(report: LaptopMessage) {
    const row = this.request(report.requestId);
    if (row.state === report.state) return;
    if (!allowedNext[row.state]?.includes(report.state))
      throw new ApiError(409, 'STATE_CONFLICT');
    const now = this.now();
    this.sql(
      'UPDATE requests SET state=?,reason=?,test_mode=?,active_until=?,updated_at=?,ends_at_ms=? WHERE id=?',
      report.state,
      report.reason ?? null,
      report.testMode ? 1 : 0,
      report.state in activeSeconds ? now + activeSeconds[report.state] : 0,
      now,
      report.millisecondsLeft === undefined
        ? null
        : Date.now() + report.millisecondsLeft,
      row.id,
    );
    // The phone cancelled before the laptop said that it was counting.
    if (row.cancel_asked && report.millisecondsLeft !== undefined)
      this.deliver(this.cancelMessage(row));
  }

  private async scheduleAlarm() {
    const times = this.openSockets().map(
      (socket) =>
        (socket.deserializeAttachment() as LaptopConnection).expiresAt,
    );
    const [cleanup] = this.sql<{ at: number | null }>(
      'SELECT MIN(at) AS at FROM (SELECT MIN(updated_at) AS at FROM requests UNION ALL SELECT MIN(expires_at) FROM pairings)',
    );
    if (cleanup.at !== null) times.push(cleanup.at + DAY);
    if (!times.length) return;
    const next = Math.min(...times) * 1000;
    const current = await this.state.storage.getAlarm();
    if (current === null || next < current)
      await this.state.storage.setAlarm(next);
  }
}

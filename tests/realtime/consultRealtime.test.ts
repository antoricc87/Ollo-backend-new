const mockPrisma: any = { consultRequest: { findFirst: jest.fn() } };
jest.mock("../../src/utility/prismaClient", () => ({ __esModule: true, default: mockPrisma }));

import http from "http";
import jwt from "jsonwebtoken";
import type { AddressInfo } from "net";
import { io as connect, type Socket } from "socket.io-client";

process.env.JWT_SECRET = "test-secret-for-realtime";
const RT = require("../../src/services/realtime/consultRealtime");

const tokenFor = (id: string) => jwt.sign({ user: { id } }, process.env.JWT_SECRET!);
let server: http.Server;
let url: string;
const clients: Socket[] = [];
const client = (auth: Record<string, unknown>) => {
  const s = connect(url, { path: "/realtime", auth, transports: ["websocket"], reconnection: false, forceNew: true });
  clients.push(s);
  return s;
};
const once = <T>(s: Socket, ev: string) => new Promise<T>((res) => s.once(ev, res));

beforeAll(async () => {
  server = http.createServer();
  RT.initConsultRealtime(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(() => {
  clients.splice(0).forEach((c) => c.close());
  jest.clearAllMocks();
});
afterAll(async () => {
  await new Promise((r) => server.close(r));
});

describe("consult realtime", () => {
  it("refuses a connection without a valid patient token", async () => {
    const s = client({ token: "nope" });
    const err = await once<Error>(s, "connect_error");
    expect(err.message).toBe("unauthorized");
  });

  it("joins only the patient's own consult (scoped lookup)", async () => {
    const s = client({ token: tokenFor("p-1") });
    await once(s, "connect");
    mockPrisma.consultRequest.findFirst.mockResolvedValueOnce(null);
    const denied = await s.emitWithAck("consult:join", { consultId: "c-other" });
    expect(denied).toEqual({ ok: false });
    expect(mockPrisma.consultRequest.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "c-other", patientId: "p-1" } }));
  });

  it("delivers messages, reads and status to the consult's room only", async () => {
    const mine = client({ token: tokenFor("p-1") });
    const other = client({ token: tokenFor("p-2") });
    await Promise.all([once(mine, "connect"), once(other, "connect")]);
    mockPrisma.consultRequest.findFirst.mockResolvedValueOnce({ id: "c-1" });
    expect(await mine.emitWithAck("consult:join", { consultId: "c-1" })).toEqual({ ok: true });

    const leaked = jest.fn();
    other.on("consult:message", leaked);
    const got = once<any>(mine, "consult:message");
    RT.emitConsultMessage("c-1", { id: "m-1", from: "CLINICIAN", content: "Hi", createdAt: "2026-12-07T19:00:00.000Z", readAt: null });
    expect(await got).toMatchObject({ consultId: "c-1", message: { id: "m-1", from: "CLINICIAN" } });

    const read = once<any>(mine, "consult:read");
    RT.emitConsultRead("c-1", "PATIENT");
    expect(await read).toEqual({ consultId: "c-1", from: "PATIENT" });

    const status = once<any>(mine, "consult:status");
    RT.emitConsultStatus("c-1", "DONE");
    expect(await status).toEqual({ consultId: "c-1", status: "DONE" });
    await new Promise((r) => setTimeout(r, 50));
    expect(leaked).not.toHaveBeenCalled();
  });
});

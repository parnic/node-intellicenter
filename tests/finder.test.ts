import { FindUnits, UnitInfo } from "../src/finder.js";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";
import { Socket } from "dgram";

const TypeA = 1;
const TypePtr = 12;
const TypeSrv = 33;

const service = "_http._tcp.local";
const pentair = `Pentair -i12345 -nHome.${service}`;

function name(value: string): Buffer {
  const parts = value
    .split(".")
    .map((p) => Buffer.concat([Buffer.from([p.length]), Buffer.from(p)]));
  return Buffer.concat([...parts, Buffer.from([0])]);
}

function pointer(offset: number): Buffer {
  return Buffer.from([0xc0 | (offset >> 8), offset & 0xff]);
}

function record(owner: Buffer, type: number, data: Buffer): Buffer {
  const fields = Buffer.alloc(10);
  fields.writeUInt16BE(type, 0);
  fields.writeUInt16BE(1, 2);
  fields.writeUInt32BE(120, 4);
  fields.writeUInt16BE(data.length, 8);
  return Buffer.concat([owner, fields, data]);
}

function srv(port: number, target: Buffer): Buffer {
  const fields = Buffer.alloc(6);
  fields.writeUInt16BE(port, 4);
  return Buffer.concat([fields, target]);
}

function response(...records: Buffer[]): Buffer {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(0x8400, 2);
  header.writeUInt16BE(records.length, 6);
  return Buffer.concat([header, ...records]);
}

const unitRecords = [
  record(name(service), TypePtr, name(pentair)),
  record(name(pentair), TypeSrv, srv(6680, name("pentair.local"))),
  record(name("pentair.local"), TypeA, Buffer.from([10, 0, 2, 41])),
];

describe("FindUnits responses", () => {
  let finder: FindUnits;
  let found: string[];
  let receive: (msg: Buffer) => void;

  beforeEach(() => {
    finder = new FindUnits();
    found = [];
    finder.on("serverFound", (unit: UnitInfo) => {
      found.push(`${unit.addressStr}:${unit.port.toString()}`);
    });
    receive = (msg) => finder["mdnsSocket"]?.emit("message", msg);
  });

  afterEach(() => {
    finder.close();
  });

  it("finds a unit", () => {
    receive(response(...unitRecords));
    expect(found).toEqual(["10.0.2.41:6680"]);
  });

  it("reports a unit once when both sockets hear it", () => {
    receive(response(...unitRecords));
    finder["finder"]?.emit("message", response(...unitRecords));
    expect(found).toEqual(["10.0.2.41:6680"]);
  });

  it("ignores other devices' records in the same response", () => {
    receive(
      response(
        record(name(`Printer.${service}`), TypeSrv, srv(80, name("p.local"))),
        record(name("p.local"), TypeA, Buffer.from([10, 0, 0, 9])),
        ...unitRecords,
      ),
    );
    expect(found).toEqual(["10.0.2.41:6680"]);
  });

  it("follows compression pointers past byte 255", () => {
    const padding = Array.from({ length: 10 }, () =>
      record(name("padding.padding.local"), TypeA, Buffer.from([1, 1, 1, 1])),
    );
    const srvOwner = name(pentair);
    const targetOffset = response(...padding).length + srvOwner.length + 10 + 6;
    expect(targetOffset).toBeGreaterThan(255);

    receive(
      response(
        ...padding,
        record(srvOwner, TypeSrv, srv(6680, name("pentair.local"))),
        record(pointer(targetOffset), TypeA, Buffer.from([10, 0, 2, 41])),
      ),
    );
    expect(found).toEqual(["10.0.2.41:6680"]);
  });

  it("replaces a socket that could not join the group on the next search", () => {
    const failed = finder["mdnsSocket"];
    const udp = finder["finder"];
    if (!failed || !udp) {
      throw new Error("expected both sockets");
    }

    jest.spyOn(failed, "addMembership").mockImplementation(() => {
      throw new Error("ENODEV");
    });
    failed.emit("listening");
    expect(finder["mdnsSocket"]).toBeUndefined();

    finder["bound"] = true;
    jest.spyOn(udp, "send").mockReturnValue();
    const bind = jest.spyOn(Socket.prototype, "bind").mockReturnThis();
    finder.search();
    bind.mockRestore();

    receive(response(...unitRecords));
    expect(found).toEqual(["10.0.2.41:6680"]);
  });

  it("treats an empty interface as unspecified", () => {
    const unspecified = new FindUnits("");
    const socket = unspecified["mdnsSocket"];
    if (!socket) {
      throw new Error("expected an mDNS socket");
    }

    const join = jest.spyOn(socket, "addMembership").mockReturnValue();
    jest.spyOn(socket, "setMulticastTTL").mockReturnValue(255);
    jest.spyOn(socket, "send").mockReturnValue();
    socket.emit("listening");
    unspecified.close();

    expect(join).toHaveBeenCalledWith("224.0.0.251");
  });

  it("does not swallow errors thrown by listeners", () => {
    finder.on("serverFound", () => {
      throw new Error("listener failure");
    });
    expect(() => {
      receive(response(...unitRecords));
    }).toThrow("listener failure");
  });

  it("survives malformed messages", () => {
    const logged = jest.spyOn(console, "error").mockReturnValue();
    const selfReference = record(pointer(12), TypeA, Buffer.alloc(4));
    expect(() => {
      receive(response(selfReference));
      receive(response(...unitRecords).subarray(0, 60));
    }).not.toThrow();
    expect(found).toEqual([]);
    expect(logged).toHaveBeenCalledTimes(1);
    logged.mockRestore();
  });
});

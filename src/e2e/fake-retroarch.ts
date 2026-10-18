import { createSocket, type Socket } from "node:dgram";
import type { AddressInfo } from "node:net";

/**
 * A stand-in RetroArch command interface: GET_STATUS from whatever the test
 * says is loaded, and zeroed memory for both read commands. The log is the
 * other half of RetroArch, and the test writes it by hand.
 */

export type FakeRetroArch = {
  port: number;
  /** The content `GET_STATUS` reports, or null for the menu (CONTENTLESS). */
  load(content: string | null): void;
  close(): Promise<void>;
};

export async function startFakeRetroArch(): Promise<FakeRetroArch> {
  let content: string | null = null;
  const socket: Socket = createSocket("udp4");

  socket.on("message", (message, from) => {
    const [verb, address, length] = message.toString().trim().split(/\s+/);
    let reply: string | null = null;
    if (verb === "GET_STATUS") {
      reply = content === null ? "GET_STATUS CONTENTLESS" : `GET_STATUS PLAYING super_nes,${content},crc32=1234abcd`;
    } else if ((verb === "READ_CORE_MEMORY" || verb === "READ_CORE_RAM") && address && length) {
      reply = `${verb} ${address} ${Array.from({ length: Number(length) }, () => "00").join(" ")}`;
    }
    if (reply !== null) socket.send(reply, from.port, from.address);
  });

  await new Promise<void>((resolve) => socket.bind(0, "127.0.0.1", resolve));
  return {
    port: (socket.address() as AddressInfo).port,
    load: (next) => {
      content = next;
    },
    close: () => new Promise((resolve) => socket.close(() => resolve())),
  };
}

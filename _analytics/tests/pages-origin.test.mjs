import assert from "node:assert/strict";
import test from "node:test";
import { fetchPagesOrigin } from "../src/pages-origin.mjs";

test("GitHub Pages uses managed TLS and streams a byte range without sending visitor data", async () => {
  const encoder = new TextEncoder();
  const writes = [];
  const chunks = [
    encoder.encode("HTTP/1.1 206 Partial Content\r\nContent-Length: 4\r\nContent-Range: bytes 0-3/42\r\nConnection: close\r\n\r"),
    Uint8Array.of(10, 37, 80),
    Uint8Array.of(68, 255),
  ];
  const connect = (address, options) => {
    assert.deepEqual(address, { hostname: "andycwmyers.github.io", port: 443 });
    assert.deepEqual(options, { secureTransport: "on" });
    return {
      opened: Promise.resolve(),
      closed: Promise.resolve(),
      writable: new WritableStream({ write(chunk) { writes.push(new TextDecoder().decode(chunk)); } }),
      readable: new ReadableStream({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(chunk);
          controller.close();
        },
      }),
      async close() {},
    };
  };
  const headers = { Range: "bytes=0-3", Cookie: "private=1", Authorization: "Bearer secret", Referer: "https://example.test/" };
  const request = new Request("https://www.andrewcwmyers.com/paper.pdf?__pdf=raw&private=1", { headers });
  const response = await fetchPagesOrigin(request, connect);
  assert.deepEqual(writes, ["GET /paper.pdf HTTP/1.0\r\nHost: www.andrewcwmyers.com\r\nConnection: close\r\nRange: bytes=0-3\r\n\r\n"]);
  assert.equal(response.status, 206);
  assert.equal(response.headers.get("content-length"), "4");
  assert.equal(response.headers.get("content-range"), "bytes 0-3/42");
  assert.equal(response.headers.get("connection"), null);
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), Uint8Array.of(37, 80, 68, 255));
});

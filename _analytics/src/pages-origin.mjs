const PAGES_TLS_HOST = "andycwmyers.github.io";
const PAGES_HTTP_HOST = "www.andrewcwmyers.com";
const REQUEST_HEADERS = ["Accept", "Range", "If-Match", "If-None-Match", "If-Modified-Since", "If-Unmodified-Since", "If-Range"];
const HOP_HEADERS = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"]);
const HEADER_LIMIT = 64 * 1024;

async function readResponseHead(reader) {
  const buffer = new Uint8Array(HEADER_LIMIT);
  let bytes = 0;
  while (bytes < buffer.length) {
    const part = await reader.read();
    if (part.done) throw new Error("GitHub Pages closed before sending response headers");

    const start = bytes;
    const length = Math.min(part.value.byteLength, buffer.length - start);
    buffer.set(part.value.subarray(0, length), start);
    bytes += length;
    for (let index = Math.max(3, start); index < bytes; index++) {
      if (buffer[index - 3] === 13 && buffer[index - 2] === 10 && buffer[index - 1] === 13 && buffer[index] === 10) {
        const head = new TextDecoder("iso-8859-1").decode(buffer.subarray(0, index - 3));
        return { head, firstBodyBytes: part.value.subarray(index + 1 - start) };
      }
    }
  }
  throw new Error("GitHub Pages response headers exceeded 64 KiB");
}

function responseBody(reader, firstBodyBytes, contentLength) {
  let buffered = firstBodyBytes;
  let received = 0;
  return new ReadableStream({
    async pull(controller) {
      const part = buffered.byteLength ? { value: buffered, done: false } : await reader.read();
      buffered = new Uint8Array(0);
      received += part.value?.byteLength || 0;
      if (contentLength !== null && (received > contentLength || (part.done && received !== contentLength))) {
        await reader.cancel();
        throw new Error("GitHub Pages response did not match its Content-Length");
      }
      if (part.done) controller.close();
      else controller.enqueue(part.value);
    },
    cancel(reason) { return reader.cancel(reason); },
  });
}

export async function fetchPagesOrigin(request, connectSocket) {
  if (!connectSocket) ({ connect: connectSocket } = await import("cloudflare:sockets"));
  // GitHub's own hostname selects and validates its managed TLS certificate.
  // The HTTP Host still selects Andy's Pages site at the root path.
  const socket = connectSocket({ hostname: PAGES_TLS_HOST, port: 443 }, { secureTransport: "on" });
  socket.closed.catch(() => {});
  const deadline = setTimeout(() => { socket.close().catch(() => {}); }, 12_000);
  try {
    const url = new URL(request.url);
    const lines = [`${request.method} ${url.pathname} HTTP/1.0`, `Host: ${PAGES_HTTP_HOST}`, "Connection: close"];
    for (const name of REQUEST_HEADERS) {
      const value = request.headers.get(name);
      if (value !== null) lines.push(`${name}: ${value}`);
    }
    await socket.opened;
    const writer = socket.writable.getWriter();
    await writer.write(new TextEncoder().encode(`${lines.join("\r\n")}\r\n\r\n`));
    writer.releaseLock();

    const reader = socket.readable.getReader();
    const { head, firstBodyBytes } = await readResponseHead(reader);
    const [statusLine, ...headerLines] = head.split("\r\n");
    const status = Number(/^HTTP\/1\.[01] ([2-5][0-9]{2})(?: |$)/.exec(statusLine)?.[1]);
    if (!status) throw new Error("GitHub Pages returned an invalid response status");
    const headers = new Headers();
    for (const line of headerLines) {
      const separator = line.indexOf(":");
      if (separator <= 0) throw new Error("GitHub Pages returned an invalid response header");
      headers.append(line.slice(0, separator), line.slice(separator + 1).trim());
    }

    const noBody = request.method === "HEAD" || [204, 205, 304].includes(status);
    if (!noBody && headers.has("Transfer-Encoding")) throw new Error("GitHub Pages sent an unsupported HTTP/1.0 transfer encoding");
    for (const name of HOP_HEADERS) headers.delete(name);
    const length = headers.has("Content-Length") ? Number(headers.get("Content-Length")) : null;
    if (length !== null && (!Number.isSafeInteger(length) || length < 0)) throw new Error("GitHub Pages returned an invalid Content-Length");
    if (noBody || length === 0) {
      await reader.cancel();
      return new Response(null, { status, headers });
    }
    const body = responseBody(reader, firstBodyBytes, length);
    if (length === null || typeof FixedLengthStream !== "function") return new Response(body, { status, headers });

    // Cloudflare only emits Content-Length for a stream with a declared size.
    // The PDF viewer uses that header together with Accept-Ranges.
    const fixed = new FixedLengthStream(length);
    body.pipeTo(fixed.writable).catch(() => {});
    return new Response(fixed.readable, { status, headers });
  } catch (error) {
    await socket.close().catch(() => {});
    throw error;
  } finally {
    clearTimeout(deadline);
  }
}
